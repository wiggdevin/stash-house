/**
 * Agent-layer canvas ops (owner: Agent-A). Same rules as ops.ts: every write inside `doc.transact(fn, origin)`, origin
 * `agent:<name>` for agent writes and `server` for job results, so a person's UndoManager (origin `local-user`) never
 * reverts them. Nested transacts join the outer one, so these call ops.ts functions inside their own transaction:
 * each op below is exactly one transaction.
 */
import type * as Y from "yjs";
import { isNativeNodeType, type CanvasItemNode, type GenErrorCode, type GenJobStatus } from "@stash/schema";
import {
  docInternals,
  findFreeCentre,
  frameChildIds,
  listItemNodes,
  obstacles,
  lockedPartOf,
  partsOf,
  placeItem,
  placedSize,
  remove,
  root,
  createSection,
  setParent,
  PLACEMENT_GAP,
  type OpOrigin,
  type PlaceItemInput,
} from "./ops.ts";
import { BEHAVIOUR } from "./schema.ts";
import { frameScopeGrant } from "./scope.ts";

const { tx, patch, get } = docInternals;
type Json = Record<string, any>;

/** Where new agent nodes go when the agent gives no position: near the middle of what is already there. @internal */
export function anchor(doc: Y.Doc): { x: number; y: number } {
  const obs = obstacles(doc);
  if (!obs.length) return { x: 0, y: 0 };
  const x0 = Math.min(...obs.map((b) => b.left)),
    x1 = Math.max(...obs.map((b) => b.left + b.width));
  const y0 = Math.min(...obs.map((b) => b.top)),
    y1 = Math.max(...obs.map((b) => b.top + b.height));
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
}

/**
 * placeItem at (x, y) when both are given, else at the free spot nearest the canvas middle; plus `createdBy: origin`,
 * in one transaction. Returns the node id.
 */
export function agentPlaceItem(doc: Y.Doc, input: Omit<PlaceItemInput, "x" | "y"> & { x?: number; y?: number }, origin: OpOrigin): string {
  return tx(doc, origin, () => {
    let at: { x: number; y: number };
    if (input.x !== undefined && input.y !== undefined) at = { x: input.x, y: input.y };
    else {
      const near = { x: input.x ?? anchor(doc).x, y: input.y ?? anchor(doc).y };
      at = findFreeCentre(doc, { near, ...placedSize(input), gap: PLACEMENT_GAP });
    }
    const id = placeItem(doc, { ...input, x: at.x, y: at.y }, origin);
    patch(doc, "artboards", id, { createdBy: origin });
    return id;
  });
}

const SECTION_PAD = 80;

/**
 * createSection plus `createdBy`, optionally moving `nodeIds` (item nodes) into it. With nodeIds and no position the
 * section wraps them; otherwise it goes at (x, y) or the nearest free spot. Returns the section id.
 */
export function agentCreateSection(
  doc: Y.Doc,
  input: { name: string; nodeIds?: string[]; x?: number; y?: number },
  origin: OpOrigin,
): string {
  const ids = [...new Set(input.nodeIds ?? [])];
  for (const id of ids) {
    if (!root(doc, "artboards").has(id)) throw new Error(`node ${id} not found (only item nodes can go into a section)`);
  }
  return tx(doc, origin, () => {
    let box: { left: number; top: number; width: number; height: number };
    const members = obstacles(doc).filter((b) => ids.includes(b.id));
    if (members.length && (input.x === undefined || input.y === undefined)) {
      const x0 = Math.min(...members.map((b) => b.left)) - SECTION_PAD,
        x1 = Math.max(...members.map((b) => b.left + b.width)) + SECTION_PAD;
      const y0 = Math.min(...members.map((b) => b.top)) - SECTION_PAD,
        y1 = Math.max(...members.map((b) => b.top + b.height)) + SECTION_PAD;
      box = { left: (x0 + x1) / 2, top: (y0 + y1) / 2, width: x1 - x0, height: y1 - y0 };
    } else {
      const { width, height } = BEHAVIOUR.sectionSize;
      const at =
        input.x !== undefined && input.y !== undefined
          ? { x: input.x, y: input.y }
          : findFreeCentre(doc, { near: anchor(doc), width, height, gap: PLACEMENT_GAP });
      box = { left: at.x, top: at.y, width, height };
    }
    const id = createSection(doc, { ...box, name: input.name }, origin);
    patch(doc, "sections", id, { createdBy: origin });
    if (ids.length) setParent(doc, ids, id, origin);
    return id;
  });
}

/** True when `node.createdBy === origin`. Nodes without the key belong to nobody's agent. */
export function createdByOrigin(node: Pick<CanvasItemNode, "createdBy"> | { createdBy?: unknown }, origin: OpOrigin): boolean {
  return typeof node?.createdBy === "string" && node.createdBy === origin;
}

/**
 * Removes the ids this origin created; returns what it removed, the attached parts that went with them, and what it
 * refused (not found, not its own, locked by a person, or with a locked attached part).
 */
export function removeOwnNodes(
  doc: Y.Doc,
  ids: string[],
  origin: OpOrigin,
): { removed: string[]; refused: string[]; cascaded: string[] } {
  return tx(doc, origin, () => {
    const removed: string[] = [];
    const refused: string[] = [];
    for (const id of [...new Set(ids)]) {
      const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
      // A frame takes its layers with it, so every layer must be this agent's own and unlocked too (audit 2026-12-09).
      const kids = n?.type === "frame" ? frameChildIds(doc, id).map((c) => get<Json>(doc, "artboards", c)) : [];
      const kidsOk = kids.every((k) => k && createdByOrigin(k, origin) && k.locked !== true);
      // An item takes its attached parts with it: a locked part keeps the item (remove() skips it too; N2a).
      if (n && createdByOrigin(n, origin) && n.locked !== true && kidsOk && !lockedPartOf(doc, id)) removed.push(id);
      else refused.push(id);
    }
    const gone = new Set(removed);
    const cascaded = removed
      .flatMap((id) => [...partsOf(doc, id).map((p) => p.id), ...(get<Json>(doc, "artboards", id)?.type === "frame" ? frameChildIds(doc, id) : [])])
      .filter((id) => !gone.has(id));
    if (removed.length) remove(doc, removed, origin);
    return { removed, refused, cascaded: [...new Set(cascaded)] };
  });
}

