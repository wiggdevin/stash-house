/** The video and the piece side by side: for each time, the frame of the video on the left and the piece as our player draws it on the right, at one scale. */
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
/** Both sides are read at full size and made smaller in the same way, so what differs is the piece and not the scaling. */
export async function pairSheets(scope: StoreScope, source: MotionSource, spec: MotionStudioSpec, timesMs: readonly number[], signal: AbortSignal): Promise<{ jpegs: Buffer[]; atMs: number[]; pieceMs: number[] }> {
  const late = AbortSignal.timeout(PAIR_MS), stop = AbortSignal.any([signal, late]), file = workspaceMediaPath(scope, source.file), bin = await frameReader(file, stop);
  const groups = Array.from({ length: Math.ceil(timesMs.length / PAIRS_ON_A_SHEET) }, (_, i) => timesMs.slice(i * PAIRS_ON_A_SHEET, (i + 1) * PAIRS_ON_A_SHEET)), size = layout(Math.min(PAIRS_ON_A_SHEET, timesMs.length), source);
  const small = (input: Buffer, raw?: { width: number; height: number; channels: 3 }) => sharp(input, raw && { raw }).resize(size.w, size.h, { fit: raw ? "fill" : "contain", background: "#808080" }).flatten({ background: "#808080" }).png().toBuffer();
  try {
    const video: { atMs: number; png: Buffer }[] = [];
    for (const ms of timesMs) { stop.throwIfAborted(); const f = await readFrame(bin, file, source, frameAt(ms, source).frame, source.width, source.height, stop); video.push({ atMs: f.atMs, png: await small(f.pixels, { width: source.width, height: source.height, channels: 3 }) }); }
    const atMs = video.map((v) => v.atMs);
    // A piece that runs on after the video, for the states of its interactions, is drawn at the time asked for.
    const pieceMs = timesMs.map((ms, i) => (ms >= source.durationMs && spec.durationMs > source.durationMs ? Math.min(ms, spec.durationMs) : atMs[i]!));
    const piece = await withMotionJob(stop, () => {}, (dir) => writeFileSync(join(dir, "spec.json"), JSON.stringify(spec), { mode: 0o600 }), async (dir, run) => {
      await run({ kind: "stills", spec: join(dir, "spec.json"), media: [...mediaFiles(scope, spec), ...fontFiles(spec)].map((m) => ({ key: m.key, file: m.file, type: m.mime })), timesMs: pieceMs, out: dir, timeoutMs: PAIR_MS });
      const out: Buffer[] = [];
      for (const i of atMs.keys()) out.push(await small(readFileSync(join(dir, `${i}.png`))));
      return out;
    });
    let n = 0;
    const jpegs: Buffer[] = [];
    for (const g of groups) jpegs.push(await labelled(g.flatMap(() => { const i = n++; return [{ label: `${i + 1}  VIDEO  ${atMs[i]} ms`, picture: { input: video[i]!.png } }, { label: `${i + 1}  PIECE  ${pieceMs[i]} ms`, picture: { input: piece[i]! } }]; }), size.w, size.h, size.columns));
    return { jpegs, atMs, pieceMs };
  } catch (e) {
    if (late.aborted && !signal.aborted) throw new AgentHttpError(429, "The piece could not be drawn in time, because this machine is busy with another video. Ask for the same times again in a minute, or for fewer.");
    if (e instanceof MotionJobError && !signal.aborted) throw new AgentHttpError(e.reason === "busy" ? 429 : 422, `The piece could not be drawn: ${e.message}`);
    throw e;
  }
}
