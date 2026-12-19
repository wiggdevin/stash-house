import { frameChildIds, LOCAL, rename, reorder, reorderInFrame, root, topLevel } from "@stash/doc";
import type * as Y from "yjs";
import { isAppScreen, isSlotName, type LayerRow } from "./layer-tree";

export const NAME_MAX = 120;
const SLOT_NOTICE = "is a maker slot; the maker finds it by this name";
const APP_NOTICE = "is an app screen; its flow finds its states by this name";
const lockedMsg = (name: string) => `${name} is locked; unlock it first`;

export function siblingsOf(rows: readonly LayerRow[], row: LayerRow): LayerRow[] {
  return rows.filter((r) => r.selectable && r.band === row.band && r.parentId === row.parentId);
}

export function blockReason(row: LayerRow): string | null {
  if (row.renameBlock === "slot") return `${row.name} ${SLOT_NOTICE}`;
  if (row.renameBlock === "shot") return `${row.name} is named by its storyboard`;
  if (row.renameBlock === "app") return `${row.name} ${APP_NOTICE}`;
  return null;
}

export const renameRefusal = (row: LayerRow): string | null => (row.locked ? lockedMsg(row.name) : blockReason(row));
export const arrangeRefusal = (row: LayerRow): string | null => (row.locked ? lockedMsg(row.name) : null);

export function renameValue(row: LayerRow, draft: string, start: string): string | null {
  if (draft === start) return null;
  const v = (draft.trim() || (row.custom ? row.resetName ?? "" : "")).trim().slice(0, NAME_MAX).trim();
  return !v || v === row.name ? null : v;
}

export interface EditStart {
  doc: Y.Doc;
  id: string;
  entity: unknown;
}

export function editStart(doc: Y.Doc, id: string): EditStart | null {
  const entity = root(doc, "artboards").get(id);
  return entity ? { doc, id, entity } : null;
}

export function commitRename(doc: Y.Doc, start: EditStart, label: string, name: string): void {
  if (doc !== start.doc) return;
  const live = root(doc, "artboards").get(start.id) as Y.Map<unknown> | undefined;
  if (!live) return;
  if (live !== start.entity) throw new Error(`${label} changed while you typed; nothing was renamed`);
  const n = live.toJSON() as { name?: unknown; locked?: unknown; type?: unknown; makeType?: unknown; makeId?: unknown };
  if (n.locked) throw new Error(lockedMsg(label));
  if (isSlotName(String(n.name ?? ""))) throw new Error(`${label} ${SLOT_NOTICE}`);
  if (n.type === "frame" && isAppScreen(n)) throw new Error(`${label} ${APP_NOTICE}`);
  if (isSlotName(name)) throw new Error(`"${name}" is a maker slot name; a maker would take that layer over`);
  rename(doc, start.id, name, LOCAL);
}

export function moveAmong(doc: Y.Doc, row: LayerRow, siblings: readonly string[], want: number): void {
  const set = new Set(siblings);
  const frameId = row.band === "layer" ? row.parentId : null;
  const me = root(doc, "artboards").get(row.id) as Y.Map<unknown> | undefined;
  if (!me) return;
  const type = me.get("type");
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
    if (b.indexOf(sibs[target]!) === (steps > 0 ? b.length - 1 : 0)) step(steps > 0 ? "front" : "back");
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