/**
 * Why `origin` may not edit node `id` (move, resize, explode, wrap in a section), or null when it may: the node must
 * exist, not be locked, and be either the agent's own or one the user selected for this message (audit 2026-12-08).
 * `grantFrameIds` (W1-D) is for in-place edits only (move, resize, style): the frames the server granted when the
 * message was sent (`grantFrameIds` in scope.ts). It also lets the agent edit a direct layer of one of them while the
 * layer and the frame are unlocked and the frame is still grantable (`frameScopeGrant`). The raw selection keeps its
 * strict meaning. Deletes, re-parenting, links and every other caller leave it off, the stricter default.
 */
export function agentEditRefusal(doc: Y.Doc, id: string, origin: OpOrigin, selected: readonly string[], opts: { grantFrameIds?: readonly string[] } = {}): string | null {
  const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
  if (!n) return `node ${id} not found`;
  if (n.locked === true) return `node ${id} is locked`;
  if (createdByOrigin(n, origin) || selected.includes(id)) return null;
  const grants = opts.grantFrameIds;
  if (grants) {
    if (frameScopeGrant(doc, id, grants)) return null;
    const f = typeof n.parentId === "string" ? get<Json>(doc, "artboards", n.parentId) : undefined;
    if (f?.type === "frame" && f.locked === true && grants.includes(f.id) && isNativeNodeType(n.type)) return `node ${id} is in locked frame ${f.id}`;
  }
  return `node ${id} was not made by this agent and is not selected`;
}

export interface PlaceholderInput {
  /** The job's pre-allocated user item id (`u_<hex>`); the node keeps it, so the placeholder becomes the result in place. */
  itemId: string;
  jobId: string;
  name: string;
  width: number;
  height: number;
  /** Wanted centre; the node goes to the free spot nearest it (nearest the canvas middle when omitted). */
  x?: number;
  y?: number;
}

/** An image item node with genJobId/genStatus "initiated" and createdBy = origin. Returns the node id. */
export function placeGenerationPlaceholder(doc: Y.Doc, input: PlaceholderInput, origin: OpOrigin): string {
  if (!(input.width > 0 && input.height > 0)) throw new Error("placeholder width and height must be positive");
  return tx(doc, origin, () => {
    // The requested point is a wish, not a spot: a placeholder never covers an existing item node (QA 2026-12-08:
    // a remix placed "right of the source" landed on top of the next node). Sections are not obstacles here, so a
    // placeholder asked for inside a section stays in it.
    const near = { x: input.x ?? anchor(doc).x, y: input.y ?? anchor(doc).y };
    const sections = [...root(doc, "sections").keys()];
    const at = findFreeCentre(doc, { near, width: input.width, height: input.height, gap: PLACEMENT_GAP, exclude: sections });
    const id = agentPlaceItem(
      doc,
      {
        itemId: input.itemId,
        itemKind: "image",
        name: input.name,
        width: input.width,
        height: input.height,
        cache: { title: input.name, cover: null, width: input.width, height: input.height },
        x: at.x,
        y: at.y,
      },
      origin,
    );
    patch(doc, "artboards", id, { genJobId: input.jobId, genStatus: "initiated" });
    return id;
  });
}

function nodeForJob(doc: Y.Doc, jobId: string): CanvasItemNode | undefined {
  return listItemNodes(doc).find((n) => n.genJobId === jobId);
}

/** Set genStatus (and genError on failure) on the node with genJobId = jobId; no-op when the node was deleted. */
export function setGenerationStatus(doc: Y.Doc, jobId: string, status: GenJobStatus, error: GenErrorCode | null, origin: OpOrigin): void {
  tx(doc, origin, () => {
    const n = nodeForJob(doc, jobId);
    if (!n) return;
    patch(doc, "artboards", n.id, { genStatus: status, genError: status === "failure" ? (error ?? "internal") : undefined });
  });
}

/**
 * Success: write the result's cache (title, cover, width, height), resize to the result's aspect inside the
 * placeholder box (keeping the centre), and clear genJobId/genStatus/genError. No-op when the node was deleted.
 */
export function completeGeneration(doc: Y.Doc, jobId: string, cache: CanvasItemNode["cache"], origin: OpOrigin): void {
  if (!(cache.width > 0 && cache.height > 0)) throw new Error("result width and height must be positive");
  tx(doc, origin, () => {
    const n = nodeForJob(doc, jobId);
    if (!n) return;
    // A node the user locked keeps its name and size; only the result's cache and the job keys change.
    const locked = n.locked === true;
    const scale = Math.min(n.width / cache.width, n.height / cache.height);
    const width = locked ? n.width : Math.max(BEHAVIOUR.minNodeEdge, cache.width * scale);
    const height = locked ? n.height : Math.max(BEHAVIOUR.minNodeEdge, cache.height * scale);
    patch(doc, "artboards", n.id, {
      cache: { ...cache, ...(cache.colors ? { colors: [...cache.colors] } : {}) },
      name: locked ? n.name : cache.title,
      width,
      height,
      genJobId: undefined,
      genStatus: undefined,
      genError: undefined,
    });
  });
}
