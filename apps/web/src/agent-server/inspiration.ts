import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore } from "@stash/data";
/**
 * What the agent takes as inspiration for one message (owner: Agent-A). Devin's complaint (2026-12-07): items he put on
 * the board were not used when he asked the chat. The server now builds the focus itself:
 *   canvas scope: the items behind the selected nodes, else every item node on the canvas (read from the sync server)
 *   library scope: the selected items, else the board Devin is looking at (context.boardId)
 * and sends a capped digest (id, kind, title, colours, typefaces, tags) inside the untrusted context block.
 * The same pass builds the set of items the run may send to an image provider: the selection, every item on this
 * canvas, every item on the context board, plus results the run makes (jobs.ts adds those). A source outside it is
 * re-checked once against the canvas (refresh), without the nodes this conversation's agent placed itself, so the
 * agent cannot place an arbitrary library item and then remix it. Mock placeholders (placeholders.ts) are never in the
 * digest or the set.
 * A frame is a scope (W1-D): when the selection names a frame (selected, or reached through a selected layer or a
 * pinned panel), the digest carries it in `frames` (name, make, shot fields, layers) and the chip carries `scope`.
 * The image layers of that frame are the references; with none, the frame alone is the focus (no canvas fallback).
 * Whenever something is selected the note and the chip say so, never "Nothing is selected".
 * The same read resolves the run's frame grants once (`grantFrameIds`): the explicitly selected frames whose unlocked
 * layers move, resize and set_style may edit. A failed read grants nothing; Google mode grants nothing.
 */
import { focusScope, frameChildren, frameSummary, grantFrameIds, listFrames, listItemNodes, resolveSelectionScope } from "@stash/doc";
import type { AgentFocusScope, AgentInspiration, ChatRequest, ItemSummary } from "@stash/schema";
import type * as Y from "yjs";
import { findBoard, findSummary, listItems } from "@/library/server/catalog";
import { withCanvasPeer, openCanvasPeerGrant, runCanvasPeerGrant } from "./canvas-peer";
import { realItems, realSourceSet } from "./placeholders";

export const DIGEST_MAX_ROWS = 40;
export const DIGEST_MAX_CHARS = 6000;
/** Board items that join the allowed source set (a board can be large; past this the agent pages with get_board). */
const BOARD_ALLOWED_MAX = 1000;

export interface CanvasEntry {
  nodeId: string;
  itemId: string;
  createdBy: string | null;
}

/** A layer of a frame in focus, as the model reads it (text clipped). */
export interface DigestLayer {
  id: string;
  type: string;
  locked?: true;
  text?: string;
  itemId?: string;
  shape?: string;
  hex?: string;
}

/**
 * A frame in focus: structure only; the name, caption and texts are the person's words (untrusted data). `makeId` is
 * null for a site frame (its make is verified only by the site tools) and for every frame in Google mode.
 * `layersEditable`: the frame is in the run's grant list and unlocked, so its unlocked layers are editable in place.
 */
export interface DigestFrame {
  id: string;
  name: string;
  makeType: string;
  makeId: string | null;
  locked: boolean;
  layersEditable: boolean;
  layerCount: number;
  layers: DigestLayer[];
  /** Layers left out (the per-frame cap or the digest's size budget). */
  layersOmitted?: number;
  shot?: { caption?: string; type?: string; camera?: string; durationS?: number; transition?: string };
}

/** What the selection names on the canvas: the chip's scope, the frames for the digest, and every layer of them. */
export interface CanvasFocus {
  scope: AgentFocusScope;
  frames: DigestFrame[];
  layerIds: string[];
  /** The run's frame grants, resolved from this read (grantFrameIds in @stash/doc). */
  grantFrameIds: string[];
}

/** Item nodes and frame layers of a canvas, plus the selection's focus when the reader is given one. */
export interface CanvasRead {
  entries: CanvasEntry[];
  focus: CanvasFocus | null;
}

/** Item nodes and frame layers of a canvas: finished ones only (a running generation placeholder is not an item yet). */
export type CanvasReader = (canvasId: string, selectedNodeIds?: readonly string[]) => Promise<CanvasEntry[] | CanvasRead>;

