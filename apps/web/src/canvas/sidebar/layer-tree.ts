/**
 * The sidebar's Layers tree (W2-4a; pure, read only; the edit fields are W2-4b). Built once per doc snapshot from what CanvasHost already reads
 * (useMakerNodes, useItemNodes, the sections map): no row subscribes to the doc. Order: frames with their layers,
 * then loose cards (a card attached to a card sits under it), then sections with what they hold. Each level is
 * front-most first, like the Inspector's layer list.
 */
import { STILL_SLOT } from "@stash/doc";
import { cardLabel, type CanvasCardNode, type CanvasItemNode, type FrameNode, type MakeType, type NativeNode } from "@stash/schema";
import { MAKE_LABEL } from "@/maker-canvas/insert";
import { layerLabel } from "@/maker-canvas/layer-label";

export type LayerKind = "frame" | NativeNode["type"] | "card" | "canvas-card" | "section";
/** Rows that reorder among each other (W2-4b): frame layers of one frame, frames of one container, cards of one container. */
export type LayerBand = "frame" | "layer" | "card" | "canvas-card" | "section";
/** Why a row's name cannot change here (besides a lock): an engine slot read by name, a storyboard shot, or an app-flow screen. */
export type RenameBlock = "slot" | "shot" | "app";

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
  band: LayerBand;
  /** The name was set by a person (or an agent), not derived (text words, item title); clearing it writes `resetName`. */
  custom: boolean;
  /** What a cleared custom name goes back to (W2-4b), or null when clearing writes nothing. */
  resetName: string | null;
  renameBlock: RenameBlock | null;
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
  /** Note and checklist cards (W3 cards slice 1), back to front. */
  canvasCards?: readonly CanvasCardNode[];
}

/** A note or checklist card's row name: a name a person gave it, else what it is and its title ("Note · Plan"). */
const DEFAULT_CARD_NAME: Record<string, string> = { note: "Note", checklist: "Checklist" };
function canvasCardName(c: CanvasCardNode): { name: string; custom: boolean; reset: string } {
  const derived = cardLabel(c);
  const own = c.name.trim();
  const custom = !!own && own !== DEFAULT_CARD_NAME[c.cardKind] && own !== derived;
  return { name: custom ? own : derived, custom, reset: DEFAULT_CARD_NAME[c.cardKind] ?? "Card" };
}

const TEXT_MAX = 40;

/**
 * The prefixes the makers own (W2-4b fix B1). A frame's children whose name starts with one are the engine's: `slotNodes`
 * / `applySlotPlan` (@stash/doc slot-plan.ts) replace them on the next plan update, and the brand and campaign readers
 * find them by name. The callers pass these literals: `"ad."` (maker/brand/use-ad.ts, campaign/update.ts, the agent's
 * compose_ad), `"brand."` (maker/brand/use-brand-kit.ts, brand/read.ts, the agent's brand kit) and `STILL_SLOT`
 * (frame-still.ts, imported).
 */
export const MAKER_PREFIXES: readonly string[] = ["ad.", "brand.", STILL_SLOT];
/** The engines' own ownership test (`slotNodes`: `name.startsWith(prefix)`), for any prefix above. */
export const isSlotName = (name: string) => MAKER_PREFIXES.some((p) => name.startsWith(p));
/** An app-flow screen: its flow finds its states by frame name (maker/app/flow.ts `splitStateName`, intents `app.addState`). */
export const isAppScreen = (f: { makeType?: unknown; makeId?: unknown }) => f.makeType === "app-screen" && !!f.makeId;

/** A text layer's name follows its words (`setText`'s auto-name rule in @stash/doc): not a custom name. */
/**
 * A text name that follows its words (setText's rule: the first 40 characters, or "text"), or a default a person did
 * not type: "Text" in any case, or the font family a font drop names it after (maker-canvas/drop.ts).
 */
