import * as Y from "yjs";
import {
  addText, applyMembership, createFrame, get, LOCAL, ops, orderMembership, updateProblem,
  type LayerSourceItem, type MembershipStep, type OpOrigin, type UpdateCheckOptions,
} from "../src/index.ts";

export const U = LOCAL;
export const ORIGINS: OpOrigin[] = ["local-user", "server", "agent:claude"];
export const delta = (from: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(from, Y.encodeStateVector(base));
export const pull = (to: Y.Doc, from: Y.Doc, origin?: unknown) => Y.applyUpdate(to, delta(from, to), origin);
export const sync = (a: Y.Doc, b: Y.Doc, origin?: unknown) => { pull(b, a, origin); pull(a, b, origin); };
export const valid = (d: Y.Doc) => updateProblem(new Y.Doc(), Y.encodeStateAsUpdate(d));
export const cloneDoc = (base: Y.Doc, clientID?: number): Y.Doc => {
  const p = new Y.Doc();
  if (clientID !== undefined) p.clientID = clientID;
  Y.applyUpdate(p, Y.encodeStateAsUpdate(base));
  return p;
};
export const gateOf = (base: Y.Doc, edit: (d: Y.Doc) => void, opts?: UpdateCheckOptions, clientID = 7): string | null => {
  const p = cloneDoc(base, clientID);
  edit(p);
  return updateProblem(base, delta(p, base), opts);
};
export function race(base: Y.Doc, left: (d: Y.Doc) => void, right: (d: Y.Doc) => void, check: (merged: Y.Doc, gate: string | null) => void) {
  for (const [ia, ib] of [[10, 20], [20, 10]] as const) {
    const a = cloneDoc(base, ia), b = cloneDoc(base, ib);
    left(a); right(b);
    const ua = delta(a, base), ub = delta(b, base);
    for (const order of [[ua, ub], [ub, ua]]) {
      const s = cloneDoc(base, 1);
      let problem: string | null = null;
      for (const u of order) { problem = updateProblem(s, u); if (problem) break; Y.applyUpdate(s, u); }
      check(s, problem);
    }
  }
}
export const applySteps = (d: Y.Doc, steps: (MembershipStep | string)[]) => {
  const checked = steps.map((s) => { if (typeof s === "string") throw new Error(s); return s; });
  const plan = orderMembership(d, checked);
  if (typeof plan === "string") throw new Error(plan);
  applyMembership(d, plan, U);
};
export const recorder = (doc: Y.Doc): unknown[] => {
  const seen: unknown[] = [];
  doc.on("afterTransaction", (t: Y.Transaction) => { if (t.changed.size) seen.push(t.origin); });
  return seen;
};
export const arts = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("artboards");
export const secs = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("sections");
export const art = <T = Record<string, any>>(d: Y.Doc, id: string) => get<T>(d, "artboards", id);
export const detached = (d: Y.Doc) => ops.listItemNodes(d).filter((n) => n.detachedFrom);
export const placeImg = (doc: Y.Doc, id = "img", x = 0, y = 0, origin: OpOrigin = U, extra: Record<string, unknown> = {}) =>
  ops.placeItem(doc, { itemId: id, itemKind: "image", x, y, ...extra } as never, origin);
export const placeKit = (doc: Y.Doc, parts = ["palette", "prompt", "typefaces[0]", "assets[0]", "assets[1]"], origin: OpOrigin = U) =>
  ops.placeItem(doc, {
    itemId: "refero-style-linear", itemKind: "design-kit", x: 0, y: 0,
    cache: { title: "Linear", cover: "/media/library/packets/refero-styles/linear/cover.png", width: 1600, height: 1000, colors: ["#5e6ad2"] },
    parts,
  }, origin);
export const imgItem = (id: string, path = `${id}/r.png`, w = 2048, h = 1152): LayerSourceItem => ({
  id, kind: "image", title: id,
  cover: { media: { root: "store", path }, width: w, height: h },
  payload: { media: { root: "store", path }, width: w, height: h },
});
export const boardFrame = (d: Y.Doc, x = 0) => createFrame(d, { makeType: "board" as never, presetId: "board-free", x, y: 0 }, U);
export const fillTexts = (doc: Y.Doc, frameId: string, n: number, origin: OpOrigin = U) => {
  doc.transact(() => { for (let i = 0; i < n; i++) addText(doc, { frameId, text: `t${i}`, width: 10, height: 10 }, origin); }, origin);
};