const asRead = (r: CanvasEntry[] | CanvasRead): CanvasRead => (Array.isArray(r) ? { entries: r, focus: null } : r);

/** Frames listed in the digest, and layers listed per frame. */
export const DIGEST_MAX_FRAMES = 8;
export const DIGEST_MAX_LAYERS = 24;
/** One budget for the serialized `frames` payload, counted as sent (JSON with "<" escaped, as buildPrompt does). */
export const DIGEST_MAX_FRAME_CHARS = 6000;

const sentChars = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").length;

/**
 * The frames that fit the budget, in order: each frame's layers are added one by one while the whole list fits; a
 * frame whose header no longer fits ends the list. Every frame keeps an exact `layersOmitted`.
 */
export function fitFrames(frames: readonly DigestFrame[], budget = DIGEST_MAX_FRAME_CHARS): DigestFrame[] {
  const out: DigestFrame[] = [];
  for (const f of frames) {
    const { layersOmitted: _cut, ...rest } = f;
    const withLayers = (layers: DigestLayer[]): DigestFrame => ({ ...rest, layers, ...(f.layerCount > layers.length ? { layersOmitted: f.layerCount - layers.length } : {}) });
    let cur = withLayers([]);
    if (sentChars([...out, cur]) > budget) break;
    for (const l of f.layers) {
      const next = withLayers([...cur.layers, l]);
      if (sentChars([...out, next]) > budget) break;
      cur = next;
    }
    out.push(cur);
  }
  return out;
}

function digestLayer(n: Record<string, unknown> & { id: string; type: string }): DigestLayer {
  return {
    id: n.id,
    type: n.type,
    ...(n.locked === true ? { locked: true as const } : {}),
    ...(typeof n.text === "string" ? { text: clip(n.text, 120) } : {}),
    ...(typeof n.itemId === "string" ? { itemId: n.itemId } : {}),
    ...(typeof n.shape === "string" ? { shape: n.shape } : {}),
    ...(typeof n.hex === "string" ? { hex: n.hex } : {}),
  };
}

/** The selection's focus on this doc (pure; null when nothing selected is on the canvas). */
export function canvasFocus(doc: Y.Doc, selectedNodeIds: readonly string[]): CanvasFocus | null {
  const scope = focusScope(doc, selectedNodeIds);
  if (!scope) return null;
  const s = resolveSelectionScope(doc, selectedNodeIds);
  const grants = grantFrameIds(doc, s.selected);
  const ids = s.frames.length ? s.frames : scope.frames.map((f) => f.id);
  const layerIds: string[] = [];
  const frames = ids.flatMap((id, i) => {
    const f = frameSummary(doc, id);
    if (!f) return [];
    layerIds.push(...f.layerIds);
    if (i >= DIGEST_MAX_FRAMES) return [];
    const shot = f.shot ? { ...f.shot, ...(f.shot.caption !== undefined ? { caption: clip(f.shot.caption, 200) } : {}) } : undefined;
    const layers = frameChildren(doc, id).slice(0, DIGEST_MAX_LAYERS).map((n) => digestLayer(n as unknown as Record<string, unknown> & { id: string; type: string }));
    return [{
      id,
      name: clip(f.name, 80),
      makeType: f.makeType,
      makeId: f.makeType === "site" ? null : f.makeId,
      locked: f.locked,
      layersEditable: grants.includes(id) && !f.locked,
      layerCount: f.layers,
      layers,
      ...(f.layers > layers.length ? { layersOmitted: f.layers - layers.length } : {}),
      ...(shot ? { shot } : {}),
    }];
  });
  return { scope, frames: fitFrames(frames), layerIds, grantFrameIds: grants };
}

