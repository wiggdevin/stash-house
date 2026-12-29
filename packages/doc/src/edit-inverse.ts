import * as Y from "yjs";
import { assertOrigin, docInternals, root, type OpOrigin } from "./ops.ts";
import { containerLockProblem, groupAbove, parentIndex, refitAutoInPlace } from "./group-bounds.ts";
import { entityProblem } from "./validate.ts";

const { tx, touch } = docInternals;
type Json = Record<string, unknown>;
type MapName = "artboards" | "sections";
const MAPS: readonly MapName[] = ["artboards", "sections"];

export const NODE_EDIT_INVERSE_KIND = "canvas-node-edit" as const;
export const NODE_EDIT_INVERSE_VERSION = 1 as const;

/** One field an edit changed. A side that is left out means the node had no such key then. */
export interface EditedField { key: string; before?: unknown; after?: unknown }
export interface EditedNode { id: string; map: MapName; fields: EditedField[] }
/** A node the edit added, as it left it. */
export interface AddedNode { id: string; map: MapName; after: Json }
/** Plain JSON that undoes one edit of canvas nodes, also on a reloaded document. */
export interface NodeEditInverse {
  kind: typeof NODE_EDIT_INVERSE_KIND;
  version: typeof NODE_EDIT_INVERSE_VERSION;
  edited: EditedNode[];
  added: AddedNode[];
}
export type NodeCapture = ReadonlyMap<string, { id: string; map: MapName; json: Json }>;
export interface EditSkip { id: string; keys: string[]; why: "changed" | "missing" | "locked" | "invalid" | "dependents" }
export interface NodeEditRevert { reverted: string[]; removed: string[]; skipped: EditSkip[] }

/** These place a node, so they go back together or not at all: half a move would put it somewhere neither side chose. */
const PLACEMENT = new Set(["left", "top", "width", "height", "scaleX", "scaleY", "angle", "parentId", "presetId"]);
/** What an auto-fit refit writes on a group: recomputed from its members after a revert, never written back. */
const FIT = new Set(["left", "top", "width", "height", "scaleX", "scaleY"]);

const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Json, y = b as Json, keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => Object.hasOwn(y, k) && same(x[k], y[k]));
};

/** Every canvas node and group as plain data. Keys that hold a shared type or a subdocument are left out. */
export function captureNodes(doc: Y.Doc): NodeCapture {
  const out = new Map<string, { id: string; map: MapName; json: Json }>();
  for (const map of MAPS) for (const [id, value] of root(doc, map).entries()) {
    if (!(value instanceof Y.Map)) continue;
    const json: Json = {};
    for (const [k, v] of value.entries()) if (!(v instanceof Y.AbstractType) && !(v instanceof Y.Doc)) json[k] = v;
    out.set(`${map}/${id}`, { id, map, json: structuredClone(json) });
  }
  return out;
}

/** What changed between two captures, or null when nothing did (or a node went away, which this inverse cannot hold). */
export function nodeEditInverse(before: NodeCapture, after: NodeCapture): NodeEditInverse | null {
  for (const key of before.keys()) if (!after.has(key)) return null;
  const edited: EditedNode[] = [], added: AddedNode[] = [];
  for (const [key, { id, map, json }] of after) {
    const was = before.get(key)?.json;
    if (!was) { added.push({ id, map, after: json }); continue; }
    const fields: EditedField[] = [];
    for (const k of new Set([...Object.keys(was), ...Object.keys(json)])) {
      const had = Object.hasOwn(was, k), has = Object.hasOwn(json, k);
      if (had && has && same(was[k], json[k])) continue;
      fields.push({ key: k, ...(had ? { before: was[k] } : {}), ...(has ? { after: json[k] } : {}) });
    }
    if (fields.length) edited.push({ id, map, fields });
  }
  return edited.length || added.length ? { kind: NODE_EDIT_INVERSE_KIND, version: NODE_EDIT_INVERSE_VERSION, edited, added } : null;
}

export const nodeEditIds = (inverse: NodeEditInverse): string[] => [...inverse.edited, ...inverse.added].map((n) => n.id);

const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isNode = (v: unknown): v is Json & { id: string; map: MapName } =>
  isObject(v) && typeof v.id === "string" && v.id.length > 0 && (v.map === "artboards" || v.map === "sections");

