// Node only. Scene in, USDZ bytes and measured numbers out.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Id, SceneInput } from "../types.ts";
import { planExport, type ExportPlan } from "./plan.ts";
import { blenderArgs, lastLines, resolveTools, runProcess, scrubbedEnv, type ToolOptions } from "./run.ts";

export type Budget = { trianglesPerMember: number; texturePx: number; packageBytes: number };
/** About 10k triangles and 1024 px textures per member; the target player's quick-launch limit is 15 MB. */
export const DEFAULT_BUDGET: Budget = { trianglesPerMember: 10_000, texturePx: 1024, packageBytes: 15 * 1024 * 1024 };

export type MemberStats = { id: Id; key: string; triangles: number; joints: number; textures: { width: number; height: number; downscaledFrom?: [number, number] }[] };
export type ExportOk = {
  status: "ok";
  usdz: Uint8Array;
  bytes: number;
  revision: string;
  members: MemberStats[];
  skipped: { id: Id; reason: string }[];
  /** Plain sentences: over budget, downscaled textures, skipped members. Never blocks the export. */
  warnings: string[];
  check: { ran: true; ok: boolean; output: string } | { ran: false; reason: string };
  blenderVersion: string;
  ms: number;
  plan: ExportPlan;
};
export type ExportResult =
  | ExportOk
  | { status: "needs-blender"; message: string }
  | { status: "failed"; message: string; reason: "timeout" | "cancelled" | "error" };

export type ExportOptions = ToolOptions & {
  timeoutMs?: number;
  signal?: AbortSignal;
  budget?: Partial<Budget>;
  /** Keep the job folder (for debugging); its path is returned in the message only through this option. */
  keepDir?: (dir: string) => void;
};

const script = (name: string) => fileURLToPath(new URL(`./blender/${name}`, import.meta.url));

async function withJob<T>(fn: (dir: string) => Promise<T>, keep?: (dir: string) => void): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "stash-stage-"));
  try { return await fn(dir); } finally { if (keep) keep(dir); else await rm(dir, { recursive: true, force: true }); }
}

export async function exportStage(input: SceneInput, assets: Readonly<Record<string, Uint8Array>>, opts: ExportOptions = {}): Promise<ExportResult> {
  const tools = resolveTools(opts);
  if (!tools.blender) return { status: "needs-blender", message: "Export needs Blender on this computer. Set STASH_BLENDER_PATH to the Blender program." };
  const budget = { ...DEFAULT_BUDGET, ...opts.budget };
  const plan = planExport(input, assets, { maxTexturePx: budget.texturePx });
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const started = Date.now();
  return withJob(async (dir) => {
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
    const stats = JSON.parse(await readFile(join(dir, "stats.json"), "utf8")) as { members: Record<Id, Omit<MemberStats, "id">>; blender: string };
    const usdz = new Uint8Array(await readFile(usdzPath));
    const bytes = (await stat(usdzPath)).size;
    let check: ExportOk["check"] = { ran: false, reason: "usdchecker is not available; the package was not validated" };
    if (tools.usdchecker) {
      const c = await runProcess(tools.usdchecker, ["--arkit", "stage.usdz"], { cwd: dir, env, timeoutMs: Math.max(30_000, timeoutMs - (Date.now() - started)), signal: opts.signal });
      if (c.cancelled) return { status: "failed", reason: "cancelled", message: "Export was cancelled." };
      check = { ran: true, ok: c.code === 0 && !c.timedOut, output: lastLines(`${c.stdout}\n${c.stderr}`, dir, 12) };
    }
    const members: MemberStats[] = Object.entries(stats.members).map(([id, s]) => ({ id, ...s })).sort((a, b) => a.key.localeCompare(b.key));
    const name = (id: Id) => input.scene.members[id]?.name ?? id;
    const warnings: string[] = [];
    for (const m of members) {
      if (m.triangles > budget.trianglesPerMember) warnings.push(`${name(m.id)} has ${m.triangles} triangles, over the ${budget.trianglesPerMember} budget; it was not reduced.`);
      for (const t of m.textures) if (t.downscaledFrom) warnings.push(`A ${t.downscaledFrom[0]}x${t.downscaledFrom[1]} texture on ${name(m.id)} was reduced to ${t.width}x${t.height}.`);
    }
    for (const s of plan.skipped) warnings.push(`${s.reason}, so it is not in the package.`);
    if (bytes > budget.packageBytes) warnings.push(`The package is ${(bytes / 1048576).toFixed(1)} MB, over the ${(budget.packageBytes / 1048576).toFixed(0)} MB quick-launch limit.`);
    if (check.ran && !check.ok) warnings.push("The package failed the ARKit check.");
    return { status: "ok", usdz, bytes, revision: input.revision, members, skipped: plan.skipped, warnings, check, blenderVersion: stats.blender, ms: Date.now() - started, plan };
  }, opts.keepDir);
}

export type Readback = {
  meta: { upAxis: string; metersPerUnit: number; timeCodesPerSecond: number; startTimeCode: number; endTimeCode: number; defaultPrim: string | null };
  members: Record<string, { boundMeshes: number; frames: Record<string, { pos: [number, number, number]; scale: number; joints: Record<string, [number, number, number]> }> }>;
};

/** Reopen a USDZ with OpenUSD (inside Blender's Python, no import into Blender) and sample members and joints. */
export async function readBackUsdz(usdz: Uint8Array, query: { frames: number[]; members: Record<string, string[]> }, opts: ToolOptions & { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ ok: true; readback: Readback } | { ok: false; message: string }> {
  const tools = resolveTools(opts);
  if (!tools.blender) return { ok: false, message: "Reading a package back needs Blender (it carries OpenUSD)." };
  return withJob(async (dir) => {
    await writeFile(join(dir, "stage.usdz"), usdz);
    await writeFile(join(dir, "query.json"), JSON.stringify({ usdz: join(dir, "stage.usdz"), ...query }));
    const scriptPath = join(dir, "readback_usd.py");
    await writeFile(scriptPath, await readFile(script("readback_usd.py")));
    const r = await runProcess(tools.blender!, blenderArgs(scriptPath, join(dir, "query.json"), join(dir, "out.json")), { cwd: dir, env: scrubbedEnv(dir), timeoutMs: opts.timeoutMs ?? 120_000, signal: opts.signal });
    if (r.code !== 0) return { ok: false, message: lastLines(r.stderr || r.stdout, dir) };
    return { ok: true, readback: JSON.parse(await readFile(join(dir, "out.json"), "utf8")) as Readback };
  });
}
