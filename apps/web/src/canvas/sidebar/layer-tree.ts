/**
 * The sidebar's Layers tree (W2-4a; pure, read only). Built once per doc snapshot from what CanvasHost already reads
 * (useMakerNodes, useItemNodes, the sections map): no row subscribes to the doc. Order: frames with their layers,
 * then loose cards (a card attached to a card sits under it), then sections with what they hold. Each level is
 * front-most first, like the Inspector's layer list.
 */
import type { CanvasItemNode, FrameNode, MakeType, NativeNode } from "@stash/schema";
import { MAKE_LABEL } from "@/maker-canvas/insert";
import { layerLabel } from "@/maker-canvas/layer-label";

export type LayerKind = "frame" | NativeNode["type"] | "card" | "section";

export interface LayerRow {
  id: string;
  parentId: string | null;
  depth: number;
  kind: LayerKind;
  name: string;
  /** A frame's make type ("Ad", "Storyboard"); null for other rows. */
  detail: string | null;
  hidden: boolean;
  locked: boolean;
  /** Sections are not canvas nodes the host can select or focus: their row is a heading. */
  selectable: boolean;
  hasChildren: boolean;
}

export interface SectionLite {
  id: string;
  name: string;
  parentId: string | null;
  orderIndex: string;
  visible: boolean;
  locked: boolean;
}

export interface LayerTreeInput {
  /** Back to front. */
  frames: readonly FrameNode[];
  /** Each frame's layers, back to front. */
  children: ReadonlyMap<string, readonly NativeNode[]>;
  /** Item cards, back to front. */
  items: readonly CanvasItemNode[];
  sections: readonly SectionLite[];
}

const TEXT_MAX = 40;

/** A text layer by its words, an image or video layer by its item title, any other layer by its plain name. */
export function nodeName(n: NativeNode): string {
  if (n.type === "text") return n.text.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX) || layerLabel(n.name);
  if (n.type === "layer") {
    const title = (n as { cache?: { title?: unknown } }).cache?.title;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  return layerLabel(n.name);
}

/** Each storyboard frame's shot number (1-based): its place in its board by page, then id; an unsaved shot is 1. */
export function shotNumbers(frames: readonly FrameNode[]): Map<string, number> {
  const boards = new Map<string, FrameNode[]>();
  const out = new Map<string, number>();
  for (const f of frames) {
    if (f.makeType !== "storyboard") continue;
    if (!f.makeId) out.set(f.id, 1);
    else {
      const list = boards.get(f.makeId);
      if (list) list.push(f);
      else boards.set(f.makeId, [f]);
    }
  }
  for (const shots of boards.values()) {
    shots.sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    shots.forEach((f, i) => out.set(f.id, i + 1));
  }
  return out;
}

const makeLabel = (t: string) => MAKE_LABEL[t as MakeType] ?? t;
const byOrder = (a: SectionLite, b: SectionLite) => (a.orderIndex < b.orderIndex ? -1 : a.orderIndex > b.orderIndex ? 1 : 0);

