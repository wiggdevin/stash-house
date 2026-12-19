import type * as Y from "yjs";
import { isNativeNodeType, type CanvasItemNode, type GenErrorCode, type GenJobStatus } from "@stash/schema";
import {
  createSection, docInternals, findFreeCentre, frameChildIds, groupName, listItemNodes,
  lockedPartOf, obstacles, partsOf, placeItem, placedSize, PLACEMENT_GAP, remove, root,
  type OpOrigin, type PlaceItemInput,
} from "./ops.ts";
import { BEHAVIOUR } from "./schema.ts";
import { frameScopeGrant } from "./scope.ts";
import { groupNodes, setGroup, setGroupProblem } from "./group-ops.ts";

const { tx, patch, get } = docInternals;
type Json = Record<string, any>;
export function anchor(doc: Y.Doc): { x: number; y: number } {
  const obs = obstacles(doc);
  if (!obs.length) return { x: 0, y: 0 };
  return {
    x: (Math.min(...obs.map((b) => b.left)) + Math.max(...obs.map((b) => b.left + b.width))) / 2,
    y: (Math.min(...obs.map((b) => b.top)) + Math.max(...obs.map((b) => b.top + b.height))) / 2,
  };
}
export function agentPlaceItem(doc: Y.Doc, input: Omit<PlaceItemInput, "x" | "y"> & { x?: number; y?: number }, origin: OpOrigin): string {
  return tx(doc, origin, () => {
    const at = input.x !== undefined && input.y !== undefined
      ? { x: input.x, y: input.y }
      : findFreeCentre(doc, { near: { x: input.x ?? anchor(doc).x, y: input.y ?? anchor(doc).y }, ...placedSize(input), gap: PLACEMENT_GAP });
    const id = placeItem(doc, { ...input, x: at.x, y: at.y }, origin);
    patch(doc, "artboards", id, { createdBy: origin });
    return id;
  });
}
export function agentCreateSection(doc: Y.Doc, input: { name: string; nodeIds?: string[]; x?: number; y?: number }, origin: OpOrigin): string {
  const ids = [...new Set(input.nodeIds ?? [])], name = groupName(input.name);
  if (ids.length) {
    const problem = setGroupProblem(doc, ids, null);
    if (problem) throw new Error(problem);
    if (input.x === undefined || input.y === undefined) return groupNodes(doc, ids, name, origin);
  }
  return tx(doc, origin, () => {
    const { width, height } = BEHAVIOUR.sectionSize;
    const at = input.x !== undefined && input.y !== undefined
      ? { x: input.x, y: input.y }
      : findFreeCentre(doc, { near: anchor(doc), width, height, gap: PLACEMENT_GAP });
    const id = createSection(doc, { left: at.x, top: at.y, width, height, name }, origin);
    patch(doc, "sections", id, { createdBy: origin });
    if (ids.length) setGroup(doc, ids, id, origin);
    return id;
  });
}
export const createdByOrigin = (node: Pick<CanvasItemNode, "createdBy"> | { createdBy?: unknown }, origin: OpOrigin): boolean =>
  typeof node?.createdBy === "string" && node.createdBy === origin;
export function removeOwnNodes(doc: Y.Doc, ids: string[], origin: OpOrigin): { removed: string[]; refused: string[]; cascaded: string[] } {
  return tx(doc, origin, () => {
    const removed: string[] = [], refused: string[] = [];
    for (const id of [...new Set(ids)]) {
      const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
      const kids = n?.type === "frame" ? frameChildIds(doc, id).map((c) => get<Json>(doc, "artboards", c)) : [];
      if (n && createdByOrigin(n, origin) && n.locked !== true && kids.every((k) => k && createdByOrigin(k, origin) && k.locked !== true) && !lockedPartOf(doc, id)) {
        removed.push(id);
      } else refused.push(id);
    }
    const gone = new Set(removed);
    const cascaded = removed
      .flatMap((id) => [...partsOf(doc, id).map((p) => p.id), ...(get<Json>(doc, "artboards", id)?.type === "frame" ? frameChildIds(doc, id) : [])])
      .filter((id) => !gone.has(id));
    if (removed.length) remove(doc, removed, origin);
    return { removed, refused, cascaded: [...new Set(cascaded)] };
  });
}
export function agentEditRefusal(doc: Y.Doc, id: string, origin: OpOrigin, selected: readonly string[], opts: { grantFrameIds?: readonly string[] } = {}): string | null {
  const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
  if (!n) return `node ${id} not found`;
  if (n.locked === true) return `node ${id} is locked`;
  if (createdByOrigin(n, origin) || selected.includes(id)) return null;
  if (opts.grantFrameIds) {
    if (frameScopeGrant(doc, id, opts.grantFrameIds)) return null;
    const f = typeof n.parentId === "string" ? get<Json>(doc, "artboards", n.parentId) : undefined;
    if (f?.type === "frame" && f.locked === true && opts.grantFrameIds.includes(f.id) && isNativeNodeType(n.type)) return `node ${id} is in locked frame ${f.id}`;
  }
  return `node ${id} was not made by this agent and is not selected`;
}
export interface PlaceholderInput { itemId: string; jobId: string; name: string; width: number; height: number; x?: number; y?: number }
export function placeGenerationPlaceholder(doc: Y.Doc, input: PlaceholderInput, origin: OpOrigin): string {
  if (!(input.width > 0 && input.height > 0)) throw new Error("placeholder width and height must be positive");
  return tx(doc, origin, () => {
    const near = { x: input.x ?? anchor(doc).x, y: input.y ?? anchor(doc).y };
    const at = findFreeCentre(doc, { near, width: input.width, height: input.height, gap: PLACEMENT_GAP, exclude: [...root(doc, "sections").keys()] });
    const id = agentPlaceItem(doc, {
      itemId: input.itemId, itemKind: "image", name: input.name, width: input.width, height: input.height,
      cache: { title: input.name, cover: null, width: input.width, height: input.height }, x: at.x, y: at.y,
    }, origin);
    patch(doc, "artboards", id, { genJobId: input.jobId, genStatus: "initiated" });
    return id;
  });
}
const nodeForJob = (doc: Y.Doc, jobId: string) => listItemNodes(doc).find((n) => n.genJobId === jobId);
export function setGenerationStatus(doc: Y.Doc, jobId: string, status: GenJobStatus, error: GenErrorCode | null, origin: OpOrigin): void {
  tx(doc, origin, () => {
    const n = nodeForJob(doc, jobId);
    if (n) patch(doc, "artboards", n.id, { genStatus: status, genError: status === "failure" ? (error ?? "internal") : undefined });
  });
}
export function completeGeneration(doc: Y.Doc, jobId: string, cache: CanvasItemNode["cache"], origin: OpOrigin): void {
  if (!(cache.width > 0 && cache.height > 0)) throw new Error("result width and height must be positive");
  tx(doc, origin, () => {
    const n = nodeForJob(doc, jobId);
    if (!n) return;
    const locked = n.locked === true, scale = Math.min(n.width / cache.width, n.height / cache.height);
    patch(doc, "artboards", n.id, {
      cache: { ...cache, ...(cache.colors ? { colors: [...cache.colors] } : {}) },
      name: locked ? n.name : cache.title,
      width: locked ? n.width : Math.max(BEHAVIOUR.minNodeEdge, cache.width * scale),
      height: locked ? n.height : Math.max(BEHAVIOUR.minNodeEdge, cache.height * scale),
      genJobId: undefined, genStatus: undefined, genError: undefined,
    });
  });
}
