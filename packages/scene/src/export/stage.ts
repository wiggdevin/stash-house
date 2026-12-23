// Node only. Scene in, USDZ bytes and measured numbers out.
// Blender opens the model files, so this step is only for files the owner made. Files from anywhere else must first
// go through an isolated worker (no network, and limits on files, CPU, memory, disk and time); exportStage refuses
// to run unless the caller says the assets are trusted.
import { z } from "zod";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSnapshot } from "../snapshot.ts";
import type { Id, Snapshot } from "../types.ts";
import { planExport, type ExportPlan } from "./plan.ts";
import { MAX_JOINTS } from "../rig.ts";
import { checkReadback, keyedReadback, READBACK_MAX_FRAMES, readbackQuery, unpackReadback, type Readback, type ReadbackChecked, type ReadbackQuery } from "./readback.ts";
import { blenderArgs, ERROR_LINE_CHARS, errorLine, JobFileError, lastLines, readJobFile, resolveTools, runProcess, scrubbedEnv, USER_DIR, type ToolOptions } from "./run.ts";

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
  /** What the read-back compared: joints at every sample and between every two, and every drawn corner both ways. */
  checked: ReadbackChecked;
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

/** Largest package read back from a job folder or handed to the readback. */
export const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
/** Largest package report (stats.json) read from a job folder. */
export const MAX_STATS_BYTES = 1024 * 1024;
/**
 * Largest readback result read from a job folder: the reader's numbers (out.json.bin, float32) and, apart, its
 * description (out.json). The reader refuses in plain words, before writing, a show whose numbers would be larger.
 */
export const MAX_READBACK_BYTES = 256 * 1024 * 1024;
/** Largest description of a readback (out.json): its counts, names and boxes, never its numbers. */
export const MAX_READBACK_HEAD_BYTES = 16 * 1024 * 1024;
/** Longest time limit an export or readback takes, ms. */
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;

/** A time limit given by a caller, or the default; null when it is not a finite number of ms above 0 and at most an hour. */
const timeLimit = (t: number | undefined, dflt: number): number | null => {
  const v = t ?? dflt;
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_TIMEOUT_MS ? v : null;
};
const BAD_TIME = `The time limit must be a number of milliseconds above 0 and at most ${MAX_TIMEOUT_MS}.`;

/**
 * A private job folder (mode 0700) by its real path (so the folder is hidden from messages however a tool spells it),
 * with an empty read-only folder for Blender's user folders, removed once the tool's whole process group is gone, on
 * every path out.
 */
