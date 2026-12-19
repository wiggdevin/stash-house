import type { StoryboardSpec } from "@stash/schema";
import type { FrameSnapshot } from "@/library/server/export/frame-source";

export type SheetSnapshot = { title: string; frames: FrameSnapshot[]; spec?: StoryboardSpec };
type Kind = "frame" | "storyboard" | "app-flow";
type Held = { kind: Kind; canvasId: string; id: string; value: unknown };

const KEY = Symbol.for("stash.motion-snapshots");
const held = () => ((globalThis as typeof globalThis & { [KEY]?: Map<string, Held> })[KEY] ??= new Map());
const SNAPSHOT_TOKEN = /^[0-9a-f]{32}$/;
export const SNAPSHOT_MAX = 16;
export class SnapshotLimitError extends Error { constructor() { super("too many exports are running; try again when one finishes"); } }

function freeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) { Object.freeze(v); for (const k of Object.keys(v)) freeze((v as Record<string, unknown>)[k]); }
  return v;
}
function hold(kind: Kind, canvasId: string, id: string, value: unknown): string {
  const map = held();
  if (map.size >= SNAPSHOT_MAX) throw new SnapshotLimitError();
  const token = crypto.randomUUID().replaceAll("-", "");
  map.set(token, { kind, canvasId, id, value: freeze(structuredClone(value)) });
  return token;
}
function find(kind: Kind, token: string, canvasId: string, id: string): unknown {
  const h = SNAPSHOT_TOKEN.test(token) ? held().get(token) : undefined;
  return h && h.kind === kind && h.canvasId === canvasId && h.id === id ? h.value : null;
}

export const holdSnapshot = (canvasId: string, frameId: string, snap: FrameSnapshot) => hold("frame", canvasId, frameId, snap);
export const heldSnapshot = (token: string, canvasId: string, frameId: string) => find("frame", token, canvasId, frameId) as FrameSnapshot | null;
export const holdSheetSnapshot = (kind: "storyboard" | "app-flow", canvasId: string, makeId: string, sheet: SheetSnapshot) => hold(kind, canvasId, makeId, sheet);
export const heldSheetSnapshot = (kind: "storyboard" | "app-flow", token: string, canvasId: string, makeId: string) => find(kind, token, canvasId, makeId) as SheetSnapshot | null;
export const dropSnapshot = (token: string): void => { held().delete(token); };
export const heldCount = (): number => held().size;
export async function withHeld<T>(token: string, fn: () => Promise<T>): Promise<T> { try { return await fn(); } finally { dropSnapshot(token); } }
