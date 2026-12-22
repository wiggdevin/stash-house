// Node only. Scene in, USDZ bytes and measured numbers out.
// Blender opens the model files, so this step is only for files the owner made. Files from anywhere else must first
// go through an isolated worker (no network, and limits on files, CPU, memory, disk and time); exportStage refuses
// to run unless the caller says the assets are trusted.
import { z } from "zod";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSnapshot } from "../snapshot.ts";
import type { Id, Snapshot } from "../types.ts";
import { planExport, type ExportPlan } from "./plan.ts";
import { parseReadback, readbackQuery, verifyReadback, type Readback, type ReadbackQuery } from "./readback.ts";
import { blenderArgs, lastLines, resolveTools, runProcess, scrubbedEnv, type ToolOptions } from "./run.ts";

export type Budget = { trianglesPerMember: number; texturePx: number; packageBytes: number };
/** About 10k triangles and 1024 px textures per member; the target player's quick-launch limit is 15 MB. */
export const DEFAULT_BUDGET: Budget = { trianglesPerMember: 10_000, texturePx: 1024, packageBytes: 15 * 1024 * 1024 };

export type MemberStats = { id: Id; key: string; triangles: number; joints: number; textures: { width: number; height: number; downscaledFrom?: [number, number] }[]; /** Lettering only: how wide Blender set the text, metres. */ textWidthM?: number };

/** ARKit validation of the written package: passed, failed, or not run because the validator is not installed. */
export type Validation =
  | { state: "passed"; output: string }
  | { state: "failed"; output: string }
  | { state: "unavailable"; reason: string };

export type ExportPackage = {
  usdz: Uint8Array;
  bytes: number;
  revision: string;
  members: MemberStats[];
  /**
   * Members left out on purpose (empty, or a flat picture). Any entry makes the status "incomplete" unless validation
   * decides it first: a failed check gives "invalid" and a missing checker "unvalidated", whatever was left out.
   */
  omitted: { id: Id; reason: string }[];
  validation: Validation;
  /** Plain sentences: over budget, downscaled textures, omitted members, validation. */
  warnings: string[];
  blenderVersion: string;
  ms: number;
  plan: ExportPlan;
};
/**
 * ok: every member is in the package, the package reads back as the bake it was made from, and ARKit validation
 * passed. Otherwise the package is still returned with the
 * first that applies: invalid (validation failed), unvalidated (no validator), incomplete (members left out).
 */
export type ExportResult =
  | (ExportPackage & { status: "ok" | "incomplete" | "unvalidated" | "invalid" })
  | { status: "needs-blender"; message: string }
  | { status: "failed"; message: string; reason: "timeout" | "cancelled" | "error" | "asset-mismatch" | "missing-model" | "missing-motion" | "empty" | "readback" | "untrusted" };

export type ExportOptions = ToolOptions & {
  /**
   * Required, and must be true: the caller vouches that every model file was made by the owner. Blender is not a
   * sandbox; files from elsewhere go through an isolated worker first. Anything else is refused before Blender runs
   * (checked at run time too, for callers outside TypeScript).
   */
  assetsTrusted: true;
  timeoutMs?: number;
  signal?: AbortSignal;
  budget?: Partial<Budget>;
  /** Keep the job folder (for debugging); its path is returned in the message only through this option. */
  keepDir?: (dir: string) => void;
};

const script = (name: string) => fileURLToPath(new URL(`./blender/${name}`, import.meta.url));

/** A private job folder (mode 0700), removed once the tool's whole process group is gone, on every path out. */
export async function withJob<T>(fn: (dir: string) => Promise<T>, keep?: (dir: string) => void): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "stash-stage-"));
  try { return await fn(dir); } finally { if (keep) keep(dir); else await rm(dir, { recursive: true, force: true }); }
}

const StatsSchema = z.object({
  blender: z.string().max(200),
  notes: z.array(z.string()),
  members: z.record(z.string(), z.object({
    key: z.string(),
    triangles: z.number().int().nonnegative(),
    joints: z.number().int().nonnegative(),
    textures: z.array(z.object({ width: z.number().int().positive(), height: z.number().int().positive(), downscaledFrom: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional() }).strict()),
    textWidthM: z.number().nonnegative().optional(),
  }).strict()),
}).strict();

const UNTRUSTED = "Export runs Blender on the model files, so it takes only files the owner made (assetsTrusted: true). Files from anywhere else must first go through an isolated worker.";

