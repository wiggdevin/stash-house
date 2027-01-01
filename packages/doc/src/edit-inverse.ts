import * as Y from "yjs";
import { assertOrigin, docInternals, root, type OpOrigin } from "./ops.ts";
import { containerLockProblem, groupAbove, groupIsFit, parentIndex, refitAutoInPlace } from "./group-bounds.ts";
import { entityProblem } from "./validate.ts";
import type { NodeRemovalInverse } from "./removal-inverse.ts";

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
/** One write that moved a frame: the frame and everything it moved by the same step. `carries`: something went along. */
interface FrameMove { frame: string; ids: Set<string>; carries: boolean }
/**
 * One run's edits as the single change they amount to (mergeRunEdits). In memory only: a stored record holds neither
 * of these. `kept`: nodes that keep something someone wrote between two of the run's writes: one the run added stays,
 * and one it placed goes back only to where they put it. `moves`: the frame moves among the edits; a node someone
 * placed since such a move is no longer in it. `stay`: nodes that keep the place and size they have.
 * `older`: the parts of the same run still to be undone after this one.
 */
export interface RunEdits extends NodeEditInverse { kept?: string[]; moves?: FrameMove[]; stay?: Set<string>; older?: RunEdits[] }
/** One thing a run did to the canvas: an edit, or a removal of nodes. */
export type RunStep = { edit: NodeEditInverse; removal?: undefined } | { removal: NodeRemovalInverse; edit?: undefined };
export type NodeCapture = ReadonlyMap<string, { id: string; map: MapName; json: Json; full?: Json }>;
export interface EditSkip { id: string; keys: string[]; why: "changed" | "missing" | "locked" | "invalid" | "dependents" }
export interface NodeEditRevert { reverted: string[]; removed: string[]; skipped: EditSkip[] }

/** These place a node, so they go back together or not at all: half a move would put it somewhere neither side chose. */
const PLACEMENT = new Set(["left", "top", "width", "height", "scaleX", "scaleY", "angle", "parentId", "presetId"]);
/** What an auto-fit refit writes on a group: recomputed from its members after a revert, never written back. */
const FIT = new Set(["left", "top", "width", "height", "scaleX", "scaleY"]);

const EDGE = 1e-6;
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

const fullJsonOf = (value: Y.Map<unknown>): Json => {
  const json: Json = {};
  for (const [k, v] of value.entries()) {
    if (v instanceof Y.Doc) continue;
    json[k] = v instanceof Y.AbstractType ? v.toJSON() : v;
  }
  return structuredClone(json);
};

/** Every canvas node and group as plain data. Keys that hold a shared type or a subdocument are left out of `json`, while `full` keeps nested shared types for added-node comparison. */
export function captureNodes(doc: Y.Doc): NodeCapture {
  const out = new Map<string, { id: string; map: MapName; json: Json; full: Json }>();
  for (const map of MAPS) for (const [id, value] of root(doc, map).entries()) {
    if (!(value instanceof Y.Map)) continue;
    out.set(`${map}/${id}`, { id, map, json: jsonOf(value), full: fullJsonOf(value) });
  }
  return out;
}