/** Why `value` is not an edit inverse this version can apply, or null. */
export function nodeEditInverseProblem(value: unknown): string | null {
  if (!isObject(value) || value.kind !== NODE_EDIT_INVERSE_KIND || value.version !== NODE_EDIT_INVERSE_VERSION) return "not a canvas node edit of this version";
  if (!Array.isArray(value.edited) || !Array.isArray(value.added) || !(value.edited.length + value.added.length)) return "holds no edit";
  for (const n of value.edited)
    if (!isNode(n) || !Array.isArray(n.fields) || !n.fields.length || !n.fields.every((f) => isObject(f) && typeof f.key === "string" && f.key !== "id" && f.key !== "type" && ("before" in f || "after" in f)))
      return "has an edited node it cannot read";
  for (const n of value.added) if (!isNode(n) || !isObject(n.after) || n.after.id !== n.id) return "has an added node it cannot read";
  const keys = [...value.edited, ...value.added].map((n) => `${(n as { map: string }).map}/${(n as { id: string }).id}`);
  return new Set(keys).size === keys.length ? null : "names a node twice";
}

/**
 * Puts back what an edit changed, only where the canvas still holds what the edit left: a value someone wrote since
 * stays, and is named in `skipped`. A value that already is what it was before counts as done, so a repeat (or an edit
 * the canvas never received) changes nothing. An added node is removed only while it is as the edit left it and holds
 * nothing but other nodes this revert removes.
 */
export function revertNodeEdit(doc: Y.Doc, inverse: NodeEditInverse, origin: OpOrigin): NodeEditRevert {
  assertOrigin(origin);
  return tx(doc, origin, () => {
    const out: NodeEditRevert = { reverted: [], removed: [], skipped: [] }, groups = new Set<string>();
    const node = (map: MapName, id: string) => { const m = root(doc, map).get(id); return m instanceof Y.Map ? (m as Y.Map<unknown>) : null; };
    const noteGroup = (map: MapName, id: string) => { const g = map === "sections" ? id : groupAbove(doc, id); if (g) groups.add(g); };
    const index = parentIndex(doc);
    for (const { id, map, fields } of inverse.edited) {
      const m = node(map, id);
      if (!m) { out.skipped.push({ id, keys: fields.map((f) => f.key), why: "missing" }); continue; }
      const current = m.toJSON() as Json;
      const fitted = map === "sections" && current.autoFitEnabled === true && (index.get(id)?.length ?? 0) > 0;
      const stands = (f: EditedField, side: "before" | "after") => (side in f ? m.has(f.key) && same(current[f.key], f[side]) : !m.has(f.key));
      const wanted = fields.filter((f) => !(fitted && FIT.has(f.key)) && !stands(f, "before"));
      const moved = wanted.filter((f) => !stands(f, "after"));
      const placementHeld = moved.some((f) => PLACEMENT.has(f.key));
      const apply = wanted.filter((f) => !moved.includes(f) && !(placementHeld && PLACEMENT.has(f.key)));
      const held = wanted.filter((f) => !apply.includes(f)).map((f) => f.key);
      if (held.length) out.skipped.push({ id, keys: held, why: "changed" });
      if (!apply.length) continue;
      const refuse = (why: EditSkip["why"]) => out.skipped.push({ id, keys: apply.map((f) => f.key), why });
      if (current.locked === true || containerLockProblem(doc, current.parentId)) { refuse("locked"); continue; }
      const next: Json = { ...current };
      for (const f of apply) { if ("before" in f) next[f.key] = f.before; else delete next[f.key]; }
      const parent = next.parentId;
      if (entityProblem(map, id, next) || (typeof parent === "string" && parent !== current.parentId && !node("artboards", parent) && !node("sections", parent))) { refuse("invalid"); continue; }
      noteGroup(map, id);
      for (const f of apply) { if ("before" in f) m.set(f.key, structuredClone(f.before)); else m.delete(f.key); }
      noteGroup(map, id);
      out.reverted.push(id);
    }
    // children before what holds them: a node goes only once nothing is left under it
    let waiting = inverse.added.filter((a) => node(a.map, a.id));
    for (let progressed = true; progressed && waiting.length; ) {
      progressed = false;
      const children = parentIndex(doc);
      waiting = waiting.filter(({ id, map, after }) => {
        if (children.get(id)?.some((c) => node("artboards", c) || node("sections", c))) return true;
        const current = captureNodes(doc).get(`${map}/${id}`)!.json;
        if (!same(current, after)) { out.skipped.push({ id, keys: [], why: "changed" }); return false; }
        if (current.locked === true || containerLockProblem(doc, current.parentId)) { out.skipped.push({ id, keys: [], why: "locked" }); return false; }
        noteGroup(map, id);
        root(doc, map).delete(id);
        out.removed.push(id);
        progressed = true;
        return false;
      });
    }
    for (const { id } of waiting) out.skipped.push({ id, keys: [], why: "dependents" });
    if (out.reverted.length || out.removed.length) { refitAutoInPlace(doc, groups); touch(doc); }
    return out;
  });
}