export async function withJob<T>(fn: (dir: string) => Promise<T>, keep?: (dir: string) => void): Promise<T> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "stash-stage-")));
  const user = join(dir, USER_DIR);
  try {
    await mkdir(user, { mode: 0o500 });
    return await fn(dir);
  } finally {
    if (keep) keep(dir);
    else {
      // Only our own folder is made writable again: chmod would follow a link a tool had put in its place.
      if ((await lstat(user).catch(() => null))?.isDirectory()) await chmod(user, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** A job output read through readJobFile, as text. */
const readText = async (path: string, max: number, what: string): Promise<string> => new TextDecoder().decode(await readJobFile(path, max, what));
const sentence = (phrase: string): string => phrase.charAt(0).toUpperCase() + phrase.slice(1);
const hide = (e: unknown, dir: string): string => (e instanceof Error ? e.message : String(e)).split(dir).join("<job>").slice(0, ERROR_LINE_CHARS);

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
  const started = Date.now();
  assertSnapshot(input);
  if (opts?.assetsTrusted !== true) return { status: "failed", reason: "untrusted", message: UNTRUSTED };
  const timeoutMs = timeLimit(opts.timeoutMs, 300_000);
  if (timeoutMs === null) return { status: "failed", reason: "error", message: BAD_TIME };
  // One deadline for the whole export: each step gets what is left of it.
  const left = () => timeoutMs - (Date.now() - started);
  const tools = resolveTools(opts);
  if (!tools.blender) return { status: "needs-blender", message: "Export needs Blender on this computer. Set STASH_BLENDER_PATH to the Blender program." };
  const cancelled: ExportResult = { status: "failed", reason: "cancelled", message: "Export was cancelled." };
  // A caller that cancelled hears so, even when the time has run out as well.
  const timedOut = (what: string): ExportResult => (opts.signal?.aborted ? cancelled : { status: "failed", reason: "timeout", message: `${what} took longer than the ${Math.round(timeoutMs / 1000)} s the export has and was stopped.` });
  /** The result to stop with between steps, or null to go on: cancelled first, then out of time. */
  const stopped = (what: string): ExportResult | null => (opts.signal?.aborted || left() <= 0 ? timedOut(what) : null);
  if (opts.signal?.aborted) return cancelled;
  const budget = { ...DEFAULT_BUDGET, ...opts.budget };
  const planned = planExport(input, assets, { maxTexturePx: budget.texturePx });
  if (!planned.ok) return { status: "failed", reason: planned.reason, message: planned.message };
  const plan = planned.plan;
  const result = await withJob(async (dir): Promise<ExportResult> => {
    try { return await job(dir); } catch (e) {
      if (opts.signal?.aborted) return cancelled;
      return { status: "failed", reason: "error", message: `Export stopped on an unexpected problem: ${hide(e, dir)}` };
    }
  }, opts.keepDir);
  // Asked once more with the job folder gone: a package is never handed over late or after a cancel. A failure keeps its own reason.
  return ("usdz" in result ? stopped("Export") : null) ?? result;

  async function job(dir: string): Promise<ExportResult> {
    await writeFile(join(dir, "data.json"), plan.dataJson);
    for (const [name, bytes] of Object.entries(plan.files)) await writeFile(join(dir, name), bytes);
    const scriptPath = join(dir, "export_stage.py");
    await writeFile(scriptPath, await readFile(script("export_stage.py")));
    const env = scrubbedEnv(dir);
    const late = stopped("Planning the export");
    if (late) return late;
    const r = await runProcess(tools.blender!, blenderArgs(scriptPath, join(dir, "data.json"), dir), { cwd: dir, env, timeoutMs: left(), signal: opts.signal });
    if (r.cancelled) return cancelled;
    if (r.timedOut) return timedOut("Export");
    if (r.code !== 0) {
      const err = r.stderr.split(/\r?\n/).find((l) => l.startsWith("STAGE-EXPORT-ERROR: "));
      return { status: "failed", reason: "error", message: err ? errorLine(err, "STAGE-EXPORT-ERROR: ", dir) : `Blender failed: ${lastLines(r.stderr || r.stdout, dir)}` };
    }
    // Job outputs are read as plain files of bounded size; the package is checked before the readback or usdchecker opens it.
    let statsRaw: unknown;
    let usdz: Uint8Array;
    try {
      const statsText = await readText(join(dir, "stats.json"), MAX_STATS_BYTES, "the package report");
      usdz = await readJobFile(join(dir, "stage.usdz"), MAX_PACKAGE_BYTES, "the package");
      try { statsRaw = JSON.parse(statsText); } catch { statsRaw = null; }
    } catch (e) {
      if (e instanceof JobFileError) return { status: "failed", reason: "error", message: e.message.endsWith("was not written") ? "Blender finished without writing the package." : `${sentence(e.message)}; nothing was exported.` };
      throw e;
    }
    const parsedStats = StatsSchema.safeParse(statsRaw);
    if (!parsedStats.success) return { status: "failed", reason: "error", message: "Blender wrote a package report this version cannot read; nothing was exported." };
    const stats = parsedStats.data;
    const bytes = usdz.length;
    const members: MemberStats[] = Object.entries(stats.members).map(([id, s]) => ({ id, ...s })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const planned = plan.data.members.map((m) => m.id).sort();
    const written = members.map((m) => m.id).sort();
    if (!bytes || planned.join("\n") !== written.join("\n"))
      return { status: "failed", reason: "empty", message: "The package came out empty or without every member; nothing was exported." };
    // Reopen what was written and hold it to the bake: members, geometry, bindings, units, timing and transforms.
    const query = readbackQuery(plan);
    const rb = await runReadback(tools.blender!, dir, query, { left, signal: opts.signal });
    if (rb.state === "cancelled") return cancelled;
    if (rb.state === "timeout") return timedOut("Reading the package back");
    if (rb.state === "failed") return { status: "failed", reason: "readback", message: `The package could not be read back, so nothing was exported: ${rb.message}` };
    // Lettering is held to the width Blender set it at, so a report that leaves it out cannot pass.
    const unmeasured = plan.data.members.filter((m) => m.kind === "text" && members.find((x) => x.id === m.id)?.textWidthM === undefined);
    if (unmeasured.length) return { status: "failed", reason: "readback", message: `The package report does not say how wide ${unmeasured.map((m) => input.scene.members[m.id]?.name ?? m.id).join(", ")} was set, so nothing was exported.` };
    const textWidthM = Object.fromEntries(members.flatMap((m) => (m.textWidthM !== undefined ? [[m.id, m.textWidthM]] : [])));
    const { problems, checked } = checkReadback(input, plan, query, rb.raw, { textWidthM });
    if (problems.length) return { status: "failed", reason: "readback", message: `The package does not match the stage, so nothing was exported: ${problems.slice(0, 3).join("; ")}${problems.length > 3 ? ` (and ${problems.length - 3} more)` : ""}.` };
    const lateCheck = stopped("Checking the package");
    if (lateCheck) return lateCheck;
    let validation: Validation = { state: "unavailable", reason: "usdchecker is not installed, so the package was not validated for ARKit" };
    if (tools.usdchecker) {
      const c = await runProcess(tools.usdchecker, ["--arkit", "stage.usdz"], { cwd: dir, env, timeoutMs: left(), signal: opts.signal });
      if (c.cancelled) return cancelled;
      if (c.timedOut) return timedOut("Validating the package");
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
    return { status, usdz, bytes, revision: input.revision, members, omitted: plan.omitted, validation, warnings, blenderVersion: stats.blender, ms: Date.now() - started, plan, checked };
  }
}

type ReadbackRun = { state: "done"; raw: unknown } | { state: "failed"; message: string } | { state: "cancelled" } | { state: "timeout" };

/**
 * Run readback_usd.py on the job folder's stage.usdz. Its description (out.json) and numbers (out.json.bin) are
 * returned unchecked, together, as one packed readback (checkReadback and unpackReadback check them).
 */
async function runReadback(blender: string, dir: string, query: ReadbackQuery, o: { left: () => number; signal?: AbortSignal }): Promise<ReadbackRun> {
  // Built from the known fields only: the package opened is always the job folder's own.
  await writeFile(join(dir, "query.json"), JSON.stringify({ usdz: join(dir, "stage.usdz"), frames: query.frames, between: query.between ?? [], shapeFrames: query.shapeFrames, members: query.members, ...(query.sized?.length ? { sized: query.sized } : {}), maxBytes: MAX_READBACK_BYTES }));
  const scriptPath = join(dir, "readback_usd.py");
  await writeFile(scriptPath, await readFile(script("readback_usd.py")));
  // Asked for only now, so the time spent writing the files above counts.
  const timeoutMs = o.left();
  if (o.signal?.aborted) return { state: "cancelled" };
  if (timeoutMs <= 0) return { state: "timeout" };
  const r = await runProcess(blender, blenderArgs(scriptPath, join(dir, "query.json"), join(dir, "out.json")), { cwd: dir, env: scrubbedEnv(dir), timeoutMs, signal: o.signal });
  if (r.cancelled) return { state: "cancelled" };
  if (r.timedOut) return { state: "timeout" };
  if (r.code !== 0) {
    const err = r.stderr.split(/\r?\n/).find((l) => l.startsWith("STAGE-READBACK-ERROR: "));
    return { state: "failed", message: err ? errorLine(err, "STAGE-READBACK-ERROR: ", dir) : lastLines(r.stderr || r.stdout, dir) };
  }
  let text: string, bin: Uint8Array;
  try {
    text = await readText(join(dir, "out.json"), MAX_READBACK_HEAD_BYTES, "the reader's result");
    bin = await readJobFile(join(dir, "out.json.bin"), MAX_READBACK_BYTES, "the reader's numbers");
  } catch (e) {
    if (e instanceof JobFileError) return { state: "failed", message: e.message.endsWith("was not written") ? "the reader wrote no usable result" : e.message };
    throw e;
  }
  let head: unknown;
  try { head = JSON.parse(text); } catch { return { state: "failed", message: "the reader wrote no usable result" }; }
  if (!head || typeof head !== "object") return { state: "failed", message: "the reader wrote no usable result" };
  const floats = "floats" in head ? head.floats : undefined;
  if (bin.byteLength % 4 || floats !== bin.byteLength / 4) return { state: "failed", message: "the reader's numbers are not as many as it says it wrote" };
  // Copied so the numbers start on a float boundary whatever buffer the file was read into.
  const data = new Float32Array(new Uint8Array(bin).buffer);
  return { state: "done", raw: keyedReadback({ ...head, data }, query) };
}

/** The time codes, shape frames, members and joint names a readback may ask for: what readbackQuery can produce. */
const TimeCode = z.number().finite().min(0).max(24 * 61);
const QueryS = z.object({
  frames: z.array(TimeCode).max(READBACK_MAX_FRAMES),
  between: z.array(TimeCode).max(READBACK_MAX_FRAMES).optional(),
  shapeFrames: z.array(TimeCode).max(8),
  members: z.record(z.string().regex(/^member_[0-9]{1,4}$/), z.array(z.string().min(1).max(128)).max(MAX_JOINTS)).refine((m) => Object.keys(m).length <= 64, "too many members"),
  sized: z.array(z.string().regex(/^member_[0-9]{1,4}$/)).max(64).optional(),
});

/**
 * Reopen a USDZ with OpenUSD (inside Blender's Python, no import into Blender) and sample members and joints. The
 * package is parsed by Blender's USD, so like exportStage this takes only packages the owner made (assetsTrusted).
 */
export async function readBackUsdz(usdz: Uint8Array, query: ReadbackQuery, opts: ToolOptions & { assetsTrusted: true; timeoutMs?: number; signal?: AbortSignal }): Promise<{ ok: true; readback: Readback } | { ok: false; message: string }> {
  const started = Date.now();
  if (opts?.assetsTrusted !== true) return { ok: false, message: UNTRUSTED };
  const timeoutMs = timeLimit(opts.timeoutMs, 120_000);
  if (timeoutMs === null) return { ok: false, message: BAD_TIME };
  const q = QueryS.safeParse(query);
  if (!q.success) return { ok: false, message: `the readback query is out of bounds: ${q.error.issues[0]!.path.join(".")} ${q.error.issues[0]!.message}`.slice(0, ERROR_LINE_CHARS) };
  if (!(usdz instanceof Uint8Array)) return { ok: false, message: "the package is not bytes" };
  if (usdz.length > MAX_PACKAGE_BYTES) return { ok: false, message: `the package is larger than ${MAX_PACKAGE_BYTES} bytes` };
  const tools = resolveTools(opts);
  if (!tools.blender) return { ok: false, message: "Reading a package back needs Blender (it carries OpenUSD)." };
  const left = () => timeoutMs - (Date.now() - started);
  const was = (what: "cancelled" | "timeout") => ({ ok: false as const, message: `the readback was ${what === "timeout" ? "stopped after too long" : "cancelled"}` });
  const result = await withJob(async (dir) => {
    try {
      await writeFile(join(dir, "stage.usdz"), usdz);
      const r = await runReadback(tools.blender!, dir, q.data, { left, signal: opts.signal });
      if (r.state === "failed") return { ok: false as const, message: r.message };
      if (r.state !== "done") return was(opts.signal?.aborted ? "cancelled" : r.state);
      const p = unpackReadback(r.raw, q.data);
      return p.ok ? { ok: true as const, readback: p.readback } : { ok: false as const, message: p.message };
    } catch (e) {
      if (opts.signal?.aborted) return was("cancelled");
      return { ok: false as const, message: `Reading the package back stopped on an unexpected problem: ${hide(e, dir)}` };
    }
  });
  if (!result.ok) return result;
  return opts.signal?.aborted ? was("cancelled") : left() <= 0 ? was("timeout") : result;
}