/** What changed between two captures, or null when nothing did (or a node went away, which this inverse cannot hold). */
export function nodeEditInverse(before: NodeCapture, after: NodeCapture): NodeEditInverse | null {
  for (const key of before.keys()) if (!after.has(key)) return null;
  const edited: EditedNode[] = [], added: AddedNode[] = [];
  for (const [key, { id, map, json, full }] of after) {
    const was = before.get(key)?.json;
    if (!was) { added.push({ id, map, after: full ?? json }); continue; }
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

/** The frame moves in one edit. A resize that leaves the frame's centre or its corner in place moves nothing along. */
function frameMovesOf(inverse: NodeEditInverse): FrameMove[] {
  const steps = new Map<string, { id: string; at: [number, number]; corner: [number, number] }>();
  for (const { id, map, fields } of inverse.edited) {
    if (map !== "artboards") continue;
    const by = (key: string): number => {
      const f = fields.find((x) => x.key === key);
      return f && typeof f.before === "number" && typeof f.after === "number" ? f.after - f.before : 0;
    };
    const dx = by("left"), dy = by("top");
    steps.set(id, { id, at: [dx, dy], corner: [dx - by("width") / 2, dy - by("height") / 2] });
  }
  const near = (a: [number, number], b: [number, number]) => Math.abs(a[0] - b[0]) <= EDGE && Math.abs(a[1] - b[1]) <= EDGE;
  const still = (a: [number, number]) => near(a, [0, 0]);
  return [...steps.values()].filter((s) => !still(s.at) && !still(s.corner)).map((s) => {
    const ids = new Set([...steps.values()].filter((o) => near(o.at, s.at) || near(o.at, s.corner)).map((o) => o.id).concat(s.id));
    return { frame: s.id, ids, carries: ids.size > 1 };
  });
}

/**
 * One run's edits, oldest first, as the single change they amount to, so undo compares the canvas with what the run
 * last left and nothing it held on the way. A field someone else wrote between two of the run's writes goes back to
 * their value. A node the run added takes its later writes, unless one of them wrote over someone's value: then the
 * node is kept, and that value goes back to it. A node someone placed between two of the run's writes goes back to
 * that place whole, never half to it and half to an older one.
 */
export const mergeRunEdits = (inverses: readonly NodeEditInverse[]): RunEdits => foldRun(inverses.map((edit) => ({ edit })), () => {});

/** The fold behind mergeRunEdits. `held` hears, at each step, of what someone wrote before it: null for a whole node. */
function foldRun(steps: readonly RunStep[], held: (step: number, id: string, keys: string[] | null) => void): RunEdits {
  const kept = new Set<string>(), moves: FrameMove[] = [];
  const placedSince = (id: string) => { for (const m of moves) m.ids.delete(id); };
  const added = new Map<string, AddedNode>(), edited = new Map<string, { id: string; map: MapName; fields: Map<string, EditedField> }>();
  const follows = (had: boolean, value: unknown, next: EditedField) => (had ? "before" in next && same(value, next.before) : !("before" in next));
  /** What a removal did to nodes that hold run edits, so a later edit is compared with what the run left. */
  const afterRemoval = (step: number, removal: NodeRemovalInverse) => {
    /** `was`: what the node held when the removal ran; `now`: what the removal left there. */
    const pass = (map: MapName, id: string, was: Json, now: Json) => {
      const at = `${map}/${id}`, node = added.get(at), chains = edited.get(at)?.fields;
      if (node) {
        if (Object.keys(was).every((k) => same(node.after[k] ?? null, was[k] ?? null))) Object.assign(node.after, now);
        else { added.delete(at); kept.add(id); placedSince(id); held(step, id, null); }
        return;
      }
      const theirs = [...(chains?.values() ?? [])].filter((f) => Object.hasOwn(was, f.key) && !same(f.after ?? null, was[f.key] ?? null)).map((f) => f.key);
      if (theirs.length) { kept.add(id); held(step, id, theirs); if (theirs.some((k) => PLACEMENT.has(k))) placedSince(id); }
      for (const [k, value] of Object.entries(now)) {
        const f = chains?.get(k);
        if (f) chains!.set(k, theirs.includes(k) ? { key: k, before: was[k], after: value } : { ...f, after: value });
      }
    };
    for (const { id, map, data } of removal.nodes) {
      const keys = [...(edited.get(`${map}/${id}`)?.fields.keys() ?? []), ...Object.keys(added.get(`${map}/${id}`)?.after ?? {})];
      pass(map, id, { ...Object.fromEntries(keys.map((k) => [k, null])), ...data }, {});
    }
    for (const c of removal.containers) if (c.map === "sections" && c.before && c.box) {
      const { angle: _angle, ...box } = c.box;
      pass("sections", c.id, { ...c.before }, box);
    }
    for (const u of removal.unparented) pass("artboards", u.id, { parentId: u.sectionId }, { parentId: null });
  };
  for (const [step, { edit: inverse, removal }] of steps.entries()) {
    if (removal) { afterRemoval(step, removal); continue; }
    for (const a of inverse.added) added.set(`${a.map}/${a.id}`, { ...a, after: { ...a.after } });
    for (const { id, map, fields } of inverse.edited) {
      const at = `${map}/${id}`, node = added.get(at);
      if (node && fields.every((f) => follows(Object.hasOwn(node.after, f.key), node.after[f.key], f))) {
        for (const f of fields) { if ("after" in f) node.after[f.key] = f.after; else delete node.after[f.key]; }
        continue;
      }
      if (node) { added.delete(at); kept.add(id); placedSince(id); held(step, id, null); }
      const chains = edited.get(at) ?? { id, map, fields: new Map<string, EditedField>() };
      edited.set(at, chains);
      // a group's box is refitted whenever a member moves, so only a node's own place says someone put it there
      if (map === "artboards" && fields.some((f) => { const p = chains.fields.get(f.key); return PLACEMENT.has(f.key) && p && !follows("after" in p, p.after, f); })) {
        for (const key of [...chains.fields.keys()]) if (PLACEMENT.has(key)) {
          if (!fields.some((f) => f.key === key)) kept.add(id);
          chains.fields.delete(key);
        }
        placedSince(id);
        held(step, id, ["left"]);
      }
      for (const f of fields) {
        const prior = chains.fields.get(f.key), on = prior && follows("after" in prior, prior.after, f);
        if (prior && !on) held(step, id, [f.key]);
        chains.fields.set(f.key, prior && on
          ? { key: f.key, ...("before" in prior ? { before: prior.before } : {}), ...("after" in f ? { after: f.after } : {}) } : f);
      }
    }
    moves.push(...frameMovesOf(inverse));
  }
  return { kind: NODE_EDIT_INVERSE_KIND, version: NODE_EDIT_INVERSE_VERSION, ...(kept.size ? { kept: [...kept] } : {}), moves, added: [...added.values()], edited: [...edited.values()].map((n) => ({ id: n.id, map: n.map, fields: [...n.fields.values()] })) };
}

/** A run that also removed nodes, taken apart so its edits and removals can be undone in turn (splitRunEdits). */
export interface RunParts {
  /** Every edit of the run as one change, with what its removals did to the same nodes. */
  whole: RunEdits;
  /** Per step, the edits between two removals as one change, at the last of them. Undone newest first. */
  parts: (RunEdits | undefined)[];
  /** The nodes its removals took out. */
  gone: ReadonlySet<string>;
}

/** Leaves `keys` of a node (null: the node itself) as the canvas has them. A place is kept whole, with the layers a frame took along. */
function keepIn(run: RunEdits, id: string, keys: readonly string[] | null): void {
  if (!keys) run.added = run.added.filter((a) => a.id !== id);
  if (!keys || keys.some((k) => PLACEMENT.has(k))) (run.stay ??= new Set()).add(id);
  run.edited = run.edited.map((n) => (n.id === id ? { ...n, fields: n.fields.filter((f) => PLACEMENT.has(f.key) || (keys && !keys.includes(f.key))) } : n)).filter((n) => n.fields.length);
}

/**
 * A removal restores only onto the canvas it left, so what the run did after it is undone first and what it did before
 * it afterwards. What someone wrote in between is taken out of every older part: an older part would take their value
 * for the run's own when it happens to be the same.
 */
export function splitRunEdits(steps: readonly RunStep[]): RunParts {
  const holds: { step: number; id: string; keys: string[] | null }[] = [];
  const whole = foldRun(steps, (step, id, keys) => holds.push({ step, id, keys }));
  const parts: (RunEdits | undefined)[] = steps.map(() => undefined);
  for (let first = 0; first < steps.length; first++) {
    let last = first;
    const edits: NodeEditInverse[] = [];
    for (; steps[last]?.edit; last++) edits.push(steps[last]!.edit!);
    if (!edits.length) continue;
    const part = (parts[last - 1] = mergeRunEdits(edits));
    delete part.kept;
    part.older = parts.slice(0, first).filter((p) => p !== undefined);
    for (const h of holds) if (h.step >= last) {
      // a group someone sized is fitted again by the later edits' undo; a removal's undo gives their box back
      const refitted = h.keys && steps[h.step]!.edit && part.edited.some((n) => n.id === h.id && n.map === "sections");
      if (refitted) part.edited = part.edited.map((n) => (n.id === h.id ? { ...n, fields: n.fields.filter((f) => !h.keys!.includes(f.key)) } : n)).filter((n) => n.fields.length);
      else keepIn(part, h.id, h.keys);
    }
    first = last;
  }
  return { whole, parts, gone: new Set(steps.flatMap((s) => s.removal?.nodes.map((n) => n.id) ?? [])) };
}

/** Leaves these fields out of the run's undo altogether. */
export function dropRunFields({ whole, parts }: RunParts, id: string, keys: readonly string[]): void {
  for (const run of [whole, ...parts]) if (run) run.edited = run.edited.map((n) => (n.id === id ? { ...n, fields: n.fields.filter((f) => !keys.includes(f.key)) } : n)).filter((n) => n.fields.length);
}

/**
 * Compares the canvas with what the whole run left, before any part is undone, and keeps in every part what someone
 * changed since. Returns what was kept. `scratch` is a copy of the canvas, and is written to.
 */
export function keepChangedSince(scratch: Y.Doc, { whole, parts, gone }: RunParts, origin: OpOrigin): EditSkip[] {
  const holds = (id: string) => MAPS.some((map) => root(scratch, map).has(id));
  // A group or frame the run removed is back by the time a node returns to it, so that says nothing against the node.
  const returns = (id: string, f: EditedField) => {
    const m = root(scratch, "artboards").get(id);
    return f.key === "parentId" && typeof f.before === "string" && gone.has(f.before) && !holds(f.before) && m instanceof Y.Map && same(m.get("parentId") ?? null, f.after ?? null);
  };
  const edited = whole.edited.map((n) => ({ ...n, fields: n.fields.filter((f) => !returns(n.id, f)) })).filter((n) => n.fields.length);
  // A missing node may be one the run removed, and an edit can be invalid only until a removal is undone.
  const skipped = revertNodeEdit(scratch, { ...whole, edited, kept: [] }, origin).skipped.filter((s) => s.why !== "missing" && s.why !== "invalid");
  for (const s of skipped) for (const part of parts) if (part) keepIn(part, s.id, s.keys.length ? s.keys : null);
  return skipped;
}

/**
 * Puts back what an edit changed, only where the canvas still holds what the edit left: a value someone wrote since
 * stays, and is named in `skipped`. A value that already is what it was before counts as done, so a repeat (or an edit
 * the canvas never received) changes nothing. An added node is removed only while it is as the edit left it and holds
 * nothing but other nodes this revert removes. A frame goes back only when every layer in it can: see heldFrames.
 */
export function revertNodeEdit(doc: Y.Doc, inverse: RunEdits, origin: OpOrigin): NodeEditRevert {
  assertOrigin(origin);
  return tx(doc, origin, () => {
    const out: NodeEditRevert = { reverted: [], removed: [], skipped: [] }, groups = new Set<string>();
    const node = (map: MapName, id: string) => { const m = root(doc, map).get(id); return m instanceof Y.Map ? (m as Y.Map<unknown>) : null; };
    const index = parentIndex(doc), derived = derivedGroups(doc, inverse);
    // A group someone has sized since the run is theirs: it is neither refitted nor written over.
    const stay: ReadonlySet<string> = new Set([...(inverse.stay ?? []), ...[...derived].filter((id) => sizedByHand(doc, inverse, id, index))]);
    const sized = new Set([...stay, ...inverse.edited.filter((n) => n.map === "sections" && changedSince(doc, n)).map((n) => n.id)]);
    const noteGroup = (map: MapName, id: string) => { const g = map === "sections" ? id : groupAbove(doc, id); if (g && !sized.has(g)) groups.add(g); };
    for (const id of inverse.kept ?? []) if (node("artboards", id) || node("sections", id)) out.skipped.push({ id, keys: [], why: "changed" });
    // A frame's move takes its locked layers along, so putting the frame back takes them back with it.
    const { carried, stranded, heldFrames } = frameChildrenMoves(doc, inverse, index);
    for (const { id, map, fields } of inverse.edited) {
      const m = node(map, id);
      if (!m) { out.skipped.push({ id, keys: fields.map((f) => f.key), why: "missing" }); continue; }
      const current = m.toJSON() as Json;
      // A box refitted around its members goes back by refitting; one the run sized itself goes back by value.
      const fitted = map === "sections" && current.autoFitEnabled === true && (index.get(id)?.length ?? 0) > 0 && derived.has(id) && !sized.has(id);
      const stands = (f: EditedField, side: "before" | "after") => (side in f ? m.has(f.key) && same(current[f.key], f[side]) : !m.has(f.key));
      const wanted = fields.filter((f) => !(fitted && FIT.has(f.key)) && !stands(f, "before"));
      const moved = wanted.filter((f) => !stands(f, "after"));
      // One placement value written since holds them all, one that was set back to its earlier value included.
      const placementHeld = stay.has(id) || stranded.has(id) || heldFrames.has(id) || fields.some((f) => PLACEMENT.has(f.key) && !(fitted && FIT.has(f.key)) && !stands(f, "after")) && wanted.some((f) => PLACEMENT.has(f.key));
      let apply = wanted.filter((f) => !moved.includes(f) && !(placementHeld && PLACEMENT.has(f.key)));
      const held = wanted.filter((f) => !apply.includes(f)).map((f) => f.key);
      if (held.length) out.skipped.push({ id, keys: held, why: heldFrames.has(id) ? "dependents" : "changed" });
      if (!apply.length) continue;
      const refuse = (why: EditSkip["why"]) => out.skipped.push({ id, keys: apply.map((f) => f.key), why });
      // A locked layer goes back with its frame, but nothing else about it changes.
      const along = current.locked === true && carried.has(id) && apply.some(isPlace);
      if (along && !apply.every(isPlace)) { out.skipped.push({ id, keys: apply.filter((f) => !isPlace(f)).map((f) => f.key), why: "locked" }); apply = apply.filter(isPlace); }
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
    let waiting = inverse.added.filter((a) => node(a.map, a.id));
    for (let progressed = true; progressed && waiting.length; ) {
      progressed = false;
      const children = parentIndex(doc);
      waiting = waiting.filter(({ id, map, after }) => {
        if (children.get(id)?.some((c) => node("artboards", c) || node("sections", c))) return true;
        const current = fullJsonOf(node(map, id)!);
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

const isPlace = (f: EditedField) => f.key === "left" || f.key === "top";
/** Someone wrote a place or size since: not what the edit left, and not what was there before either. */
function changedSince(doc: Y.Doc, { id, map, fields }: EditedNode): boolean {
  const m = root(doc, map).get(id);
  if (!(m instanceof Y.Map)) return false;
  const stands = (f: EditedField, side: "before" | "after") => (side in f ? m.has(f.key) && same(m.get(f.key), f[side]) : !m.has(f.key));
  const placed = fields.filter((f) => PLACEMENT.has(f.key));
  return placed.some((f) => !stands(f, "after")) && placed.some((f) => !stands(f, "before"));
}

/**
 * An auto-fit group whose box is not the one its members give. The run's own writes leave a fitted box or the size the
 * run set, so any other box was set by hand since, also when the run never wrote that side of it.
 */
function sizedByHand(doc: Y.Doc, inverse: NodeEditInverse, id: string, index: Map<string, string[]>): boolean {
  if (root(doc, "sections").get(id)?.get("autoFitEnabled") !== true || groupIsFit(doc, id, index)) return false;
  const own = inverse.edited.find((n) => n.id === id && n.map === "sections");
  return !own?.fields.some((f) => f.key === "width" || f.key === "height") || changedSince(doc, own);
}

/**
 * The layers a frame's move took along (the same edit of left and top). `carried`: the frame goes back, so they do,
 * locked ones too. `stranded`: the frame stays, so they stay with it. `heldFrames`: frames that stay because a layer in
 * them would be left behind or cut off: one someone put in since, or one that cannot go back itself.
 */
function frameChildrenMoves(doc: Y.Doc, inverse: RunEdits, index: ReadonlyMap<string, string[]>): { carried: ReadonlySet<string>; stranded: ReadonlySet<string>; heldFrames: ReadonlySet<string> } {
  const arts = root(doc, "artboards"), art = (id: unknown) => { const m = typeof id === "string" ? arts.get(id) : null; return m instanceof Y.Map ? (m as Y.Map<unknown>) : null; };
  const moves = new Map<string, { dx: number; dy: number; node: EditedNode }>(), placed = new Map<string, EditedField[]>();
  for (const node of inverse.edited) {
    if (node.map !== "artboards") continue;
    placed.set(node.id, node.fields.filter((f) => PLACEMENT.has(f.key)));
    const by = (key: string): number | null => {
      const f = node.fields.find((x) => x.key === key);
      return !f ? 0 : typeof f.before === "number" && typeof f.after === "number" ? f.after - f.before : null;
    };
    const dx = by("left"), dy = by("top");
    if (dx !== null && dy !== null && (dx || dy)) moves.set(node.id, { dx, dy, node });
  }
  const carried = new Set<string>(), stranded = new Set<string>(), heldFrames = new Set<string>();
  for (const [id, { dx, dy }] of moves) {
    const held = art(art(id)?.get("parentId")), parent = held ? moves.get(held.get("id") as string) : undefined;
    if (!parent || !held || Math.abs(parent.dx - dx) > EDGE || Math.abs(parent.dy - dy) > EDGE) continue;
    if (inverse.stay?.has(parent.node.id) || changedSince(doc, parent.node)) stranded.add(id); else if (held.get("locked") !== true) carried.add(id);
  }
  const frameMoves = inverse.moves ?? frameMovesOf(inverse), added = new Map(inverse.added.map((a) => [a.id, a]));
  const stands = (id: string, side: "before" | "after") => (placed.get(id) ?? []).every((f) => (side in f ? same(art(id)?.get(f.key), f[side]) : !art(id)?.has(f.key)));
  /** An older part of the run placed or added this one, so where it is now is not where it ends up. */
  const moreToCome = (id: string) => inverse.older?.some((p) => p.added.some((a) => a.id === id) || (!p.stay?.has(id) && p.edited.some((n) => n.id === id && n.fields.some((f) => PLACEMENT.has(f.key)))));
  /** The node's place and size once this revert is done. */
  const next = (id: string): Json => {
    const now = jsonOf(art(id)!), fields = (placed.get(id) ?? []).filter((f) => now.locked !== true || isPlace(f));
    const goes = !inverse.stay?.has(id) && stands(id, "after") && (now.locked !== true || carried.has(id)) && !fields.some((f) => f.key === "parentId" && typeof f.before === "string" && !art(f.before) && !root(doc, "sections").has(f.before));
    if (goes) for (const f of fields) { if ("before" in f) now[f.key] = f.before; else delete now[f.key]; }
    return now;
  };
  for (const [id, fields] of placed) {
    const now = art(id);
    if (now?.get("type") !== "frame" || !fields.length || stands(id, "before")) continue;
    const from = boxOf(jsonOf(now)), after = next(id), to = boxOf(after), its = frameMoves.filter((m) => m.frame === id && m.ids.has(id));
    const stays = inverse.stay?.has(id) || !stands(id, "after") || same(boxOf(after), from);
    if (!stays) for (const c of index.get(id) ?? []) {
      const child = art(c), a = added.get(c);
      if (!child || (a && child.get("locked") !== true && same(fullJsonOf(child), a.after))) continue; // the run's own, and it goes
      if (moreToCome(c)) continue;
      const then = next(c);
      if (then.parentId !== id) continue;
      const own = (placed.get(c)?.length ?? 0) > 0, back = own && !same(then, jsonOf(child));
      // It came with the frame each time the frame moved, and goes back with it: whole, or it may no longer fit there.
      const whole = child.get("locked") !== true || (placed.get(c)?.every(isPlace) ?? false);
      if (its.length && back && whole && its.every((m) => m.ids.has(c))) continue;
      const leftBehind = !(own && stands(c, "before")) && its.some((m) => m.carries && !(back && m.ids.has(c)));
      const box = boxOf(jsonOf(child)), end = boxOf(then);
      if (leftBehind || (touches(from, box) && !touches(to, end)) || (holds(from, box) && !holds(to, end))) { heldFrames.add(id); break; }
    }
    if (stays || heldFrames.has(id)) for (const c of index.get(id) ?? []) if (its.some((m) => m.ids.has(c))) { carried.delete(c); stranded.add(c); }
  }
  return { carried, stranded, heldFrames };
}

/** The space a node takes, from its centre, size and scale. */
interface Box { x0: number; y0: number; x1: number; y1: number }
function boxOf(n: Json): Box {
  const num = (v: unknown, d: number) => (typeof v === "number" ? v : d);
  const w = num(n.width, 0) * num(n.scaleX, 1) / 2, h = num(n.height, 0) * num(n.scaleY, 1) / 2, x = num(n.left, 0), y = num(n.top, 0);
  return { x0: x - w, y0: y - h, x1: x + w, y1: y + h };
}
const touches = (a: Box, b: Box) => a.x0 < b.x1 - EDGE && b.x0 < a.x1 - EDGE && a.y0 < b.y1 - EDGE && b.y0 < a.y1 - EDGE;
const holds = (a: Box, b: Box) => a.x0 <= b.x0 + EDGE && a.y0 <= b.y0 + EDGE && a.x1 >= b.x1 - EDGE && a.y1 >= b.y1 - EDGE;

/** The groups whose box an edit changed through their members' place, size or membership. */
function derivedGroups(doc: Y.Doc, inverse: NodeEditInverse): ReadonlySet<string> {
  const out = new Set<string>();
  const note = (id: string) => { const g = groupAbove(doc, id); if (g) out.add(g); };
  for (const { id, fields } of inverse.edited) {
    const geometry = fields.filter((f) => PLACEMENT.has(f.key) || f.key === "visible");
    if (geometry.length) note(id);
    for (const f of geometry) if (f.key === "parentId") for (const p of [f.before, f.after]) if (typeof p === "string") out.add(p);
  }
  for (const { id } of inverse.added) note(id);
  return out;
}
