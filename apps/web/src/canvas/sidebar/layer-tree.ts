import { STILL_SLOT } from "@stash/doc";
import { cardLabel, type CanvasCardNode, type CanvasItemNode, type FrameNode, type MakeType, type NativeNode } from "@stash/schema";
import { MAKE_LABEL } from "@/maker-canvas/insert";
import { layerLabel } from "@/maker-canvas/layer-label";

export type LayerKind = "frame" | NativeNode["type"] | "card" | "canvas-card" | "section";
type LayerBand = "frame" | "layer" | "card" | "canvas-card" | "section";
type RenameBlock = "slot" | "shot" | "app";

export interface LayerRow {
  id: string; parentId: string | null; depth: number; kind: LayerKind; name: string; detail: string | null;
  hidden: boolean; locked: boolean; selectable: boolean; hasChildren: boolean;
  band: LayerBand; custom: boolean; resetName: string | null; renameBlock: RenameBlock | null;
}

export interface SectionLite {
  id: string; name: string; parentId: string | null; orderIndex: string; visible: boolean; locked: boolean;
}

export interface LayerTreeInput {
  frames: readonly FrameNode[]; children: ReadonlyMap<string, readonly NativeNode[]>;
  items: readonly CanvasItemNode[]; sections: readonly SectionLite[]; canvasCards?: readonly CanvasCardNode[];
}

const DEFAULT_CARD_NAME: Record<string, string> = { note: "Note", checklist: "Checklist" };
const TEXT_MAX = 40;
const MAKER_PREFIXES: readonly string[] = ["ad.", "brand.", STILL_SLOT];

export const isSlotName = (name: string) => MAKER_PREFIXES.some((p) => name.startsWith(p));
export const isAppScreen = (f: { makeType?: unknown; makeId?: unknown }) => f.makeType === "app-screen" && !!f.makeId;
const textAutoName = (n: { name: string; text: string; fontFamily?: unknown }) =>
  n.name === String(n.text).slice(0, TEXT_MAX) || n.name.trim().toLowerCase() === "text" || (typeof n.fontFamily === "string" && n.name === n.fontFamily);
const layerTitle = (n: NativeNode): string | null => {
  const title = (n as { cache?: { title?: unknown } }).cache?.title;
  return typeof title === "string" && title.trim() ? title.trim() : null;
};

function nodeCustom(n: NativeNode): boolean {
  const name = n.name.trim();
  if (!name || isSlotName(n.name)) return false;
  if (n.type === "text") return !textAutoName(n);
  if (n.type === "layer") {
    const title = layerTitle(n);
    return !!title && name.toLowerCase() !== "layer" && name !== title;
  }
  return false;
}

export function nodeName(n: NativeNode): string {
  if (nodeCustom(n)) return n.name.trim();
  if (n.type === "text") return n.text.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX) || layerLabel(n.name);
  return (n.type === "layer" && layerTitle(n)) || layerLabel(n.name);
}

const nodeReset = (n: NativeNode): string | null =>
  !nodeCustom(n) ? null : n.type === "text" ? String(n.text).slice(0, TEXT_MAX) || null : layerTitle(n);

export function cardCustom(c: CanvasItemNode): string | null {
  const name = (c as { name?: string }).name?.trim() ?? "";
  const title = c.cache?.title?.trim() ?? "";
  if (!name || name === title || name === c.itemId) return null;
  const cut = c.part ? title.lastIndexOf(" · ") : -1;
  return cut > 0 && name.endsWith(title.slice(cut)) ? null : name;
}

export function shotNumbers(frames: readonly FrameNode[]): Map<string, number> {
  const boards = new Map<string, FrameNode[]>();
  const out = new Map<string, number>();
  for (const f of frames) {
    if (f.makeType !== "storyboard") continue;
    if (!f.makeId) out.set(f.id, 1);
    else (boards.get(f.makeId) ?? (boards.set(f.makeId, []), boards.get(f.makeId)!)).push(f);
  }
  for (const shots of boards.values()) {
    shots.sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    shots.forEach((f, i) => out.set(f.id, i + 1));
  }
  return out;
}

const makeLabel = (t: string) => MAKE_LABEL[t as MakeType] ?? t;
const byOrder = (a: SectionLite, b: SectionLite) => (a.orderIndex < b.orderIndex ? -1 : a.orderIndex > b.orderIndex ? 1 : 0);
const rowOf = (r: Partial<LayerRow> & Pick<LayerRow, "id" | "parentId" | "depth" | "kind" | "name" | "band">): LayerRow => ({
  detail: null, hidden: false, locked: false, selectable: true, hasChildren: false, custom: false, resetName: null, renameBlock: null, ...r,
});

