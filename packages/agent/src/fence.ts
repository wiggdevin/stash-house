import { FENCED_RUN_TOOLS, SEAT_RUN_TOOLS, SEAT_WRITE_TOOLS, type AgentToolName } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "./errors";
import { post } from "./maker/http";
import type { ToolContext } from "./tools";

const FENCED_MAKE_TYPES: ReadonlySet<unknown> = new Set(["ad", "motion"]);

export function assertFencedTool(ctx: ToolContext, name: AgentToolName): void {
  if (ctx.config.fenceFrameId && !FENCED_RUN_TOOLS.includes(name))
    throw new ToolError(`${name} is not available in this run: it is fenced to frame ${ctx.config.fenceFrameId} and may only read, and change text and style of that frame's layers`);
}

export function assertInFence(ctx: ToolContext, doc: Doc, ids: readonly string[]): void {
  const frameId = ctx.config.fenceFrameId;
  if (!frameId) return;
  const artboards = doc.getMap("artboards"), read = (id: string) => (artboards.get(id) as { toJSON(): Record<string, unknown> } | undefined)?.toJSON();
  const frame = read(frameId), frameOk = frame?.type === "frame" && FENCED_MAKE_TYPES.has(frame.makeType) && frame.locked !== true;
  const problems = [...new Set(ids)].flatMap((id) => {
    if (!frameOk) return [`frame ${frameId} is gone, locked or no longer an ad or motion frame`];
    const n = read(id);
    if (!n) return [`node ${id} not found`];
    if (n.parentId !== frameId) return [`node ${id} is outside frame ${frameId}`];
    return n.locked === true ? [`node ${id} is locked`] : [];
  });
  if (problems.length) throw new ToolError(`${problems.slice(0, 5).join("; ")}. This run may change only unlocked layers of frame ${frameId}.`);
}

export function assertSeatTool(ctx: ToolContext, name: AgentToolName): void {
  if (ctx.config.seat && !SEAT_RUN_TOOLS.includes(name))
    throw new ToolError(`${name} is not available to seat ${ctx.config.seat.seat} of a design loop: it may read, build a site and change sites it made`);
}

export async function withSeatLock<T>(ctx: ToolContext, name: AgentToolName, fn: () => Promise<T>): Promise<T> {
  if (!ctx.config.seat || !SEAT_WRITE_TOOLS.includes(name)) return fn();
  const callLock = (body: object) => ctx.api("/agent/loop/lock", post(body));
  const res = await callLock({ action: "acquire" }).catch(() => null);
  const lease = res?.ok ? ((await res.json().catch(() => null)) as { lease?: unknown } | null)?.lease : undefined;
  if (typeof lease !== "string") throw new ToolError(`${name} could not take the loop's canvas write turn. Nothing was written.`, { failure: { status: res?.status } });
  try { return await fn(); } finally { await callLock({ action: "release", lease }).catch(() => null); }
}