export async function exportStage(input: Snapshot, assets: Readonly<Record<string, Uint8Array>>, opts: ExportOptions): Promise<ExportResult> {
  assertSnapshot(input);
  if (opts?.assetsTrusted !== true) return { status: "failed", reason: "untrusted", message: UNTRUSTED };
  const tools = resolveTools(opts);
  if (!tools.blender) return { status: "needs-blender", message: "Export needs Blender on this computer. Set STASH_BLENDER_PATH to the Blender program." };
  const budget = { ...DEFAULT_BUDGET, ...opts.budget };
  const planned = planExport(input, assets, { maxTexturePx: budget.texturePx });
  if (!planned.ok) return { status: "failed", reason: planned.reason, message: planned.message };
  const plan = planned.plan;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const started = Date.now();
  return withJob(async (dir): Promise<ExportResult> => {
    try { return await job(dir); } catch (e) {
      if (opts.signal?.aborted) return { status: "failed", reason: "cancelled", message: "Export was cancelled." };
      return { status: "failed", reason: "error", message: `Export stopped on an unexpected problem: ${(e instanceof Error ? e.message : String(e)).split(dir).join("<job>").slice(0, 300)}` };
    }
  }, opts.keepDir);

  async function job(dir: string): Promise<ExportResult> {
    await writeFile(join(dir, "data.json"), JSON.stringify(plan.data));
    for (const [name, bytes] of Object.entries(plan.files)) await writeFile(join(dir, name), bytes);
    const scriptPath = join(dir, "export_stage.py");
    await writeFile(scriptPath, await readFile(script("export_stage.py")));
    const env = scrubbedEnv(dir);
    const r = await runProcess(tools.blender!, blenderArgs(scriptPath, join(dir, "data.json"), dir), { cwd: dir, env, timeoutMs, signal: opts.signal });
    if (r.cancelled) return { status: "failed", reason: "cancelled", message: "Export was cancelled." };
    if (r.timedOut) return { status: "failed", reason: "timeout", message: `Export took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.` };
    if (r.code !== 0) {
      const err = r.stderr.split(/\r?\n/).find((l) => l.startsWith("STAGE-EXPORT-ERROR: "));
      return { status: "failed", reason: "error", message: err ? err.slice(20).split(dir).join("<job>") : `Blender failed: ${lastLines(r.stderr || r.stdout, dir)}` };
    }
    const usdzPath = join(dir, "stage.usdz");
    let statsRaw: unknown;
    let usdz: Uint8Array;
    try {
      statsRaw = JSON.parse(await readFile(join(dir, "stats.json"), "utf8"));
      usdz = new Uint8Array(await readFile(usdzPath));
    } catch {
      return { status: "failed", reason: "error", message: "Blender finished without writing the package." };
    }
    const parsedStats = StatsSchema.safeParse(statsRaw);
    if (!parsedStats.success) return { status: "failed", reason: "error", message: "Blender wrote a package report this version cannot read; nothing was exported." };
    const stats = parsedStats.data;
    const bytes = (await stat(usdzPath)).size;
    const members: MemberStats[] = Object.entries(stats.members).map(([id, s]) => ({ id, ...s })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const planned = plan.data.members.map((m) => m.id).sort();
    const written = members.map((m) => m.id).sort();
    if (!bytes || usdz.length !== bytes || planned.join("\n") !== written.join("\n"))
      return { status: "failed", reason: "empty", message: "The package came out empty or without every member; nothing was exported." };
    // Reopen what was written and hold it to the bake: members, geometry, bindings, units, timing and transforms.
    const query = readbackQuery(plan);
    const rb = await runReadback(tools.blender!, dir, query, { timeoutMs: Math.max(30_000, timeoutMs - (Date.now() - started)), signal: opts.signal });
    if (rb.state === "cancelled") return { status: "failed", reason: "cancelled", message: "Export was cancelled." };
    if (rb.state === "timeout") return { status: "failed", reason: "timeout", message: "Reading the package back took too long and was stopped." };
    if (rb.state === "failed") return { status: "failed", reason: "readback", message: `The package could not be read back, so nothing was exported: ${rb.message}` };
    // Lettering is held to the width Blender set it at, so a report that leaves it out cannot pass.
    const unmeasured = plan.data.members.filter((m) => m.kind === "text" && members.find((x) => x.id === m.id)?.textWidthM === undefined);
    if (unmeasured.length) return { status: "failed", reason: "readback", message: `The package report does not say how wide ${unmeasured.map((m) => input.scene.members[m.id]?.name ?? m.id).join(", ")} was set, so nothing was exported.` };
    const textWidthM = Object.fromEntries(members.flatMap((m) => (m.textWidthM !== undefined ? [[m.id, m.textWidthM]] : [])));
    const problems = verifyReadback(input, plan, query, rb.raw, { textWidthM });
    if (problems.length) return { status: "failed", reason: "readback", message: `The package does not match the stage, so nothing was exported: ${problems.slice(0, 3).join("; ")}${problems.length > 3 ? ` (and ${problems.length - 3} more)` : ""}.` };
    let validation: Validation = { state: "unavailable", reason: "usdchecker is not installed, so the package was not validated for ARKit" };
    if (tools.usdchecker) {
      const c = await runProcess(tools.usdchecker, ["--arkit", "stage.usdz"], { cwd: dir, env, timeoutMs: Math.max(30_000, timeoutMs - (Date.now() - started)), signal: opts.signal });
      if (c.cancelled) return { status: "failed", reason: "cancelled", message: "Export was cancelled." };
      if (c.timedOut) return { status: "failed", reason: "timeout", message: "Validating the package took too long and was stopped." };
      const output = lastLines(`${c.stdout}\n${c.stderr}`, dir, 12);
      validation = c.code === 0 ? { state: "passed", output } : { state: "failed", output };
    }
    const name = (id: Id) => input.scene.members[id]?.name ?? id;
    const warnings: string[] = [];
    for (const m of members) {
      if (m.triangles > budget.trianglesPerMember) warnings.push(`${name(m.id)} has ${m.triangles} triangles, over the ${budget.trianglesPerMember} budget; it was not reduced.`);
      for (const t of m.textures) if (t.downscaledFrom) warnings.push(`A ${t.downscaledFrom[0]}x${t.downscaledFrom[1]} texture on ${name(m.id)} was reduced to ${t.width}x${t.height}.`);
    }
    for (const s of plan.omitted) warnings.push(`${s.reason}, so it is not in the package.`);
    if (bytes > budget.packageBytes) warnings.push(`The package is ${(bytes / 1048576).toFixed(1)} MB, over the ${(budget.packageBytes / 1048576).toFixed(0)} MB quick-launch limit.`);
    if (validation.state === "failed") warnings.push("The package failed the ARKit check.");
    if (validation.state === "unavailable") warnings.push("The package was not checked for ARKit; install usdchecker to check it.");
    const status = validation.state === "failed" ? "invalid" : validation.state === "unavailable" ? "unvalidated" : plan.omitted.length ? "incomplete" : "ok";
    return { status, usdz, bytes, revision: input.revision, members, omitted: plan.omitted, validation, warnings, blenderVersion: stats.blender, ms: Date.now() - started, plan };
  }
}

type ReadbackRun = { state: "done"; raw: unknown } | { state: "failed"; message: string } | { state: "cancelled" } | { state: "timeout" };

/** Run readback_usd.py on the job folder's stage.usdz; the raw out.json is returned unchecked. */
async function runReadback(blender: string, dir: string, query: ReadbackQuery, o: { timeoutMs: number; signal?: AbortSignal }): Promise<ReadbackRun> {
  await writeFile(join(dir, "query.json"), JSON.stringify({ usdz: join(dir, "stage.usdz"), ...query }));
  const scriptPath = join(dir, "readback_usd.py");
  await writeFile(scriptPath, await readFile(script("readback_usd.py")));
  const r = await runProcess(blender, blenderArgs(scriptPath, join(dir, "query.json"), join(dir, "out.json")), { cwd: dir, env: scrubbedEnv(dir), timeoutMs: o.timeoutMs, signal: o.signal });
  if (r.cancelled) return { state: "cancelled" };
  if (r.timedOut) return { state: "timeout" };
  if (r.code !== 0) {
    const err = r.stderr.split(/\r?\n/).find((l) => l.startsWith("STAGE-READBACK-ERROR: "));
    return { state: "failed", message: err ? err.slice(22).split(dir).join("<job>") : lastLines(r.stderr || r.stdout, dir) };
  }
  try { return { state: "done", raw: JSON.parse(await readFile(join(dir, "out.json"), "utf8")) }; } catch { return { state: "failed", message: "the reader wrote no usable result" }; }
}

/**
 * Reopen a USDZ with OpenUSD (inside Blender's Python, no import into Blender) and sample members and joints. The
 * package is parsed by Blender's USD, so like exportStage this takes only packages the owner made (assetsTrusted).
 */
export async function readBackUsdz(usdz: Uint8Array, query: ReadbackQuery, opts: ToolOptions & { assetsTrusted: true; timeoutMs?: number; signal?: AbortSignal }): Promise<{ ok: true; readback: Readback } | { ok: false; message: string }> {
  if (opts?.assetsTrusted !== true) return { ok: false, message: UNTRUSTED };
  const tools = resolveTools(opts);
  if (!tools.blender) return { ok: false, message: "Reading a package back needs Blender (it carries OpenUSD)." };
  return withJob(async (dir) => {
    await writeFile(join(dir, "stage.usdz"), usdz);
    const r = await runReadback(tools.blender!, dir, query, { timeoutMs: opts.timeoutMs ?? 120_000, signal: opts.signal });
    if (r.state !== "done") return { ok: false, message: r.state === "failed" ? r.message : `the readback was ${r.state === "timeout" ? "stopped after too long" : "cancelled"}` };
    const p = parseReadback(r.raw);
    return p.ok ? { ok: true, readback: p.readback } : { ok: false, message: p.message };
  });
}
