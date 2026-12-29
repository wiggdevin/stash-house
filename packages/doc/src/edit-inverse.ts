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

const jsonOf = (value: Y.Map<unknown>): Json => {
  const json: Json = {};
  for (const [k, v] of value.entries()) if (!(v instanceof Y.AbstractType) && !(v instanceof Y.Doc)) json[k] = v;
  return structuredClone(json);
};

/** Every canvas node and group as plain data. Keys that hold a shared type or a subdocument are left out. */
export function captureNodes(doc: Y.Doc): NodeCapture {
  const out = new Map<string, { id: string; map: MapName; json: Json }>();
  for (const map of MAPS) for (const [id, value] of root(doc, map).entries()) {
    if (!(value instanceof Y.Map)) continue;
    out.set(`${map}/${id}`, { id, map, json: jsonOf(value) });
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
    // A preset names a size, so a changed one holds both edges too: a size someone sets later keeps the preset as it is.
    const preset = !same(was.presetId, json.presetId);
    for (const k of new Set([...Object.keys(was), ...Object.keys(json)])) {
      const had = Object.hasOwn(was, k), has = Object.hasOwn(json, k);
      if (had && has && same(was[k], json[k]) && !(preset && (k === "width" || k === "height"))) continue;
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
 * What one run's edits may no longer touch on `doc`: a field whose value is not what the run last left there was
 * written by someone since, even when it equals a value the run held on the way (blue, then green, then red, and a
 * teammate picks green). `inverses` are the run's edits oldest first. A field that already is as it was before the run
 * is blocked without being reported. A node the run added and someone changed since is kept whole.
 */
export function supersededEdits(doc: Y.Doc, inverses: readonly NodeEditInverse[]): { blocked: ReadonlySet<string>; skipped: EditSkip[] } {
  type Chain = { map: MapName; id: string; key: string; first: EditedField; last: EditedField };
  const chains = new Map<string, Chain>(), added = new Map<string, Json>(), blocked = new Set<string>(), skipped = new Map<string, EditSkip>();
  for (const inverse of inverses) {
    for (const a of inverse.added) added.set(`${a.map}/${a.id}`, a.after);
    for (const { id, map, fields } of inverse.edited) for (const f of fields) {
      const at = `${map}/${id}/${f.key}`, chain = chains.get(at);
      if (chain) chain.last = f; else chains.set(at, { map, id, key: f.key, first: f, last: f });
    }
  }
  const now = captureNodes(doc), derived = derivedGroups(doc, inverses);
  const stale = new Map<string, string[]>(), placement = new Map<string, { off: boolean; kept: string[] }>();
  for (const [at, { map, id, key, first, last }] of chains) {
    const json = now.get(`${map}/${id}`)?.json;
    if (!json || (FIT.has(key) && map === "sections" && derived.has(id))) continue;
    const holds = (f: EditedField, side: "before" | "after") => (side in f ? Object.hasOwn(json, key) && same(json[key], f[side]) : !Object.hasOwn(json, key));
    const stands = holds(last, "after");
    if (PLACEMENT.has(key)) {
      const p = placement.get(`${map}/${id}`) ?? { off: false, kept: [] };
      placement.set(`${map}/${id}`, p);
      if (!stands) p.off = true;
      if (!holds(first, "before")) p.kept.push(key);
    }
    if (stands) continue;
    blocked.add(at);
    if (holds(first, "before") && !added.has(`${map}/${id}`)) continue;
    stale.set(`${map}/${id}`, [...(stale.get(`${map}/${id}`) ?? []), key]);
  }
  // placement goes back together or not at all, across the whole run
  for (const [node, { off, kept }] of placement) {
    if (!off || !kept.length) continue;
    for (const [at, { map, id, key }] of chains) if (`${map}/${id}` === node && PLACEMENT.has(key)) blocked.add(at);
    stale.set(node, [...new Set([...(stale.get(node) ?? []), ...kept])]);
  }
  for (const [node, keys] of stale) {
    const id = node.slice(node.indexOf("/") + 1);
    if (added.has(node)) blocked.add(node);
    skipped.set(node, { id, keys, why: "changed" });
  }
  return { blocked, skipped: [...skipped.values()] };
}

/**
 * Puts back what an edit changed, only where the canvas still holds what the edit left: a value someone wrote since
 * stays, and is named in `skipped`. A value that already is what it was before counts as done, so a repeat (or an edit
 * the canvas never received) changes nothing. An added node is removed only while it is as the edit left it and holds
 * nothing but other nodes this revert removes. `blocked` (supersededEdits) is left alone and not reported here.
 */
export function revertNodeEdit(doc: Y.Doc, inverse: NodeEditInverse, origin: OpOrigin, blocked: ReadonlySet<string> = new Set()): NodeEditRevert {
  assertOrigin(origin);
  return tx(doc, origin, () => {
    const out: NodeEditRevert = { reverted: [], removed: [], skipped: [] }, groups = new Set<string>();
    const node = (map: MapName, id: string) => { const m = root(doc, map).get(id); return m instanceof Y.Map ? (m as Y.Map<unknown>) : null; };
    const noteGroup = (map: MapName, id: string) => { const g = map === "sections" ? id : groupAbove(doc, id); if (g) groups.add(g); };
    const index = parentIndex(doc);
    // A frame's move takes its locked layers along, so putting the frame back takes them back with it.
    const carried = carriedChildren(doc, inverse, blocked), derived = derivedGroups(doc, [inverse]);
    for (const { id, map, fields } of inverse.edited) {
      const m = node(map, id);
      if (!m) { out.skipped.push({ id, keys: fields.map((f) => f.key), why: "missing" }); continue; }
      const current = m.toJSON() as Json;
      // A box refitted around its members goes back by refitting; one the run sized itself goes back by value.
      const fitted = map === "sections" && current.autoFitEnabled === true && (index.get(id)?.length ?? 0) > 0 && derived.has(id);
      const stands = (f: EditedField, side: "before" | "after") => (side in f ? m.has(f.key) && same(current[f.key], f[side]) : !m.has(f.key));
      const wanted = fields.filter((f) => !(fitted && FIT.has(f.key)) && !blocked.has(`${map}/${id}/${f.key}`) && !stands(f, "before"));
      const moved = wanted.filter((f) => !stands(f, "after"));
      // One placement value written since holds them all, one that was set back to its earlier value included.
      const placementHeld = fields.some((f) => PLACEMENT.has(f.key) && !(fitted && FIT.has(f.key)) && !stands(f, "after")) && wanted.some((f) => PLACEMENT.has(f.key));
      const apply = wanted.filter((f) => !moved.includes(f) && !(placementHeld && PLACEMENT.has(f.key)));
      const held = wanted.filter((f) => !apply.includes(f)).map((f) => f.key);
      if (held.length) out.skipped.push({ id, keys: held, why: "changed" });
      if (!apply.length) continue;
      const refuse = (why: EditSkip["why"]) => out.skipped.push({ id, keys: apply.map((f) => f.key), why });
      const along = carried.has(id) && apply.every((f) => f.key === "left" || f.key === "top");
      if ((current.locked === true && !along) || containerLockProblem(doc, current.parentId)) { refuse("locked"); continue; }
      const next: Json = { ...current };
      for (const f of apply) { if ("before" in f) next[f.key] = f.before; else delete next[f.key]; }
      const parent = next.parentId;
      if (entityProblem(map, id, next) || (typeof parent === "string" && parent !== current.parentId && !node("artboards", parent) && !node("sections", parent))) { refuse("invalid"); continue; }
      // Only a change of place or size refits: a text or colour going back leaves a box someone sized as it is.
      const refit = apply.some((f) => PLACEMENT.has(f.key) || f.key === "visible") && (map !== "sections" || derived.has(id));
      if (refit) noteGroup(map, id);
      for (const f of apply) { if ("before" in f) m.set(f.key, structuredClone(f.before)); else m.delete(f.key); }
      if (refit) noteGroup(map, id);
      out.reverted.push(id);
    }
    // children before what holds them: a node goes only once nothing is left under it
    let waiting = inverse.added.filter((a) => node(a.map, a.id) && !blocked.has(`${a.map}/${a.id}`));
    for (let progressed = true; progressed && waiting.length; ) {
      progressed = false;
      const children = parentIndex(doc);
      waiting = waiting.filter(({ id, map, after }) => {
        if (children.get(id)?.some((c) => node("artboards", c) || node("sections", c))) return true;
        const current = jsonOf(node(map, id)!);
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

/** Children whose edit is exactly the move their parent's edit made, the parent still where that edit left it. */
function carriedChildren(doc: Y.Doc, inverse: NodeEditInverse, blocked: ReadonlySet<string>): ReadonlySet<string> {
  const moves = new Map<string, { dx: number; dy: number }>();
  for (const { id, map, fields } of inverse.edited) {
    const m = root(doc, map).get(id);
    if (!(m instanceof Y.Map)) continue;
    const by = (key: string): number | null => {
      const f = fields.find((x) => x.key === key);
      if (!f) return 0;
      const held = !blocked.has(`${map}/${id}/${key}`) && same(m.get(key), f.after);
      return held && typeof f.before === "number" && typeof f.after === "number" ? f.after - f.before : null;
    };
    const dx = by("left"), dy = by("top");
    if (dx !== null && dy !== null && (dx || dy)) moves.set(id, { dx, dy });
  }
  const out = new Set<string>();
  for (const [id, { dx, dy }] of moves) {
    const parentId: unknown = root(doc, "artboards").get(id) instanceof Y.Map ? (root(doc, "artboards").get(id) as Y.Map<unknown>).get("parentId") : null;
    const parent = typeof parentId === "string" ? moves.get(parentId) : undefined;
    const held = typeof parentId === "string" ? root(doc, "artboards").get(parentId) : undefined;
    if (parent && held instanceof Y.Map && held.get("locked") !== true && Math.abs(parent.dx - dx) < 1e-6 && Math.abs(parent.dy - dy) < 1e-6) out.add(id);
  }
  return out;
}

/** The groups whose box an edit changed through their members, not directly. */
function derivedGroups(doc: Y.Doc, inverses: readonly NodeEditInverse[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const inverse of inverses) {
    for (const { id, fields } of inverse.edited) {
      const g = groupAbove(doc, id);
      if (g) out.add(g);
      for (const f of fields) if (f.key === "parentId") for (const p of [f.before, f.after]) if (typeof p === "string") out.add(p);
    }
    for (const { id } of inverse.added) { const g = groupAbove(doc, id); if (g) out.add(g); }
  }
  return out;
}