export function buildLayerRows({ frames, children, items, sections, canvasCards = [] }: LayerTreeInput): LayerRow[] {
  const sectionIds = new Set(sections.map((s) => s.id));
  const cardIds = new Set(items.map((c) => c.id));
  const shots = shotNumbers(frames);
  const group = <T,>(list: readonly T[], key: (x: T) => string | null) => {
    const m = new Map<string | null, T[]>();
    for (const v of list) { const k = key(v); (m.get(k) ?? (m.set(k, []), m.get(k)!)).push(v); }
    for (const arr of m.values()) arr.reverse();
    return m;
  };
  const framesIn = group(frames, (f) => (f.parentId && sectionIds.has(f.parentId) ? f.parentId : null));
  const cardsIn = group(items, (c) => (c.parentId && (sectionIds.has(c.parentId) || cardIds.has(c.parentId)) ? c.parentId : null));
  const notesIn = group(canvasCards, (c) => (c.parentId && sectionIds.has(c.parentId) ? c.parentId : null));
  const sectionsIn = group([...sections].sort(byOrder), (s) => (s.parentId && sectionIds.has(s.parentId) && s.parentId !== s.id ? s.parentId : null));

  const rows: LayerRow[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => (seen.has(id) ? false : (seen.add(id), true));
  const cards = (container: string | null, depth: number) => {
    for (const c of cardsIn.get(container) ?? []) {
      if (!visit(c.id)) continue;
      const own = cardCustom(c);
      const title = c.cache?.title?.trim() || null;
      rows.push(rowOf({ id: c.id, parentId: container, depth, kind: "card", band: "card", name: own ?? title ?? "Untitled", hidden: c.visible === false, locked: !!c.locked, hasChildren: !!cardsIn.get(c.id)?.length, custom: !!own, resetName: own ? title : null, renameBlock: isSlotName(own ?? "") ? "slot" : null }));
      cards(c.id, depth + 1);
    }
  };
  const level = (container: string | null, depth: number) => {
    for (const f of framesIn.get(container) ?? []) {
      if (!visit(f.id)) continue;
      const kids = children.get(f.id) ?? [];
      const shot = shots.get(f.id);
      rows.push(rowOf({ id: f.id, parentId: container, depth, kind: "frame", band: "frame", name: shot ? `Shot ${shot}` : f.name.trim() || makeLabel(f.makeType), detail: makeLabel(f.makeType), hidden: f.visible === false, locked: !!f.locked, hasChildren: kids.length > 0, renameBlock: shot ? "shot" : isAppScreen(f) ? "app" : null }));
      for (let i = kids.length - 1; i >= 0; i--) {
        const k = kids[i]!;
        if (visit(k.id)) rows.push(rowOf({ id: k.id, parentId: f.id, depth: depth + 1, kind: k.type, band: "layer", name: nodeName(k), hidden: k.visible === false, locked: !!k.locked, custom: nodeCustom(k), resetName: nodeReset(k), renameBlock: isSlotName(k.name) ? "slot" : null }));
      }
    }
    cards(container, depth);
    for (const c of notesIn.get(container) ?? []) {
      if (!visit(c.id)) continue;
      const derived = cardLabel(c);
      const own = c.name.trim();
      const custom = !!own && own !== DEFAULT_CARD_NAME[c.cardKind] && own !== derived;
      rows.push(rowOf({ id: c.id, parentId: container, depth, kind: "canvas-card", band: "canvas-card", name: custom ? own : derived, hidden: c.visible === false, locked: !!c.locked, custom, resetName: custom ? DEFAULT_CARD_NAME[c.cardKind] ?? "Card" : null }));
    }
    for (const s of sectionsIn.get(container) ?? []) {
      if (!visit(s.id)) continue;
      const at = rows.push(rowOf({ id: s.id, parentId: container, depth, kind: "section", band: "section", name: s.name.trim() || "Section", hidden: s.visible === false, locked: !!s.locked, selectable: false }));
      level(s.id, depth + 1);
      rows[at - 1]!.hasChildren = rows.length > at;
    }
  };
  level(null, 0);
  return rows;
}

export function sameLayerInput(prev: LayerTreeInput, next: LayerTreeInput): boolean {
  if (prev.sections !== next.sections || !sameList(prev.frames, next.frames, sameFrame) || !sameList(prev.items, next.items, sameCard) || !sameList(prev.canvasCards ?? [], next.canvasCards ?? [], sameCanvasCard) || prev.children.size !== next.children.size) return false;
  for (const [id, kids] of next.children) {
    const old = prev.children.get(id);
    if (!old || !sameList(old, kids, sameNode)) return false;
  }
  return true;
}

const sameList = <T,>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean) => a === b || (a.length === b.length && a.every((x, i) => same(x, b[i]!)));
const flags = (a: { visible?: boolean; locked?: boolean }, b: { visible?: boolean; locked?: boolean }) => a.visible === b.visible && a.locked === b.locked;
const sameFrame = (a: FrameNode, b: FrameNode) => a === b || (a.id === b.id && a.parentId === b.parentId && a.name === b.name && a.makeType === b.makeType && a.makeId === b.makeId && a.page === b.page && flags(a, b));
const sameCard = (a: CanvasItemNode, b: CanvasItemNode) => a === b || (a.id === b.id && a.parentId === b.parentId && a.cache?.title === b.cache?.title && (a as { name?: string }).name === (b as { name?: string }).name && a.part === b.part && flags(a, b));
const sameCanvasCard = (a: CanvasCardNode, b: CanvasCardNode) => a === b || (a.id === b.id && a.parentId === b.parentId && a.name === b.name && a.title === b.title && a.cardKind === b.cardKind && flags(a, b));
const sameNode = (a: NativeNode, b: NativeNode) =>
  a === b || (a.id === b.id && a.type === b.type && a.name === b.name && (a.type !== "text" || (a.text === (b as typeof a).text && a.fontFamily === (b as typeof a).fontFamily)) && layerTitle(a) === layerTitle(b) && nodeName(a) === nodeName(b) && flags(a, b));