export const textAutoName = (n: { name: string; text: string; fontFamily?: unknown }) =>
  n.name === String(n.text).slice(0, TEXT_MAX) || n.name.trim().toLowerCase() === "text" || (typeof n.fontFamily === "string" && n.name === n.fontFamily);

const layerTitle = (n: NativeNode): string | null => {
  const title = (n as { cache?: { title?: unknown } }).cache?.title;
  return typeof title === "string" && title.trim() ? title.trim() : null;
};

/** Whether a frame layer's name was set by a person or an agent (W2-4b), not derived or an engine slot. */
export function nodeCustom(n: NativeNode): boolean {
  const name = n.name.trim();
  if (!name || isSlotName(n.name)) return false;
  if (n.type === "text") return !textAutoName(n);
  if (n.type === "layer") {
    const title = layerTitle(n);
    return !!title && name.toLowerCase() !== "layer" && name !== title;
  }
  return false;
}

/**
 * A text layer by its words, an image or video layer by its item title, any other layer by its plain name; a custom
 * name (W2-4b, nodeCustom) wins over the words and the title.
 */
export function nodeName(n: NativeNode): string {
  if (nodeCustom(n)) return n.name.trim();
  if (n.type === "text") return n.text.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX) || layerLabel(n.name);
  if (n.type === "layer") {
    const title = layerTitle(n);
    if (title) return title;
  }
  return layerLabel(n.name);
}

/** What clearing a custom layer name writes back: the text's first 40 characters (auto again) or the item title. */
function nodeReset(n: NativeNode): string | null {
  if (!nodeCustom(n)) return null;
  if (n.type === "text") return String(n.text).slice(0, TEXT_MAX) || null;
  return layerTitle(n);
}

/**
 * A card's own name when it is custom: not its title or its item id, and for an exploded part not the explode's derived
 * `<parent name> · <part label>` (ops.ts explode: the part card's title ends with the same ` · <part label>`).
 */