export function buildLayerRows({ frames, children, items, sections }: LayerTreeInput): LayerRow[] {
  const sectionIds = new Set(sections.map((s) => s.id));
  const cardIds = new Set(items.map((c) => c.id));
  const shots = shotNumbers(frames);
  // Container id (null = top level) -> what it holds, front-most first (inputs are back to front: push, then reverse
  // each list once; review W4, unshift was quadratic on a large canvas).
  const framesIn = new Map<string | null, FrameNode[]>();
  const cardsIn = new Map<string | null, CanvasItemNode[]>();
  const sectionsIn = new Map<string | null, SectionLite[]>();
  const push = <T,>(m: Map<string | null, T[]>, k: string | null, v: T) => {
    const list = m.get(k);
    if (list) list.push(v);
    else m.set(k, [v]);
  };
  for (const f of frames) push(framesIn, f.parentId && sectionIds.has(f.parentId) ? f.parentId : null, f);
  for (const c of items) push(cardsIn, c.parentId && (sectionIds.has(c.parentId) || cardIds.has(c.parentId)) ? c.parentId : null, c);
  for (const s of [...sections].sort(byOrder)) push(sectionsIn, s.parentId && sectionIds.has(s.parentId) && s.parentId !== s.id ? s.parentId : null, s);
  for (const m of [framesIn, cardsIn, sectionsIn] as Map<string | null, unknown[]>[]) for (const list of m.values()) list.reverse();

  const rows: LayerRow[] = [];
  const seen = new Set<string>();
  const cards = (container: string | null, depth: number) => {
    for (const c of cardsIn.get(container) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      rows.push({ id: c.id, parentId: container, depth, kind: "card", name: c.cache?.title?.trim() || "Untitled", detail: null, hidden: c.visible === false, locked: !!c.locked, selectable: true, hasChildren: !!cardsIn.get(c.id)?.length });
      cards(c.id, depth + 1);
    }
  };
  const level = (container: string | null, depth: number) => {
    for (const f of framesIn.get(container) ?? []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      const kids = children.get(f.id) ?? [];
      const shot = shots.get(f.id);
      rows.push({ id: f.id, parentId: container, depth, kind: "frame", name: shot ? `Shot ${shot}` : f.name.trim() || makeLabel(f.makeType), detail: makeLabel(f.makeType), hidden: f.visible === false, locked: !!f.locked, selectable: true, hasChildren: kids.length > 0 });
      for (let i = kids.length - 1; i >= 0; i--) {
        const k = kids[i]!;
        if (seen.has(k.id)) continue;
        seen.add(k.id);
        rows.push({ id: k.id, parentId: f.id, depth: depth + 1, kind: k.type, name: nodeName(k), detail: null, hidden: k.visible === false, locked: !!k.locked, selectable: true, hasChildren: false });
      }
    }
    cards(container, depth);
    for (const s of sectionsIn.get(container) ?? []) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      const at = rows.push({ id: s.id, parentId: container, depth, kind: "section", name: s.name.trim() || "Section", detail: null, hidden: s.visible === false, locked: !!s.locked, selectable: false, hasChildren: false });
      level(s.id, depth + 1);
      rows[at - 1]!.hasChildren = rows.length > at;
    }
  };
  level(null, 0);
  return rows;
}

/**
 * The same tree input when only geometry changed (review W4): `next` reads as `prev` when every frame, layer and card
 * has the same row fields in the same order (position, size, rotation and the like are not read). The host hands new
 * arrays on every doc update, a card drag included; this keeps the rows, so nothing rebuilds or re-renders.
 */
export function sameLayerInput(prev: LayerTreeInput, next: LayerTreeInput): boolean {
  if (prev.sections !== next.sections) return false;
  if (!sameList(prev.frames, next.frames, sameFrame) || !sameList(prev.items, next.items, sameCard)) return false;
  if (prev.children.size !== next.children.size) return false;
  for (const [id, kids] of next.children) {
    const old = prev.children.get(id);
    if (!old || !sameList(old, kids, sameNode)) return false;
  }
  return true;
}

function sameList<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!same(a[i]!, b[i]!)) return false;
  return true;
}
const flags = (a: { visible?: boolean; locked?: boolean }, b: { visible?: boolean; locked?: boolean }) => a.visible === b.visible && a.locked === b.locked;
const sameFrame = (a: FrameNode, b: FrameNode) =>
  a === b || (a.id === b.id && a.parentId === b.parentId && a.name === b.name && a.makeType === b.makeType && a.makeId === b.makeId && a.page === b.page && flags(a, b));
const sameCard = (a: CanvasItemNode, b: CanvasItemNode) => a === b || (a.id === b.id && a.parentId === b.parentId && a.cache?.title === b.cache?.title && flags(a, b));
const sameNode = (a: NativeNode, b: NativeNode) => a === b || (a.id === b.id && a.type === b.type && nodeName(a) === nodeName(b) && flags(a, b));
