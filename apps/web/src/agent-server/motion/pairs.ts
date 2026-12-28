/** Sheets of the piece as our player draws it: beside the video for each time, or on its own for an Original project, which is not held to the video. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { workspaceMediaPath, type MotionSource } from "@stash/data";
import type { MotionStudioSpec, StoreScope } from "@stash/schema";
import { AgentHttpError } from "../errors";
import { mediaFiles } from "./exports";
import { fontFiles } from "./fonts";
import { frameAt, frameReader, labelled, readFrame, sheetScale } from "./frames";
import { MotionJobError, withMotionJob } from "./jobs";

/** Well under the 90 seconds our MCP server waits for an answer (packages/agent/src/motion/server.ts): a call that is given up on tells the model nothing. */
const PAIR_MS = 45_000;
export const PAIRS_ON_A_SHEET = 3;

/** As many pairs in a row as makes them largest. */
function layout(pairs: number, s: Pick<MotionSource, "width" | "height">): { columns: number; w: number; h: number } {
  const [best] = Array.from({ length: pairs }, (_, i) => ({ columns: 2 * (i + 1), scale: sheetScale(2 * (i + 1), Math.ceil(pairs / (i + 1)), s) })).sort((a, b) => b.scale - a.scale);
  return { columns: best!.columns, w: Math.max(16, Math.round(s.width * best!.scale)), h: Math.max(16, Math.round(s.height * best!.scale)) };
}
/** The piece drawn at each time, one PNG for each, at full size. */
const stills = <T>(scope: StoreScope, spec: MotionStudioSpec, timesMs: readonly number[], stop: AbortSignal, take: (pngs: Buffer[]) => Promise<T>, interaction?: string): Promise<T> =>
  withMotionJob(stop, () => {}, (dir) => writeFileSync(join(dir, "spec.json"), JSON.stringify(spec), { mode: 0o600 }), async (dir, run) => {
    await run({ kind: "stills", spec: join(dir, "spec.json"), media: [...mediaFiles(scope, spec), ...fontFiles(spec)].map((m) => ({ key: m.key, file: m.file, type: m.mime })), timesMs: [...timesMs], ...(interaction === undefined ? {} : { interaction }), out: dir, timeoutMs: PAIR_MS });
    return take(timesMs.map((_, i) => readFileSync(join(dir, `${i}.png`))));
  });
const groupsOf = (n: number) => Array.from({ length: Math.ceil(n / PAIRS_ON_A_SHEET) }, (_, i) => Array.from({ length: Math.min(PAIRS_ON_A_SHEET, n - i * PAIRS_ON_A_SHEET) }, (_, j) => i * PAIRS_ON_A_SHEET + j));
/** A drawing that could not be made, in words for the run. */
function undrawn(e: unknown, late: AbortSignal, signal: AbortSignal): never {
  if (late.aborted && !signal.aborted) throw new AgentHttpError(429, "The piece could not be drawn in time, because this machine is busy with another video. Ask for the same times again in a minute, or for fewer.");
  if (e instanceof MotionJobError && !signal.aborted) throw new AgentHttpError(e.reason === "busy" ? 429 : 422, `The piece could not be drawn: ${e.message}`);
  throw e;
}
/** The piece alone, at the times asked for and no later than its end. With an interaction it is at rest but for that one, at times between its two markers. */
export async function pieceSheets(scope: StoreScope, spec: MotionStudioSpec, timesMs: readonly number[], signal: AbortSignal, state?: { id: string; from: number; to: number }): Promise<{ jpegs: Buffer[]; atMs: number[] }> {
  const late = AbortSignal.timeout(PAIR_MS), stop = AbortSignal.any([signal, late]), atMs = timesMs.map((ms) => (state ? Math.min(Math.max(ms, Math.min(state.from, state.to)), Math.max(state.from, state.to)) : Math.min(ms, spec.durationMs)));
  const columns = Math.min(PAIRS_ON_A_SHEET, atMs.length), scale = sheetScale(columns, 1, spec), w = Math.max(16, Math.round(spec.width * scale)), h = Math.max(16, Math.round(spec.height * scale));
  try {
    const piece = await stills(scope, spec, atMs, stop, (pngs) => Promise.all(pngs.map((png) => sharp(png).resize(w, h, { fit: "contain", background: "#808080" }).flatten({ background: "#808080" }).png().toBuffer())), state?.id);
    const jpegs: Buffer[] = [];
    for (const g of groupsOf(atMs.length)) jpegs.push(await labelled(g.map((i) => ({ label: `${i + 1}  ${state ? `${state.id}  ` : ""}${atMs[i]} ms`, picture: { input: piece[i]! } })), w, h, columns));
    return { jpegs, atMs };
  } catch (e) { return undrawn(e, late, signal); }
}
/** Both sides are read at full size and made smaller in the same way, so what differs is the piece and not the scaling. */
export async function pairSheets(scope: StoreScope, source: MotionSource, spec: MotionStudioSpec, timesMs: readonly number[], signal: AbortSignal): Promise<{ jpegs: Buffer[]; atMs: number[]; pieceMs: number[] }> {
  const late = AbortSignal.timeout(PAIR_MS), stop = AbortSignal.any([signal, late]), file = workspaceMediaPath(scope, source.file), bin = await frameReader(file, stop);
  const groups = groupsOf(timesMs.length), size = layout(Math.min(PAIRS_ON_A_SHEET, timesMs.length), source);
  const small = (input: Buffer, raw?: { width: number; height: number; channels: 3 }) => sharp(input, raw && { raw }).resize(size.w, size.h, { fit: raw ? "fill" : "contain", background: "#808080" }).flatten({ background: "#808080" }).png().toBuffer();
  try {
    const video: { atMs: number; png: Buffer }[] = [];
    for (const ms of timesMs) { stop.throwIfAborted(); const f = await readFrame(bin, file, source, frameAt(ms, source).frame, source.width, source.height, stop); video.push({ atMs: f.atMs, png: await small(f.pixels, { width: source.width, height: source.height, channels: 3 }) }); }
    const atMs = video.map((v) => v.atMs);
    // A piece that runs on after the video, for the states of its interactions, is drawn at the time asked for.
    const pieceMs = timesMs.map((ms, i) => (ms >= source.durationMs && spec.durationMs > source.durationMs ? Math.min(ms, spec.durationMs) : atMs[i]!));
    const piece = await stills(scope, spec, pieceMs, stop, async (pngs) => {
      const out: Buffer[] = [];
      for (const png of pngs) out.push(await small(png));
      return out;
    });
    const jpegs: Buffer[] = [];
    for (const g of groups) jpegs.push(await labelled(g.flatMap((i) => { return [{ label: `${i + 1}  VIDEO  ${atMs[i]} ms`, picture: { input: video[i]!.png } }, { label: `${i + 1}  PIECE  ${pieceMs[i]} ms`, picture: { input: piece[i]! } }]; }), size.w, size.h, size.columns));
    return { jpegs, atMs, pieceMs };
  } catch (e) { return undrawn(e, late, signal); }
}
