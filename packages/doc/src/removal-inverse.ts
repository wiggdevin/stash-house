import * as Y from "yjs";
import { FRAME_CHILDREN_MAX, isNativeNodeType } from "@stash/schema";
import { assertOrigin, docInternals, getNodeSnapshots, type NodeSnapshot, type OpOrigin } from "./ops.ts";
import { arts, refitGroupsOf, secs } from "./group-bounds.ts";
import { entityProblem, updateProblem, type UpdateCheckOptions } from "./validate.ts";

const { tx, put, touch, writeParent } = docInternals;
type Json = Record<string, any>;
type MapName = "artboards" | "sections";

export const NODE_REMOVAL_INVERSE_KIND = "canvas-node-removal" as const;
export const NODE_REMOVAL_INVERSE_VERSION = 1 as const;
/** A group member that the removal of its group left at the top level. */
export interface RemovalUnparented { id: string; sectionId: string; locked: boolean }
/** A parent that outlived the removal, with its lock state at the time. */
export interface RemovalContainer { id: string; map: MapName; locked: boolean }
/**
 * Plain JSON that undoes one removal, also on a reloaded document: the exact pre-removal
 * data of every removed node (ids, order keys, parents, locks, parts, layers, card rows),
 * the group members the removal let go of and the parents that stayed.
 */
export interface NodeRemovalInverse {
  kind: typeof NODE_REMOVAL_INVERSE_KIND;
  version: typeof NODE_REMOVAL_INVERSE_VERSION;
  removed: string[];
  cascaded: string[];
  nodes: NodeSnapshot[];
  unparented: RemovalUnparented[];
  containers: RemovalContainer[];
}
export type NodeRestoreConflictCode =
  | "invalid" | "node-exists" | "parent-missing" | "parent-locked" | "frame-full"
  | "member-missing" | "member-moved" | "member-locked" | "rejected";
export interface NodeRestoreConflict { code: NodeRestoreConflictCode; id: string; detail: string }
export interface RestoreRemovedNodesOptions { gate?: UpdateCheckOptions }
export type RestoreRemovedNodesPreview =
  | { status: "ready"; restore: string[]; reparent: string[] }
  | { status: "already-restored" }
  | { status: "refused"; conflicts: NodeRestoreConflict[] };
export type RestoreRemovedNodesResult =
  | { status: "restored" | "already-restored"; restored: string[]; reparented: string[] }
  | { status: "refused"; conflicts: NodeRestoreConflict[] };

const live = (doc: Y.Doc, map: MapName, id: string): Y.Map<unknown> | undefined => {
  const m = doc.getMap(map).get(id);
  return m instanceof Y.Map ? m : undefined;
};
const liveAny = (doc: Y.Doc, id: string) => live(doc, "artboards", id) ?? live(doc, "sections", id);

