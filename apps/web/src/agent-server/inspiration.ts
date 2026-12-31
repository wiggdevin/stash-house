import { getStore as scopedStore } from "@stash/data";
import { focusScope, frameChildren, frameSummary, grantFrameIds, listFrames, listItemNodes, resolveSelectionScope, root } from "@stash/doc";
import { REFERENCE_DIGEST_LINE, type AgentFocusScope, type AgentInspiration, type ChatRequest, type ItemSummary, type StoreScope } from "@stash/schema";
import type * as Y from "yjs";
import { findBoard, findSummary, listItems } from "@/library/server/catalog";
import { openCanvasPeerGrant, runCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { realItems, realSourceSet } from "./placeholders";

export const DIGEST_MAX_CHARS = 6000, DIGEST_NOTE_MAX = 200, DIGEST_MAX_LAYERS = 24, DIGEST_MAX_FRAME_CHARS = 6000, DIGEST_MORE_MAX_CHARS = 14_000;
const DIGEST_MAX_ROWS = 40, DIGEST_MAX_FRAMES = 8, BOARD_ALLOWED_MAX = 1000, CANVAS_READ_DEFAULT = 200, CANVAS_READ_MAX = 500;
const FRAME_CHILDREN_READ_MAX = 40, CANVAS_FRAMES_READ_MAX = 50, SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAMED_ITEM = /\bu_[0-9a-f]{32}\b/g, NAMED_MAX = 40;

interface CanvasEntry { nodeId: string; itemId: string; createdBy: string | null; role?: string; note?: string; groupId?: string; groupName?: string; frameId?: string; unlisted?: true; }
interface DigestReference { role?: string; note?: string; group?: string; }
interface DigestLayer { id: string; type: string; locked?: true; text?: string; itemId?: string; shape?: string; hex?: string; }
interface DigestFrame {
  id: string; name: string; makeType: string; makeId: string | null; locked: boolean; layersEditable: boolean;
  layerCount: number; layers: DigestLayer[]; layersOmitted?: number;
  shot?: { caption?: string; type?: string; camera?: string; durationS?: number; transition?: string };
}
interface CanvasFocus { scope: AgentFocusScope; frames: DigestFrame[]; layerIds: string[]; readableLayerIds?: string[]; grantFrameIds: string[]; }
interface CanvasRead { entries: CanvasEntry[]; focus: CanvasFocus | null; }
type CanvasReader = (canvasId: string, selectedNodeIds?: readonly string[]) => Promise<CanvasEntry[] | CanvasRead>;
interface DigestRow { id: string; kind: string; title: string; colors: string[]; typefaces: string[]; tags: string[]; role?: string; note?: string; group?: string; }
/** A reference past the detailed rows: enough to know it is there and to look at it. */
interface DigestMore { id: string; title: string; group?: string; }
export interface Inspiration {
  chip: AgentInspiration;
  digest: { source: AgentInspiration["source"]; total: number; shown: number; note: string; board?: { id: string; title: string }; frames?: DigestFrame[]; framesOmitted?: number; items: DigestRow[]; more?: DigestMore[] } | null;
  grantFrameIds: string[]; allowed: Set<string>;
  /** Every item on the canvas, whoever placed it: for local use only, never a generation source. */
  onCanvas?: Set<string>; refresh: ((allowed: Set<string>, onCanvas?: Set<string>) => Promise<void>) | null;
}
interface DigestCutHint { origin?: "direct" | "group" | "frame" | "mixed"; canvasTotal?: number; canvasHasMore?: boolean; frameReadableOmitted?: number; directOmitted?: number; unlistedOmitted?: number; }

const asRead = (r: CanvasEntry[] | CanvasRead): CanvasRead => (Array.isArray(r) ? { entries: r, focus: null } : r);
const sentChars = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").length;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const unique = (ids: Iterable<string>) => [...new Set(ids)];
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const rowChars = (r: DigestRow) => JSON.stringify(JSON.stringify(r)).length - 2;

function fitFrames(frames: readonly DigestFrame[], budget = DIGEST_MAX_FRAME_CHARS): DigestFrame[] {
  const out: DigestFrame[] = [];
  for (const { layersOmitted: _cut, ...rest } of frames) {
    const withLayers = (layers: DigestLayer[]): DigestFrame => ({ ...rest, layers, ...(rest.layerCount > layers.length ? { layersOmitted: rest.layerCount - layers.length } : {}) });
    let cur = withLayers([]);
    if (sentChars([...out, cur]) > budget) break;
    for (const l of rest.layers) { const next = withLayers([...cur.layers, l]); if (sentChars([...out, next]) > budget) break; cur = next; }
    out.push(cur);
  }
  return out;
}

const digestLayer = (n: Record<string, unknown> & { id: string; type: string }): DigestLayer => ({
  id: n.id, type: n.type, ...(n.locked === true ? { locked: true as const } : {}),
  ...(typeof n.text === "string" ? { text: clip(n.text, 120) } : {}), ...(typeof n.itemId === "string" ? { itemId: n.itemId } : {}),
  ...(typeof n.shape === "string" ? { shape: n.shape } : {}), ...(typeof n.hex === "string" ? { hex: n.hex } : {}),
});

export function canvasFocus(doc: Y.Doc, selectedNodeIds: readonly string[]): CanvasFocus | null {
  const scope = focusScope(doc, selectedNodeIds);
  if (!scope) return null;
  const s = resolveSelectionScope(doc, selectedNodeIds), grants = grantFrameIds(doc, s.selected);
  const ids = s.frames.length ? s.frames : scope.frames.map((f) => f.id), layerIds: string[] = [], readableLayerIds: string[] = [];
  const frames = ids.flatMap((id, i) => {
    const f = frameSummary(doc, id);
    if (!f) return [];
    layerIds.push(...f.layerIds);
    if (scope.via === "selected") readableLayerIds.push(...f.layerIds.slice(0, FRAME_CHILDREN_READ_MAX));
    if (i >= DIGEST_MAX_FRAMES) return [];
    const shot = f.shot ? { ...f.shot, ...(f.shot.caption !== undefined ? { caption: clip(f.shot.caption, 200) } : {}) } : undefined;
    const layers = frameChildren(doc, id).slice(0, DIGEST_MAX_LAYERS).map((n) => digestLayer(n as unknown as Record<string, unknown> & { id: string; type: string }));
    return [{ id, name: clip(f.name, 80), makeType: f.makeType, makeId: f.makeType === "site" ? null : f.makeId, locked: f.locked, layersEditable: grants.includes(id) && !f.locked, layerCount: f.layers, layers, ...(f.layers > layers.length ? { layersOmitted: f.layers - layers.length } : {}), ...(shot ? { shot } : {}) }];
  });
  return { scope, frames: fitFrames(frames), layerIds, readableLayerIds, grantFrameIds: grants };
}

export function canvasEntries(doc: Y.Doc): CanvasEntry[] {
  const sections = root(doc, "sections");
  const groupOf = (parentId: unknown): Pick<CanvasEntry, "groupId" | "groupName"> => {
    const s = typeof parentId === "string" ? (sections.get(parentId) as { get(k: string): unknown } | undefined) : undefined;
    return s ? { groupId: parentId as string, groupName: String(s.get("name") ?? "") } : {};
  };
  // Who chose the node's picture: a replace records it beside createdBy.
  const chosenBy = (n: object & { createdBy?: string | null }) => { const by = (n as { itemBy?: unknown }).itemBy; return typeof by === "string" ? by : n.createdBy ?? null; };
  const refOf = (n: { referenceRole?: unknown; referenceNote?: unknown }): Pick<CanvasEntry, "role" | "note"> => ({
    ...(typeof n.referenceRole === "string" ? { role: n.referenceRole } : {}), ...(typeof n.referenceNote === "string" ? { note: n.referenceNote } : {}),
  });
  return [
    ...listItemNodes(doc).filter((n) => !n.genStatus || n.genStatus === "success").map((n) => ({ nodeId: n.id, itemId: n.itemId, createdBy: chosenBy(n), ...refOf(n), ...groupOf(n.parentId) })),
    ...listFrames(doc).flatMap((f, fi, frames) => frameChildren(doc, f.id).flatMap((n, i) =>
      n.type === "layer" ? [{ nodeId: n.id, frameId: f.id, itemId: n.itemId, createdBy: chosenBy(n), ...refOf(n as never), ...groupOf(f.parentId), ...(i >= FRAME_CHILDREN_READ_MAX || fi < frames.length - CANVAS_FRAMES_READ_MAX ? { unlisted: true as const } : {}) }] : [])),
  ];
}

export const readCanvasEntries = (timeoutMs: number, runId?: string): CanvasReader => async (canvasId, selectedNodeIds = []) => {
  const grant = runId ? runCanvasPeerGrant(runId, canvasId) : openCanvasPeerGrant(canvasId);
  return withCanvasPeer(grant.documentName, (doc): CanvasRead => ({ entries: canvasEntries(doc), focus: canvasFocus(doc, selectedNodeIds) }), { timeoutMs, token: grant.token });
};

const row = (s: ItemSummary): DigestRow => ({ id: s.id, kind: s.kind, title: clip(s.title, 80), colors: s.colors.slice(0, 5), typefaces: s.typefaces.slice(0, 3).map((t) => clip(t, 40)), tags: s.tags.slice(0, 6).map((t) => clip(t, 30)) });

export function digestRows(storeScope: StoreScope, ids: readonly string[], refs?: ReadonlyMap<string, DigestReference>): DigestRow[] {
  const rows: DigestRow[] = [], store = scopedStore(storeScope);
  let chars = 0;
  for (const id of ids) {
    if (rows.length >= DIGEST_MAX_ROWS) break;
    const s = findSummary(id, store);
    if (!s) continue;
    const ref = refs?.get(id);
    let r: DigestRow = { ...row(s), ...(ref?.role ? { role: ref.role } : {}), ...(ref?.group ? { group: clip(ref.group, 80) } : {}) };
    if (ref?.note) { const withNote = { ...r, note: clip(ref.note, DIGEST_NOTE_MAX) }; if (chars + rowChars(withNote) <= DIGEST_MAX_CHARS) r = withNote; }
    const n = rowChars(r);
    if (chars + n > DIGEST_MAX_CHARS) break;
    chars += n; rows.push(r);
  }
  return rows;
}

/** The references the detailed rows had no room for, by id, title and group, so that none is hidden from the agent. */
export function digestMore(storeScope: StoreScope, ids: readonly string[], refs?: ReadonlyMap<string, DigestReference>): DigestMore[] {
  const rows: DigestMore[] = [], store = scopedStore(storeScope);
  let chars = 0;
  for (const id of ids) {
    const s = findSummary(id, store), group = refs?.get(id)?.group;
    if (!s) continue;
    const r: DigestMore = { id, title: clip(s.title, 40), ...(group ? { group: clip(group, 40) } : {}) };
    chars += JSON.stringify(JSON.stringify(r).replace(/</g, "\\u003c")).length - 1;
    if (chars > DIGEST_MORE_MAX_CHARS) break;
    rows.push(r);
  }
  return rows;
}
const moreNote = (shown: number, more: number) => (more ? ` \`items\` describes ${shown}; \`more\` names ${more} more by id, title and group, and they are references just the same: view_items shows them.` : "");

export function digestReferences(entries: readonly CanvasEntry[]): Map<string, DigestReference> {
  const out = new Map<string, DigestReference>();
  for (const e of entries) if (!out.has(e.itemId) && (e.role || e.note || e.groupName))
    out.set(e.itemId, { ...(e.role ? { role: e.role } : {}), ...(e.note ? { note: e.note } : {}), ...(e.groupName ? { group: e.groupName } : {}) });
  return out;
}

export function focusNote(scope: AgentFocusScope, o: { items: number; canvasItems: number; editable: number; viewFrame: boolean; listed?: number }): string {
  const n = scope.frameCount, listed = o.listed ?? n;
  const refs = o.items ? " The items in `items` are the references."
    : scope.via ? ` ${plural(n, "The frame holds", "The frames hold")} no library items; get_canvas lists the rest of the canvas.`
    : o.canvasItems ? " The selection holds no library items, so every item on this canvas is a reference. get_canvas has positions; view_items shows the images." : "";
  const omitted = listed < n ? ` \`frames\` lists ${listed} of ${n}; get_selection lists every one.` : "";
  if (scope.via === "selected") {
    const edits = o.editable ? " Unlocked layers of a frame with layersEditable are in the edit scope of move_nodes, resize_node and set_style." : "";
    const more = scope.others ? ` ${scope.others} other selected ${plural(scope.others, "node is", "nodes are")} in focus too.` : "";
    return `the user selected ${plural(n, "the frame", `${n} frames`)} in \`frames\`: this message is about ${plural(n, "it", "them")} and ${plural(n, "its", "their")} layers.${omitted}${edits}${more} get_selection lists the layers${o.viewFrame ? "; view_frame shows a frame" : ""}.${refs}`;
  }
  if (scope.via) {
    const id = scope.frames[0]?.id ?? "", named = SAFE_ID.test(id) ? `frame ${id}` : "the frame in `frames`";
    const inside = scope.inside ?? scope.others, outside = scope.inside === undefined ? 0 : scope.others;
    const how = scope.via === "child" ? `${inside} ${plural(inside, "layer", "layers")} of ${named}${outside ? ` and ${outside} other ${plural(outside, "node", "nodes")}` : ""}` : `a panel pinned to ${named}`;
    return `the user selected ${how}: that frame is the context for this message. Its other layers are not selected.${o.viewFrame && SAFE_ID.test(id) ? ` view_frame with frameIds ["${id}"] shows it.` : ""}${refs}`;
  }
  return `the user selected ${scope.others} ${plural(scope.others, "node", "nodes")}.${refs}`;
}

const NOTES: Record<AgentInspiration["source"], string> = {
  selection: "The items the user selected: the references for this message.",
  canvas: "Nothing is selected, so every item on this canvas is a reference for this message. get_canvas has positions; view_items shows the images.",
  board: "the user is on this board; its items are the references for this message. get_board pages through the rest; view_items shows the images.",
  items: "The items the user selected in the library: the references for this message.",
  none: "",
};

export function digestCutNote(source: AgentInspiration["source"], shown: number, total: number, hint?: DigestCutHint): string {
  if (total <= shown) return "";
  const more = total - shown;
  const wrap = (what: string, detail: string) => ` The digest shows ${shown} of ${total} (${more} more not listed here; ${what} does not end at ${shown}${detail}).`;
  const canvasCap = (what: string, n: number, tail: string, over: string) =>
    n <= CANVAS_READ_DEFAULT ? wrap(what, ` — call get_canvas to read the rest${tail}`)
      : n <= CANVAS_READ_MAX ? wrap(what, ` — call get_canvas with limit ${CANVAS_READ_MAX} (default is ${CANVAS_READ_DEFAULT}, max ${CANVAS_READ_MAX}) to read the rest${tail}`)
      : wrap(what, ` — call get_canvas with limit ${CANVAS_READ_MAX} ${over}${tail}`);
  if (source === "board") return wrap("the board", " — call get_board with cursor to read the rest");
  if (source === "canvas") {
    const n = hint?.canvasTotal ?? total, unlisted = Math.min(more, hint?.unlistedOmitted ?? 0);
    const past = `frame ${unlisted === 1 ? "layer" : "layers"} past what get_canvas lists (${FRAME_CHILDREN_READ_MAX} layers per frame, the latest ${CANVAS_FRAMES_READ_MAX} frames)`;
    if (unlisted === more) return wrap("the canvas", `, but the remaining ${more} ${more === 1 ? "is a" : "are"} ${past} and cannot be listed`);
    const tail = unlisted ? `; ${unlisted} of them ${unlisted === 1 ? "is a" : "are"} ${past} and cannot be listed` : "", beyond = n - CANVAS_READ_MAX;
    return canvasCap("the canvas", n, tail, `for up to the latest ${CANVAS_READ_MAX} item nodes; there is no pagination past ${CANVAS_READ_MAX}, so ${beyond} older ${plural(beyond, "node", "nodes")} cannot be listed`);
  }
  if (source === "selection" && hint?.origin && hint.origin !== "direct") {
    if (hint.origin === "group") {
      if (hint.canvasHasMore === false) return wrap("the selected group", `, and the remaining ${more} cannot be listed`);
      return canvasCap("the selected group", hint.canvasTotal ?? total, "", `for up to the latest ${CANVAS_READ_MAX} canvas item nodes; older items cannot be listed`);
    }
    if (hint.origin === "frame") {
      const readable = hint.frameReadableOmitted ?? 0, unreadable = Math.max(0, more - readable);
      if (readable > 0 && !unreadable) return wrap("the selection", " — call get_selection without offset to read the rest in selectedFrames");
      if (readable > 0) return wrap("the selection", ` — call get_selection without offset to read up to ${FRAME_CHILDREN_READ_MAX} layers per selected frame in selectedFrames; the remaining ${unreadable} cannot be listed`);
      return wrap("the selection", `, and the remaining ${more} cannot be listed`);
    }
    const direct = hint.directOmitted ?? 0;
    return direct > 0 ? wrap("the selection", ` — call get_selection with offset for the ${direct} directly selected ${plural(direct, "item", "items")}; any remaining group or frame items are not paged there`) : wrap("the selection", `, and the remaining ${more} cannot be listed`);
  }
  return wrap("the selection", " — call get_selection with offset to read the rest");
}

function inspirationOf(
  storeScope: StoreScope, source: AgentInspiration["source"], all: string[], extra: Partial<AgentInspiration> = {},
  refs?: ReadonlyMap<string, DigestReference>, resolveHint?: (shownIds: ReadonlySet<string>, focusIds: readonly string[]) => DigestCutHint | undefined,
): Pick<Inspiration, "chip" | "digest"> & { cutHint?: DigestCutHint } {
  const focus = realItems(storeScope, all), items = digestRows(storeScope, focus, refs);
  const detailed = new Set(items.map((x) => x.id)), more = items.length && focus.length > items.length ? digestMore(storeScope, focus.filter((id) => !detailed.has(id)), refs) : [];
  const named = items.length + more.length, cutHint = items.length && focus.length > named ? resolveHint?.(new Set([...detailed, ...more.map((x) => x.id)]), focus) : undefined;
  const chip: AgentInspiration = { source: items.length ? source : "none", count: named, total: items.length ? focus.length : 0, ...extra };
  const digest = items.length ? { source, total: focus.length, shown: items.length, note: `${NOTES[source]}${moreNote(items.length, more.length)}${digestCutNote(source, named, focus.length, cutHint)}`, items, ...(more.length ? { more } : {}) } : null;
  return { chip, digest, cutHint };
}

export async function buildInspiration(storeScope: StoreScope, req: ChatRequest, o: { agentOrigin: string; readCanvas: CanvasReader; frameEdits?: boolean; viewFrame?: boolean }): Promise<Inspiration> {
  const none: string[] = [], ctx = req.context, store = scopedStore(storeScope), allowed = realSourceSet(storeScope, ctx.itemIds);
  for (const p of ctx.picks ?? []) if (findSummary(p.itemId, store)) allowed.add(p.itemId);

  // A picture the user names by its id in the message is one they chose, as if selected.
  for (const id of unique(req.message.match(NAMED_ITEM) ?? []).slice(0, NAMED_MAX)) if (findSummary(id, store)) allowed.add(id);

  if (req.scope.type === "canvas") {
    const canvasId = req.scope.canvasId;
    let read: CanvasRead | null = null;
    try { read = asRead(await o.readCanvas(canvasId, ctx.selectedNodeIds)); } catch {}
    // A card whose picture an agent run chose (this conversation's or another's) is local only: not a generation source unless
    // the user had it selected when sending. A later read admits no selection: the run may have changed those nodes since.
    const onCanvas = new Set<string>();
    const admit = (list: readonly CanvasEntry[], set: Set<string>, local: Set<string>, selected: (e: CanvasEntry) => boolean = () => false) => {
      for (const e of list) {
        local.add(e.itemId);
        if (!e.createdBy?.startsWith("agent:") || selected(e)) set.add(e.itemId);
      }
    };
    const refresh = async (set: Set<string>, local: Set<string> = onCanvas) => admit(asRead(await o.readCanvas(canvasId)).entries, set, local);
    const entries = read?.entries ?? null, focus = read?.focus ?? null, selectedNodes = new Set(ctx.selectedNodeIds);
    if (!entries) {
      const { chip, digest } = inspirationOf(storeScope, "selection", unique(ctx.itemIds));
      if (digest) digest.note += " (The canvas could not be read; call get_canvas.)";
      return { chip, digest, allowed, onCanvas, refresh, grantFrameIds: none };
    }
    const inFocus = new Set([...selectedNodes, ...(focus?.layerIds ?? [])]);
    const isFocused = (e: CanvasEntry) => inFocus.has(e.nodeId) || (e.groupId !== undefined && selectedNodes.has(e.groupId));
    // Not focus.layerIds: selecting one layer brings its whole frame into focus, and its other layers were not selected.
    admit(entries, allowed, onCanvas, (e) => [e.nodeId, e.groupId, e.frameId].some((id) => id !== undefined && selectedNodes.has(id)));
    const focused = entries.filter(isFocused);
    const picked = unique(focused.map((e) => e.itemId)), noted = focused.some((e) => e.role || e.note);
    const withRule = <T extends { digest: { note: string } | null }>(x: T): T => { if (noted && x.digest) x.digest.note = `${x.digest.note} ${REFERENCE_DIGEST_LINE}`; return x; };
    const directIds = new Set<string>([...ctx.itemIds, ...(ctx.picks ?? []).map((p) => p.itemId), ...entries.filter((e) => selectedNodes.has(e.nodeId)).map((e) => e.itemId)]);
    const selectionCutHint = (shownIds: ReadonlySet<string>, focusIds: readonly string[]): DigestCutHint => {
      const omitted = focusIds.filter((id) => !shownIds.has(id)), directOmitted = omitted.filter((id) => directIds.has(id)).length, indirect = omitted.filter((id) => !directIds.has(id));
      if (!indirect.length) return { origin: "direct" };
      if (directOmitted > 0) return { origin: "mixed", directOmitted };
      const focusLayers = new Set(focus?.layerIds ?? []);
      const groupItemIds = new Set(focused.filter((e) => !selectedNodes.has(e.nodeId) && e.groupId !== undefined && selectedNodes.has(e.groupId)).map((e) => e.itemId));
      const frameItemIds = new Set(focused.filter((e) => !selectedNodes.has(e.nodeId) && focusLayers.has(e.nodeId)).map((e) => e.itemId));
      const fromGroup = indirect.filter((id) => groupItemIds.has(id)), fromFrame = indirect.filter((id) => !groupItemIds.has(id) && frameItemIds.has(id));
      if (fromGroup.length && !fromFrame.length) {
        const recent = new Set(entries.slice(-CANVAS_READ_MAX).map((e) => e.itemId));
        return { origin: "group", canvasTotal: Math.max(focusIds.length, entries.length), canvasHasMore: fromGroup.some((id) => recent.has(id)) };
      }
      if (fromFrame.length && !fromGroup.length) {
        const readableLayers = new Set(focus?.readableLayerIds ?? []), readableItems = new Set(focused.filter((e) => readableLayers.has(e.nodeId)).map((e) => e.itemId));
        return { origin: "frame", frameReadableOmitted: fromFrame.filter((id) => readableItems.has(id)).length };
      }
      return { origin: "mixed", directOmitted: 0 };
    };
    const r = picked.length ? inspirationOf(storeScope, "selection", picked, {}, digestReferences(focused), selectionCutHint)
      : focus?.scope.via ? inspirationOf(storeScope, "selection", [])
      : inspirationOf(storeScope, "canvas", unique(entries.map((e) => e.itemId)), {}, digestReferences(entries), (shownIds, focusIds) => {
          const listed = new Set(entries.filter((e) => !e.unlisted).map((e) => e.itemId)), unlistedOmitted = focusIds.filter((id) => !shownIds.has(id) && !listed.has(id)).length;
          return { canvasTotal: Math.max(focusIds.length, entries.length), ...(unlistedOmitted ? { unlistedOmitted } : {}) };
        });
    if (!focus) return withRule({ chip: r.chip, digest: r.digest, allowed, onCanvas, refresh, grantFrameIds: none });
    const frameEdits = o.frameEdits ?? process.env.STASH_AUTH_MODE !== "google";
    const frames = frameEdits ? focus.frames : focus.frames.map((f) => ({ ...f, makeId: null, layersEditable: false })), framesOmitted = focus.scope.frameCount - frames.length;
    const note = focusNote(focus.scope, { items: r.digest?.source === "selection" ? r.digest.items.length : 0, canvasItems: r.digest?.source === "canvas" ? r.digest.items.length : 0, editable: frames.filter((f) => f.layersEditable).length, viewFrame: o.viewFrame ?? false, listed: frames.length });
    const digest = { ...(r.digest ?? { source: "selection" as const, total: 0, shown: 0, items: [] }), note: `${note}${r.digest ? `${moreNote(r.digest.shown, r.digest.more?.length ?? 0)}${digestCutNote(r.digest.source, r.digest.shown + (r.digest.more?.length ?? 0), r.digest.total, r.cutHint)}` : ""}`, ...(frames.length ? { frames } : {}), ...(framesOmitted > 0 ? { framesOmitted } : {}) };
    return withRule({ chip: { ...r.chip, scope: focus.scope }, digest, allowed, onCanvas, refresh, grantFrameIds: frameEdits ? focus.grantFrameIds : none });
  }

  const board = ctx.boardId ? findBoard(ctx.boardId, store) : null, listed = board ? listItems({ board: board.id, limit: BOARD_ALLOWED_MAX }, store) : null;
  const boardIds = listed ? listed.items.map((s) => s.id) : [];
  for (const id of boardIds) allowed.add(id);
  const selected = unique(ctx.itemIds).filter((id) => findSummary(id, store));
  if (selected.length) { const r = inspirationOf(storeScope, "items", selected); return { chip: r.chip, digest: r.digest, allowed, refresh: null, grantFrameIds: none }; }
  if (board && listed) {
    const title = clip(board.title, 80), r = inspirationOf(storeScope, "board", boardIds, { boardId: board.id, boardTitle: title });
    const total = realItems(storeScope, boardIds).length + Math.max(0, listed.total - boardIds.length);
    r.chip.total = r.chip.count ? total : 0;
    if (r.digest) { r.digest.total = total; r.digest.note = `${NOTES.board}${moreNote(r.digest.shown, r.digest.more?.length ?? 0)}${digestCutNote("board", r.digest.shown + (r.digest.more?.length ?? 0), total)}`; r.digest.board = { id: board.id, title }; }
    return { chip: r.chip, digest: r.digest, allowed, refresh: null, grantFrameIds: none };
  }
  return { chip: { source: "none", count: 0, total: 0 }, digest: null, allowed, refresh: null, grantFrameIds: none };
}
