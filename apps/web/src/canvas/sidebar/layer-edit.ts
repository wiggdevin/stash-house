/**
 * Layers rename and reorder (W2-4b). Every write is an existing @stash/doc op (`rename`, `reorder`, `reorderInFrame`),
 * run by the caller inside the host's one-undo-step `step()`. Nothing here writes Yjs directly.
 */
import { frameChildIds, LOCAL, rename, reorder, reorderInFrame, root, topLevel } from "@stash/doc";
import type * as Y from "yjs";
import { isAppScreen, isSlotName, type LayerRow } from "./layer-tree";

/** The Inspector's frame-name limit (`rename` itself has none; a native node's schema allows 200). */
export const NAME_MAX = 120;

/** The rows a row reorders among, front-most first: same container, same band. */
export function siblingsOf(rows: readonly LayerRow[], row: LayerRow): LayerRow[] {
  return rows.filter((r) => r.selectable && r.band === row.band && r.parentId === row.parentId);
}

const SLOT_NOTICE = "is a maker slot; the maker finds it by this name";
const APP_NOTICE = "is an app screen; its flow finds its states by this name";

/** Why a row's name is not the person's to change (besides a lock), or null: also the row's title (W2-4b fix W5). */
export function blockReason(row: LayerRow): string | null {
  if (row.renameBlock === "slot") return `${row.name} ${SLOT_NOTICE}`;
  if (row.renameBlock === "shot") return `${row.name} is named by its storyboard`;
  if (row.renameBlock === "app") return `${row.name} ${APP_NOTICE}`;
  return null;
}

/** Why a row cannot be renamed here, as the host notice words it after "Rename: ", or null. */
export function renameRefusal(row: LayerRow): string | null {
  if (row.locked) return `${row.name} is locked; unlock it first`;
  return blockReason(row);
}

/** The canvas's own refusal for a locked node (CanvasHost `arrange`), after "Arrange: ". */
export const arrangeRefusal = (row: LayerRow) => (row.locked ? `${row.name} is locked; unlock it first` : null);

/**
 * The name a commit writes, or null for no write. An untouched field (the draft is still its starting value) writes
 * nothing, so a peer's rename during the edit stands (fix W6). Otherwise trimmed; empty writes the derived name back for
 * a custom name that has one, else nothing. The result, the derived name included, is cut to NAME_MAX (fix B3).
 */
export function renameValue(row: LayerRow, draft: string, start: string): string | null {
  if (draft === start) return null;
  const v = (draft.trim() || (row.custom ? row.resetName ?? "" : "")).trim().slice(0, NAME_MAX).trim();
  return !v || v === row.name ? null : v;
}

/** What an edit was opened on (fix B2): the doc and the node's own map, so a node replaced under the same id is told apart. */
export interface EditStart {
  doc: Y.Doc;
  id: string;
  entity: unknown;
}

export function editStart(doc: Y.Doc, id: string): EditStart | null {
  const entity = root(doc, "artboards").get(id);
  return entity ? { doc, id, entity } : null;
}

/**
 * Write a rename after checking the live node, in the same synchronous call as the write (fix B1, B2): gone or another
 * doc ends the edit with no write and no notice; a replaced, locked, maker-owned or app-screen node, or a new name in a
 * maker's namespace, throws the notice (the host's step shows it, after "Rename: ") and writes nothing.
 */
export function commitRename(doc: Y.Doc, start: EditStart, label: string, name: string): void {
  if (doc !== start.doc) return;
  const live = root(doc, "artboards").get(start.id) as Y.Map<unknown> | undefined;
  if (!live) return;
  if (live !== start.entity) throw new Error(`${label} changed while you typed; nothing was renamed`);
  const n = live.toJSON() as { name?: unknown; locked?: unknown; type?: unknown; makeType?: unknown; makeId?: unknown };
  if (n.locked) throw new Error(`${label} is locked; unlock it first`);
  if (isSlotName(String(n.name ?? ""))) throw new Error(`${label} ${SLOT_NOTICE}`);
  if (n.type === "frame" && isAppScreen(n)) throw new Error(`${label} ${APP_NOTICE}`);
  if (isSlotName(name)) throw new Error(`"${name}" is a maker slot name; a maker would take that layer over`);
  rename(doc, start.id, name, LOCAL);
}

/**
 * Move `row` to index `want` among `siblings` (front-most first) by one-step ops: `reorderInFrame` for a frame layer,
 * `reorder` for a frame or a card. A step moves the node one place in its stack band, which can hold nodes that are not
 * siblings here (a card in a section), so the step count is the band distance to the sibling at `want`, read once
 * (fix W8). Each step changes the node's rank even when the op repairs tied keys without changing the node's own key
 * (fix W4). If the siblings are not in order after those steps, it steps on, judged by the rank among live siblings,
 * bounded by the band size. One outer LOCAL transaction: one published update and one undo step.
 */
export function moveAmong(doc: Y.Doc, row: LayerRow, siblings: readonly string[], want: number): void {
  const set = new Set(siblings);
  const frameId = row.band === "layer" ? row.parentId : null;
  const me = root(doc, "artboards").get(row.id) as Y.Map<unknown> | undefined;
  if (!me) return;
  const type = me.get("type");
  /** The node's stack band, back to front (the op's own order). */
  const band = () => (frameId ? frameChildIds(doc, frameId) : topLevel(doc).filter((n) => n.kind !== "section" && (n as { type?: unknown }).type === type).map((n) => n.id));
  const rank = (b: readonly string[]) => b.filter((id) => set.has(id)).reverse().indexOf(row.id);
  const step = (where: "forward" | "backward" | "front" | "back") => (frameId ? reorderInFrame(doc, row.id, where, LOCAL) : reorder(doc, row.id, where, LOCAL));
  doc.transact(() => {
    const b = band();
    const sibs = b.filter((id) => set.has(id)).reverse();
    const at = sibs.indexOf(row.id);
    if (at < 0) return;
    const target = Math.max(0, Math.min(sibs.length - 1, want));
    if (at === target) return;
    const steps = b.indexOf(sibs[target]!) - b.indexOf(row.id);
    // A move to the band's end is the op's own front/back: one write, not one per place (fix W8).
    const end = steps > 0 ? b.length - 1 : 0;
    if (b.indexOf(sibs[target]!) === end) step(steps > 0 ? "front" : "back");
    else for (let i = 0; i < Math.abs(steps); i++) step(steps > 0 ? "forward" : "backward");
    let now = band();
    for (let i = 0, r = rank(now); r !== target && r >= 0 && i < now.length; i++) {
      const before = now.indexOf(row.id);
      step(r > target ? "forward" : "backward");
      now = band();
      if (now.indexOf(row.id) === before) break;
      r = rank(now);
    }
  }, LOCAL);
}