/** Reads what removing these nodes takes away. Call it inside the removal's transaction, before anything is deleted. */
export function captureNodeRemoval(doc: Y.Doc, removed: readonly string[], cascaded: readonly string[]): NodeRemovalInverse {
  const nodes = getNodeSnapshots(doc, [...removed, ...cascaded]), gone = new Set(nodes.map((s) => s.id));
  const took = [...new Set(removed)].filter((id) => gone.has(id)), alsoTook = [...new Set(cascaded)].filter((id) => gone.has(id) && !took.includes(id));
  const unparented: RemovalUnparented[] = [];
  for (const s of nodes) {
    if (s.map !== "sections") continue;
    for (const [id, m] of arts(doc)) {
      if (m instanceof Y.Map && m.get("parentId") === s.id && !gone.has(id)) unparented.push({ id, sectionId: s.id, locked: m.get("locked") === true });
    }
  }
  const containers = new Map<string, RemovalContainer>();
  for (const s of nodes) {
    const pid = s.data.parentId;
    if (typeof pid !== "string" || gone.has(pid) || containers.has(pid)) continue;
    const sec = live(doc, "sections", pid), art = sec ? undefined : live(doc, "artboards", pid);
    if (sec || art) containers.set(pid, { id: pid, map: sec ? "sections" : "artboards", locked: (sec ?? art)!.get("locked") === true });
  }
  return {
    kind: NODE_REMOVAL_INVERSE_KIND, version: NODE_REMOVAL_INVERSE_VERSION,
    removed: took, cascaded: alsoTook, nodes, unparented, containers: [...containers.values()],
  };
}

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const goodId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;
function jsonProblem(v: unknown, path: string): string | null {
  if (v === null || typeof v === "string" || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? null : `${path} is not a finite number`;
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const p = jsonProblem(v[i], `${path}[${i}]`); if (p) return p; } return null; }
  if (isObj(v)) {
    if (Object.hasOwn(v, "__proto__")) return `${path} has a __proto__ key`;
    for (const [k, x] of Object.entries(v)) { const p = jsonProblem(x, `${path}.${k}`); if (p) return p; }
    return null;
  }
  return `${path} is not JSON`;
}
/** Why a stored value is not a usable removal inverse, or null when it is. */
export function nodeRemovalInverseProblem(value: unknown): string | null {
  if (!isObj(value)) return "the inverse is not an object";
  if (value.kind !== NODE_REMOVAL_INVERSE_KIND) return `the inverse kind is not ${NODE_REMOVAL_INVERSE_KIND}`;
  if (value.version !== NODE_REMOVAL_INVERSE_VERSION) return `the inverse version ${JSON.stringify(value.version)} is not supported`;
  for (const k of ["removed", "cascaded", "nodes", "unparented", "containers"] as const) if (!Array.isArray(value[k])) return `${k} is not a list`;
  const removed = value.removed as unknown[], cascaded = value.cascaded as unknown[];
  if (!removed.every(goodId) || !cascaded.every(goodId)) return "removed and cascaded must hold node ids";
  const listed = new Set<string>([...removed, ...cascaded] as string[]);
  if (listed.size !== removed.length + cascaded.length) return "removed and cascaded repeat an id";
  const nodes = new Map<string, MapName>();
  for (const s of value.nodes as unknown[]) {
    if (!isObj(s) || !goodId(s.id) || (s.map !== "artboards" && s.map !== "sections") || !isObj(s.data)) return "a node entry is not {id, map, data}";
    if (s.data.id !== s.id) return `node ${s.id}: data.id does not match`;
    if (nodes.has(s.id)) return `node ${s.id} is listed twice`;
    const p = jsonProblem(s.data, `node ${s.id}`);
    if (p) return p;
    nodes.set(s.id, s.map);
  }
  if (nodes.size !== listed.size || [...listed].some((id) => !nodes.has(id))) return "nodes must hold exactly the removed and cascaded ids";
  const members = new Set<string>();
  for (const u of value.unparented as unknown[]) {
    if (!isObj(u) || !goodId(u.id) || !goodId(u.sectionId) || typeof u.locked !== "boolean") return "an unparented entry is not {id, sectionId, locked}";
    if (nodes.get(u.sectionId) !== "sections") return `member ${u.id}: its group ${u.sectionId} is not a removed group`;
    if (nodes.has(u.id) || members.has(u.id)) return `member ${u.id} is listed twice`;
    members.add(u.id);
  }
  const parents = new Set<string>();
  for (const c of value.containers as unknown[]) {
    if (!isObj(c) || !goodId(c.id) || (c.map !== "artboards" && c.map !== "sections") || typeof c.locked !== "boolean") return "a container entry is not {id, map, locked}";
    if (nodes.has(c.id) || parents.has(c.id)) return `container ${c.id} is listed twice`;
    parents.add(c.id);
  }
  return null;
}
export function parseNodeRemovalInverse(value: unknown): NodeRemovalInverse {
  const problem = nodeRemovalInverseProblem(value);
  if (problem) throw new Error(`parseNodeRemovalInverse: ${problem}`);
  return JSON.parse(JSON.stringify(value)) as NodeRemovalInverse;
}