export function cardCustom(c: CanvasItemNode): string | null {
  const name = (c as { name?: string }).name?.trim() ?? "";
  const title = c.cache?.title?.trim() ?? "";
  if (!name || name === title || name === c.itemId) return null;
  const cut = c.part ? title.lastIndexOf(" · ") : -1;
  if (cut > 0 && name.endsWith(title.slice(cut))) return null;
  return name;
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

export function buildLayerRows({ frames, children, items, sections, canvasCards = [] }: LayerTreeInput): LayerRow[] {
  const sectionIds = new Set(sections.map((s) => s.id));
  const cardIds = new Set(items.map((c) => c.id));
  const shots = shotNumbers(frames);
  // Container id (null = top level) -> what it holds, front-most first (inputs are back to front: push, then reverse
  // each list once; review W4, unshift was quadratic on a large canvas).
  const framesIn = new Map<string | null, FrameNode[]>();
  const cardsIn = new Map<string | null, CanvasItemNode[]>();
  const sectionsIn = new Map<string | null, SectionLite[]>();
  const notesIn = new Map<string | null, CanvasCardNode[]>();
  const push = <T,>(m: Map<string | null, T[]>, k: string | null, v: T) => {
    const list = m.get(k);
    if (list) list.push(v);
    else m.set(k, [v]);
  };
  for (const f of frames) push(framesIn, f.parentId && sectionIds.has(f.parentId) ? f.parentId : null, f);
  for (const c of items) push(cardsIn, c.parentId && (sectionIds.has(c.parentId) || cardIds.has(c.parentId)) ? c.parentId : null, c);
  for (const c of canvasCards) push(notesIn, c.parentId && sectionIds.has(c.parentId) ? c.parentId : null, c);
  for (const s of [...sections].sort(byOrder)) push(sectionsIn, s.parentId && sectionIds.has(s.parentId) && s.parentId !== s.id ? s.parentId : null, s);
  for (const m of [framesIn, cardsIn, sectionsIn, notesIn] as Map<string | null, unknown[]>[]) for (const list of m.values()) list.reverse();

  const rows: LayerRow[] = [];
  const seen = new Set<string>();
  const cards = (container: string | null, depth: number) => {
    for (const c of cardsIn.get(container) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const own = cardCustom(c);
      const title = c.cache?.title?.trim() || null;
      rows.push({ id: c.id, parentId: container, depth, kind: "card", name: own ?? title ?? "Untitled", detail: null, hidden: c.visible === false, locked: !!c.locked, selectable: true, hasChildren: !!cardsIn.get(c.id)?.length, band: "card", custom: !!own, resetName: own ? title : null, renameBlock: isSlotName(own ?? "") ? "slot" : null });
      cards(c.id, depth + 1);
    }
  };
  const level = (container: string | null, depth: number) => {
    for (const f of framesIn.get(container) ?? []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      const kids = children.get(f.id) ?? [];
      const shot = shots.get(f.id);
      rows.push({ id: f.id, parentId: container, depth, kind: "frame", name: shot ? `Shot ${shot}` : f.name.trim() || makeLabel(f.makeType), detail: makeLabel(f.makeType), hidden: f.visible === false, locked: !!f.locked, selectable: true, hasChildren: kids.length > 0, band: "frame", custom: false, resetName: null, renameBlock: shot ? "shot" : isAppScreen(f) ? "app" : null });
      for (let i = kids.length - 1; i >= 0; i--) {
        const k = kids[i]!;
        if (seen.has(k.id)) continue;
        seen.add(k.id);
        rows.push({ id: k.id, parentId: f.id, depth: depth + 1, kind: k.type, name: nodeName(k), detail: null, hidden: k.visible === false, locked: !!k.locked, selectable: true, hasChildren: false, band: "layer", custom: nodeCustom(k), resetName: nodeReset(k), renameBlock: isSlotName(k.name) ? "slot" : null });
      }
    }
    cards(container, depth);
    for (const c of notesIn.get(container) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const { name, custom, reset } = canvasCardName(c);
      rows.push({ id: c.id, parentId: container, depth, kind: "canvas-card", name, detail: null, hidden: c.visible === false, locked: !!c.locked, selectable: true, hasChildren: false, band: "canvas-card", custom, resetName: custom ? reset : null, renameBlock: null });
    }
    for (const s of sectionsIn.get(container) ?? []) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      const at = rows.push({ id: s.id, parentId: container, depth, kind: "section", name: s.name.trim() || "Section", detail: null, hidden: s.visible === false, locked: !!s.locked, selectable: false, hasChildren: false, band: "section", custom: false, resetName: null, renameBlock: null });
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
  if (!sameList(prev.canvasCards ?? [], next.canvasCards ?? [], sameCanvasCard)) return false;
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
const sameCard = (a: CanvasItemNode, b: CanvasItemNode) =>
  a === b || (a.id === b.id && a.parentId === b.parentId && a.cache?.title === b.cache?.title && (a as { name?: string }).name === (b as { name?: string }).name && a.part === b.part && flags(a, b));
const sameCanvasCard = (a: CanvasCardNode, b: CanvasCardNode) =>
  a === b || (a.id === b.id && a.parentId === b.parentId && a.name === b.name && a.title === b.title && a.cardKind === b.cardKind && flags(a, b));
// The name, the words and font (text) and the title (layer): a custom name hides them, but whether it is custom and its
// reset value follow them (W2-4b).
const sameNode = (a: NativeNode, b: NativeNode) =>
  a === b ||
  (a.id === b.id &&
    a.type === b.type &&
    a.name === b.name &&
    (a.type !== "text" || (a.text === (b as typeof a).text && a.fontFamily === (b as typeof a).fontFamily)) &&
    layerTitle(a) === layerTitle(b) &&
    nodeName(a) === nodeName(b) &&
    flags(a, b));