export const readCanvasEntries =
  (timeoutMs: number, runId?:string): CanvasReader =>
  async (canvasId, selectedNodeIds = []) => {
    const grant=runId?runCanvasPeerGrant(runId,canvasId):openCanvasPeerGrant(canvasId);
    return withCanvasPeer(
      grant.documentName,
      (doc): CanvasRead => ({
        entries: [
          ...listItemNodes(doc)
            .filter((n) => !n.genStatus || n.genStatus === "success")
            .map((n) => ({ nodeId: n.id, itemId: n.itemId, createdBy: n.createdBy ?? null })),
          // Library images placed as layers inside a maker frame are on the canvas too (QA 2026-12-09: the agent refused to reuse one).
          ...listFrames(doc).flatMap((f) =>
            frameChildren(doc, f.id).flatMap((n) => (n.type === "layer" ? [{ nodeId: n.id, itemId: n.itemId, createdBy: n.createdBy ?? null }] : [])),
          ),
        ],
        focus: canvasFocus(doc, selectedNodeIds),
      }),
      { timeoutMs, token:grant.token },
    );
  };

export interface DigestRow {
  id: string;
  kind: string;
  title: string;
  colors: string[];
  typefaces: string[];
  tags: string[];
}

export interface Inspiration {
  chip: AgentInspiration;
  /** Goes into <untrusted_context> as `inspiration`; null when nothing is in focus. */
  digest: {
    source: AgentInspiration["source"];
    total: number;
    shown: number;
    note: string;
    board?: { id: string; title: string };
    frames?: DigestFrame[];
    /** Frames in focus that `frames` leaves out (the frame cap or the size budget). */
    framesOmitted?: number;
    items: DigestRow[];
  } | null;
  /** The run's frame grants (STASH_AGENT_FRAME_GRANTS); empty without a canvas read, in Google mode and in library scope. */
  grantFrameIds: string[];
  /** Items the run may send to an image provider. */
  allowed: Set<string>;
  /** Re-read the canvas (without this conversation's own agent nodes) and add its items; null in library scope. */
  refresh: ((allowed: Set<string>) => Promise<void>) | null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function row(s: ItemSummary): DigestRow {
  return {
    id: s.id,
    kind: s.kind,
    title: clip(s.title, 80),
    colors: s.colors.slice(0, 5),
    typefaces: s.typefaces.slice(0, 3).map((t) => clip(t, 40)),
    tags: s.tags.slice(0, 6).map((t) => clip(t, 30)),
  };
}

/** Summaries for the ids in order, at most DIGEST_MAX_ROWS rows and about DIGEST_MAX_CHARS of JSON. */
export function digestRows(storeScope: StoreScope, ids: readonly string[]): DigestRow[] {
  const rows: DigestRow[] = [];
  let chars = 0;
  for (const id of ids) {
    if (rows.length >= DIGEST_MAX_ROWS) break;
    const s = findSummary(id, scopedStore(storeScope));
    if (!s) continue;
    const r = row(s);
    const n = JSON.stringify(r).length;
    if (chars + n > DIGEST_MAX_CHARS) break;
    chars += n;
    rows.push(r);
  }
  return rows;
}

const unique = (ids: Iterable<string>) => [...new Set(ids)];

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The note for a canvas selection: facts only (what is selected, which layers are in the edit scope), no promises.
 * The frame names stay in the `frames` data, out of this prose. `editable` counts the listed frames with
 * layersEditable (0 in Google mode); `viewFrame` is true when this run has view_frame; `listed` is how many frames
 * `frames` lists.
 */
export function focusNote(
  scope: AgentFocusScope,
  o: { items: number; canvasItems: number; editable: number; viewFrame: boolean; listed?: number },
): string {
  const n = scope.frameCount;
  const listed = o.listed ?? n;
  const refs = o.items
    ? " The items in `items` are the references."
    : scope.via
      ? ` ${plural(n, "The frame holds", "The frames hold")} no library items; get_canvas lists the rest of the canvas.`
      : o.canvasItems
        ? " The selection holds no library items, so every item on this canvas is a reference. get_canvas has positions; view_items shows the images."
        : "";
  const omitted = listed < n ? ` \`frames\` lists ${listed} of ${n}; get_selection lists every one.` : "";
  if (scope.via === "selected") {
    const them = plural(n, "it", "them");
    const its = plural(n, "its", "their");
    const edits = o.editable
      ? " Unlocked layers of a frame with layersEditable are in the edit scope of move_nodes, resize_node and set_style."
      : "";
    const more = scope.others ? ` ${scope.others} other selected ${plural(scope.others, "node is", "nodes are")} in focus too.` : "";
    const sight = o.viewFrame ? "; view_frame shows a frame" : "";
    return `Devin selected ${plural(n, "the frame", `${n} frames`)} in \`frames\`: this message is about ${them} and ${its} layers.${omitted}${edits}${more} get_selection lists the layers${sight}.${refs}`;
  }
  if (scope.via) {
    const id = scope.frames[0]?.id ?? "";
    const named = SAFE_ID.test(id) ? `frame ${id}` : "the frame in `frames`";
    const inside = scope.inside ?? scope.others;
    const outside = scope.inside === undefined ? 0 : scope.others;
    const how =
      scope.via === "child"
        ? `${inside} ${plural(inside, "layer", "layers")} of ${named}${outside ? ` and ${outside} other ${plural(outside, "node", "nodes")}` : ""}`
        : `a panel pinned to ${named}`;
    const sight = o.viewFrame && SAFE_ID.test(id) ? ` view_frame with frameIds ["${id}"] shows it.` : "";
    return `Devin selected ${how}: that frame is the context for this message. Its other layers are not selected.${sight}${refs}`;
  }
  return `Devin selected ${scope.others} ${plural(scope.others, "node", "nodes")}.${refs}`;
}

const NOTES: Record<AgentInspiration["source"], string> = {
  selection: "The items Devin selected: the references for this message.",
  canvas: "Nothing is selected, so every item on this canvas is a reference for this message. get_canvas has positions; view_items shows the images.",
  board: "Devin is on this board; its items are the references for this message. get_board pages through the rest; view_items shows the images.",
  items: "The items Devin selected in the library: the references for this message.",
  none: "",
};

function inspirationOf(storeScope: StoreScope, source: AgentInspiration["source"], all: string[], extra: Partial<AgentInspiration> = {}): Pick<Inspiration, "chip" | "digest"> {
  const focus = realItems(storeScope, all);
  const items = digestRows(storeScope, focus);
  const chip: AgentInspiration = { source: items.length ? source : "none", count: items.length, total: items.length ? focus.length : 0, ...extra };
  const digest = items.length
    ? { source, total: focus.length, shown: items.length, note: `${NOTES[source]}${focus.length > items.length ? ` The digest shows ${items.length} of ${focus.length}.` : ""}`, items }
    : null;
  return { chip, digest };
}

/** All item ids on a board, up to BOARD_ALLOWED_MAX. */
function boardItemIds(storeScope: StoreScope, boardId: string): string[] {
  return listItems({ board: boardId, limit: BOARD_ALLOWED_MAX }, scopedStore(storeScope)).items.map((s) => s.id);
}

export async function buildInspiration(
  storeScope: StoreScope,
  req: ChatRequest,
  o: { agentOrigin: string; readCanvas: CanvasReader; frameEdits?: boolean; viewFrame?: boolean },
): Promise<Inspiration> {
  const none: string[] = [];
  const ctx = req.context;
  const allowed = realSourceSet(storeScope, ctx.itemIds);
  // Maker layer: tray picks (role background | component) are references too, when they resolve.
  for (const p of ctx.picks ?? []) if (findSummary(p.itemId, scopedStore(storeScope))) allowed.add(p.itemId);

  if (req.scope.type === "canvas") {
    const canvasId = req.scope.canvasId;
    let read: CanvasRead | null = null;
    try {
      read = asRead(await o.readCanvas(canvasId, ctx.selectedNodeIds));
    } catch {
      read = null; // the sync server is down: the client's selection still counts
    }
    const refresh = async (set: Set<string>) => {
      const now = asRead(await o.readCanvas(canvasId)).entries;
      for (const e of now) if (e.createdBy !== o.agentOrigin) set.add(e.itemId);
    };
    const entries = read?.entries ?? null;
    const focus = read?.focus ?? null;
    const selectedNodes = new Set(ctx.selectedNodeIds);
    if (!entries) {
      const { chip, digest } = inspirationOf(storeScope, "selection", unique(ctx.itemIds));
      if (digest) digest.note += " (The canvas could not be read; call get_canvas.)";
      return { chip, digest, allowed, refresh, grantFrameIds: none };
    }
    // Same rule as the refresh: items this conversation's agent placed do not become sources on a later turn.
    for (const e of entries) if (e.createdBy !== o.agentOrigin || selectedNodes.has(e.nodeId)) allowed.add(e.itemId);
    // The image layers of a frame in focus are picked as if selected (W1-D).
    const inFocus = new Set([...selectedNodes, ...(focus?.layerIds ?? [])]);
    const picked = unique(entries.filter((e) => inFocus.has(e.nodeId)).map((e) => e.itemId));
    const r = picked.length
      ? inspirationOf(storeScope, "selection", picked)
      : focus?.scope.via
        ? inspirationOf(storeScope, "selection", [])
        : inspirationOf(storeScope, "canvas", unique(entries.map((e) => e.itemId)));
    if (!focus) return { ...r, allowed, refresh, grantFrameIds: none };
    const frameEdits = o.frameEdits ?? process.env.STASH_AUTH_MODE !== "google";
    // Google mode: no grants, no make ids (the site tools and get_selection there report none either).
    const frames = frameEdits ? focus.frames : focus.frames.map((f) => ({ ...f, makeId: null, layersEditable: false }));
    const framesOmitted = focus.scope.frameCount - frames.length;
    const items = r.digest?.source === "selection" ? r.digest.items.length : 0;
    const note = focusNote(focus.scope, {
      items,
      canvasItems: r.digest?.source === "canvas" ? r.digest.items.length : 0,
      editable: frames.filter((f) => f.layersEditable).length,
      viewFrame: o.viewFrame ?? false,
      listed: frames.length,
    });
    const shownOf = r.digest && r.digest.total > r.digest.shown ? ` The digest shows ${r.digest.shown} of ${r.digest.total}.` : "";
    const digest = {
      ...(r.digest ?? { source: "selection" as const, total: 0, shown: 0, items: [] }),
      note: `${note}${shownOf}`,
      ...(frames.length ? { frames } : {}),
      ...(framesOmitted > 0 ? { framesOmitted } : {}),
    };
    return { chip: { ...r.chip, scope: focus.scope }, digest, allowed, refresh, grantFrameIds: frameEdits ? focus.grantFrameIds : none };
  }

  const board = ctx.boardId ? findBoard(ctx.boardId, scopedStore(storeScope)) : null;
  if (board) for (const id of boardItemIds(storeScope, board.id)) allowed.add(id);
  const selected = unique(ctx.itemIds).filter((id) => findSummary(id, scopedStore(storeScope)));
  if (selected.length) {
    const r = inspirationOf(storeScope, "items", selected);
    return { ...r, allowed, refresh: null, grantFrameIds: none };
  }
  if (board) {
    // Mocks are dropped before the digest rows are cut, and the totals count real items only (Neon review NIT 1).
    // Past BOARD_ALLOWED_MAX the unread rest is counted as listed.
    const listed = listItems({ board: board.id, limit: BOARD_ALLOWED_MAX }, scopedStore(storeScope));
    const ids = listed.items.map((s) => s.id);
    const r = inspirationOf(storeScope, "board", ids, { boardId: board.id, boardTitle: clip(board.title, 80) });
    const total = realItems(storeScope, ids).length + Math.max(0, listed.total - ids.length);
    r.chip.total = r.chip.count ? total : 0;
    if (r.digest) {
      r.digest.total = total;
      r.digest.note = `${NOTES.board}${total > r.digest.shown ? ` The digest shows ${r.digest.shown} of ${total}.` : ""}`;
    }
    if (r.digest) r.digest.board = { id: board.id, title: clip(board.title, 80) };
    return { ...r, allowed, refresh: null, grantFrameIds: none };
  }
  return { chip: { source: "none", count: 0, total: 0 }, digest: null, allowed, refresh: null, grantFrameIds: none };
}
