/**
 * Render inputs held by running exports (3z B2, verify R1). A render takes one copy of what it draws when it starts:
 * a motion render or a frame export (PNG, JPG, PDF, a motion poster) holds its frame and layers; a storyboard contact
 * sheet or an app flow sheet holds every frame of the make plus the title and spec it prints. Each page Chromium loads
 * for that render (`/export/frame/...?snap=`, `/export/storyboard/...?snap=`, `/export/app-flow/...?snap=`) draws
 * from that copy, never the live canvas, so an edit (or an edit then an undo) during the capture cannot reach the
 * artifact, and the provenance recorded from the copy is the provenance of the pixels.
 *
 * In this process only (one process per store); the map lives on globalThis so every route bundle shares it. The
 * render drops its entry when it ends. At most SNAPSHOT_MAX entries are held: a new hold past that is refused, never
 * an older one evicted (that would 404 a running render). Media files, posters and font files are still read from
 * disk when a page is drawn (verify R3, a known gap).
 */
import type { FrameSnapshot } from "@/library/server/export/frame-source";
import type { StoryboardSpec } from "@stash/schema";

/** What a sheet page draws: the make's frames, its title and (storyboard) its sheet spec, as read once. */
export type SheetSnapshot = { title: string; frames: FrameSnapshot[]; spec?: StoryboardSpec };
type Kind = "frame" | "storyboard" | "app-flow";
type Held = { kind: Kind; canvasId: string; id: string; value: unknown };

const KEY = Symbol.for("stash.motion-snapshots");
type G = typeof globalThis & { [KEY]?: Map<string, Held> };
const held = () => ((globalThis as G)[KEY] ??= new Map());

export const SNAPSHOT_TOKEN = /^[0-9a-f]{32}$/;
/** Most render inputs held at once (verify R7). Renders run one at a time and exports hold theirs for seconds. */
export const SNAPSHOT_MAX = 16;

/** A hold past SNAPSHOT_MAX: the caller answers 429 and draws nothing. */
export class SnapshotLimitError extends Error {
  constructor() {
    super("too many exports are running; try again when one finishes");
  }
}

function freeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) freeze((v as Record<string, unknown>)[k]);
  }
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

/** Hold a deep, frozen copy of the frame; answers its token. */
export function holdSnapshot(canvasId: string, frameId: string, snap: FrameSnapshot): string {
  return hold("frame", canvasId, frameId, snap);
}

/** The held copy for this canvas and frame, else null (unknown token, or a token for another frame or kind). */
export function heldSnapshot(token: string, canvasId: string, frameId: string): FrameSnapshot | null {
  return find("frame", token, canvasId, frameId) as FrameSnapshot | null;
}

/** Hold a deep, frozen copy of a sheet's input (its make's frames, title, spec); answers its token. */
export function holdSheetSnapshot(kind: "storyboard" | "app-flow", canvasId: string, makeId: string, sheet: SheetSnapshot): string {
  return hold(kind, canvasId, makeId, sheet);
}

/** The held sheet input for this kind, canvas and make, else null. */
export function heldSheetSnapshot(kind: "storyboard" | "app-flow", token: string, canvasId: string, makeId: string): SheetSnapshot | null {
  return find(kind, token, canvasId, makeId) as SheetSnapshot | null;
}

export function dropSnapshot(token: string): void {
  held().delete(token);
}

/** How many render inputs are held now (tests and the cap). */
export function heldCount(): number {
  return held().size;
}

/** Run `fn` with `token` held, and drop it however `fn` ends. */
export async function withHeld<T>(token: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    dropSnapshot(token);
  }
}
