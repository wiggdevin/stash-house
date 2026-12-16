/**
 * Fenced runs (M17): the web server reserved one ad or motion frame for this run (config.fenceFrameId). A fenced run
 * writes only with set_text and set_style, and only on unlocked direct layers of that frame: not the frame itself, not
 * a node elsewhere that this agent made earlier. The check is synchronous and runs on every id right before the write.
 */
import { FENCED_RUN_TOOLS, SEAT_RUN_TOOLS, SEAT_WRITE_TOOLS, type AgentToolName } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "./errors";
import type { ToolContext } from "./tools";

const FENCED_MAKE_TYPES: ReadonlySet<unknown> = new Set(["ad", "motion"]);

/** Refuse a tool outside the fenced set before it runs (the runner never lists one; this holds if it did). */
export function assertFencedTool(ctx: ToolContext, name: AgentToolName): void {
  const frameId = ctx.config.fenceFrameId;
  if (frameId && !FENCED_RUN_TOOLS.includes(name))
    throw new ToolError(`${name} is not available in this run: it is fenced to frame ${frameId} and may only read, and change text and style of that frame's layers`);
}

/** Throws unless every id is an unlocked direct layer of the run's fenced frame, in an unlocked ad or motion frame. No-op when not fenced. */
export function assertInFence(ctx: ToolContext, doc: Doc, ids: readonly string[]): void {
  const frameId = ctx.config.fenceFrameId;
  if (!frameId) return;
  const artboards = doc.getMap("artboards");
  const read = (id: string) => (artboards.get(id) as { toJSON(): Record<string, unknown> } | undefined)?.toJSON();
  const frame = read(frameId);
  const frameOk = frame?.type === "frame" && FENCED_MAKE_TYPES.has(frame.makeType) && frame.locked !== true;
  const problems = [...new Set(ids)].flatMap((id) => {
    if (!frameOk) return [`frame ${frameId} is gone, locked or no longer an ad or motion frame`];
    const n = read(id);
    if (!n) return [`node ${id} not found`];
    if (n.parentId !== frameId) return [`node ${id} is outside frame ${frameId}`];
    if (n.locked === true) return [`node ${id} is locked`];
    return [];
  });
  if (problems.length) throw new ToolError(`${problems.slice(0, 5).join("; ")}. This run may change only unlocked layers of frame ${frameId}.`);
}

/** A design loop seat (Spec 2B): refuse a tool outside SEAT_RUN_TOOLS before it runs (never registered; this holds if it were). */
export function assertSeatTool(ctx: ToolContext, name: AgentToolName): void {
  const seat = ctx.config.seat;
  if (seat && !SEAT_RUN_TOOLS.includes(name))
    throw new ToolError(`${name} is not available to seat ${seat.seat} of a design loop: it may read, build a site and change sites it made`);
}

/**
 * A seat's writes run one at a time per canvas: the web process holds the loop's write lock while the handler writes
 * the canvas document and the make (POST /api/agent/loop/lock). Not a seat or not a write: runs as it is.
 */
export async function withSeatLock<T>(ctx: ToolContext, name: AgentToolName, fn: () => Promise<T>): Promise<T> {
  if (!ctx.config.seat || !SEAT_WRITE_TOOLS.includes(name)) return fn();
  const call = (body: object) => ctx.api("/agent/loop/lock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = await call({ action: "acquire" }).catch(() => null);
  const lease = res?.ok ? ((await res.json().catch(() => null)) as { lease?: unknown } | null)?.lease : undefined;
  if (typeof lease !== "string") throw new ToolError(`${name} could not take the loop's canvas write turn. Nothing was written.`);
  try {
    return await fn();
  } finally {
    await call({ action: "release", lease }).catch(() => null);
  }
}