const AUTOFIT_KEYS = new Set(["left", "top", "width", "height", "scaleX", "scaleY"]);
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
/** Restored data equals the snapshot; an auto-fit group's box follows its members, so it is left out. */
function sameAsSnapshot(m: Y.Map<unknown>, s: NodeSnapshot): boolean {
  const now = m.toJSON() as Json, was = s.data as Json;
  const fit = s.map === "sections" && was.autoFitEnabled === true;
  const strip = (o: Json) => (fit ? Object.fromEntries(Object.entries(o).filter(([k]) => !AUTOFIT_KEYS.has(k))) : o);
  return canon(strip(now)) === canon(strip(was));
}
const sectionsFirst = (s: NodeSnapshot): number => (s.map === "sections" ? 0 : !isNativeNodeType(s.data.type) && s.data.part == null ? 1 : 2);
type Plan = { conflicts: NodeRestoreConflict[]; already: boolean; nodes: NodeSnapshot[]; reparent: RemovalUnparented[] };
function planRestore(doc: Y.Doc, inv: NodeRemovalInverse): Plan {
  const refuse = (conflicts: NodeRestoreConflict[]): Plan => ({ conflicts, already: false, nodes: [], reparent: [] });
  const bad = nodeRemovalInverseProblem(inv);
  if (bad) return refuse([{ code: "invalid", id: "", detail: bad }]);
  const conflicts: NodeRestoreConflict[] = [];
  for (const s of inv.nodes) {
    const p = entityProblem(s.map, s.id, s.data);
    if (p) conflicts.push({ code: "invalid", id: s.id, detail: p });
  }
  if (conflicts.length) return refuse(conflicts);
  if (!inv.nodes.length) return { conflicts: [], already: true, nodes: [], reparent: [] };
  const present = inv.nodes.filter((s) => liveAny(doc, s.id));
  if (present.length && present.length === inv.nodes.length) {
    for (const s of present) {
      const m = live(doc, s.map, s.id);
      if (!m || !sameAsSnapshot(m, s)) conflicts.push({ code: "node-exists", id: s.id, detail: `node ${s.id} is on the canvas and was changed after it came back` });
    }
    for (const u of inv.unparented) {
      const m = live(doc, "artboards", u.id);
      if (!m) conflicts.push({ code: "member-missing", id: u.id, detail: `member ${u.id} of group ${u.sectionId} was deleted` });
      else if (m.get("parentId") !== u.sectionId) conflicts.push({ code: "member-moved", id: u.id, detail: `member ${u.id} is no longer in group ${u.sectionId}` });
    }
    return conflicts.length ? refuse(conflicts) : { conflicts: [], already: true, nodes: [], reparent: [] };
  }
  for (const s of present) conflicts.push({ code: "node-exists", id: s.id, detail: `node ${s.id} is on the canvas again` });
  const restoring = new Set(inv.nodes.map((s) => s.id)), containers = new Map(inv.containers.map((c) => [c.id, c]));
  const layersFor = new Map<string, number>();
  for (const s of inv.nodes) {
    const pid = s.data.parentId;
    if (typeof pid !== "string" || restoring.has(pid)) continue;
    const c = containers.get(pid);
    if (!c) continue;
    const m = live(doc, c.map, pid);
    if (!m) { conflicts.push({ code: "parent-missing", id: s.id, detail: `${s.id} sat in ${pid}, which is gone` }); continue; }
    if (m.get("locked") === true && !c.locked) conflicts.push({ code: "parent-locked", id: s.id, detail: `${s.id} sat in ${pid}, which was locked after the removal` });
    if (isNativeNodeType(s.data.type)) layersFor.set(pid, (layersFor.get(pid) ?? 0) + 1);
  }
  if (layersFor.size) {
    const held = new Map<string, number>();
    for (const [, m] of arts(doc)) if (m instanceof Y.Map && isNativeNodeType(m.get("type"))) { const p = m.get("parentId") as string; held.set(p, (held.get(p) ?? 0) + 1); }
    for (const [fid, n] of layersFor) if ((held.get(fid) ?? 0) + n > FRAME_CHILDREN_MAX) conflicts.push({ code: "frame-full", id: fid, detail: `frame ${fid} would hold more than ${FRAME_CHILDREN_MAX} layers` });
  }
  const reparent: RemovalUnparented[] = [];
  for (const u of inv.unparented) {
    const m = live(doc, "artboards", u.id);
    if (!m) { conflicts.push({ code: "member-missing", id: u.id, detail: `member ${u.id} of group ${u.sectionId} was deleted` }); continue; }
    const pid = m.get("parentId") ?? null;
    if (pid !== null && pid !== u.sectionId) { conflicts.push({ code: "member-moved", id: u.id, detail: `member ${u.id} moved to ${String(pid)} after the removal` }); continue; }
    if (m.get("locked") === true && !u.locked) { conflicts.push({ code: "member-locked", id: u.id, detail: `member ${u.id} was locked after the removal` }); continue; }
    if (pid === null) reparent.push(u);
  }
  if (conflicts.length) return refuse(conflicts);
  return { conflicts: [], already: false, nodes: [...inv.nodes].sort((a, b) => sectionsFirst(a) - sectionsFirst(b)), reparent };
}
function write(doc: Y.Doc, plan: Plan): void {
  for (const s of plan.nodes) put(doc, s.map, JSON.parse(JSON.stringify(s.data)) as Json & { id: string });
  for (const u of plan.reparent) writeParent(doc, u.id, u.sectionId);
  refitGroupsOf(doc, [...plan.nodes.filter((s) => s.map === "artboards").map((s) => s.id), ...plan.reparent.map((u) => u.id)]);
  touch(doc);
}
function gated(doc: Y.Doc, inv: NodeRemovalInverse, opts: RestoreRemovedNodesOptions): Plan {
  const plan = planRestore(doc, inv);
  if (plan.conflicts.length || plan.already) return plan;
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    scratch.transact(() => write(scratch, plan));
    const problem = updateProblem(doc, Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(doc)), opts.gate ?? {});
    if (problem) return { ...plan, conflicts: [{ code: "rejected", id: /^(?:artboards|sections)\/([^:]+):/.exec(problem)?.[1] ?? "", detail: problem }] };
    return plan;
  } finally { scratch.destroy(); }
}
/** Read only: what restoring would do, or why it is refused. */
export function previewRestoreRemovedNodes(doc: Y.Doc, inverse: NodeRemovalInverse, opts: RestoreRemovedNodesOptions = {}): RestoreRemovedNodesPreview {
  const plan = gated(doc, inverse, opts);
  if (plan.conflicts.length) return { status: "refused", conflicts: plan.conflicts };
  if (plan.already) return { status: "already-restored" };
  return { status: "ready", restore: plan.nodes.map((s) => s.id), reparent: plan.reparent.map((u) => u.id) };
}
/** Puts back what one removal took, in one transaction. A refusal writes nothing; a repeat writes nothing. */
export function restoreRemovedNodes(doc: Y.Doc, inverse: NodeRemovalInverse, origin: OpOrigin, opts: RestoreRemovedNodesOptions = {}): RestoreRemovedNodesResult {
  assertOrigin(origin);
  const plan = gated(doc, inverse, opts);
  if (plan.conflicts.length) return { status: "refused", conflicts: plan.conflicts };
  if (plan.already) return { status: "already-restored", restored: [], reparented: [] };
  tx(doc, origin, () => write(doc, plan));
  return { status: "restored", restored: plan.nodes.map((s) => s.id), reparented: plan.reparent.map((u) => u.id) };
}
