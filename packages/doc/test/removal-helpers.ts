import * as Y from "yjs";
import { expect } from "vitest";
import {
  createCanvasDoc,
  parseNodeRemovalInverse,
  previewRestoreRemovedNodes,
  restoreRemovedNodes,
  type NodeRemovalInverse,
} from "../src/index.ts";
import { arts, secs, valid } from "./helpers.ts";

export const A = "agent:owner" as const;
export const B = "agent:other" as const;
export const S = "server" as const;
export const own = { ownerAutonomy: true } as const;
export const ALREADY = { status: "already-restored", restored: [], reparented: [] };

export const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (
  x !== null && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]]))
    : x
));
export const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
export const reload = (d: Y.Doc) => {
  const r = createCanvasDoc();
  Y.applyUpdate(r, Y.encodeStateAsUpdate(d));
  return r;
};
export const json = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
export const rawJson = (inv: NodeRemovalInverse) => JSON.parse(JSON.stringify(inv)) as NodeRemovalInverse;
export const updates = (d: Y.Doc) => {
  let n = 0;
  d.on("update", () => { n++; });
  return () => n;
};
export const codes = (r: { conflicts?: { code: string; id: string }[] }) =>
  (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
export const width = (d: Y.Doc, id: string) => secs(d).get(id)?.get("width") as number;
export const box = (d: Y.Doc, id: string) => {
  const s = secs(d).get(id)!.toJSON();
  return { left: s.left, top: s.top, width: s.width, height: s.height };
};

/** Preview and restore both refuse with these conflicts, and neither writes to the document. */
export function refusedWithoutWrites(
  doc: Y.Doc,
  inv: NodeRemovalInverse,
  want: string[],
  opts?: { contains?: boolean; checkSv?: boolean },
) {
  const before = nodesOf(doc);
  const beforeSv = opts?.checkSv ? Y.encodeStateVector(doc) : null;
  const n = updates(doc);
  const preview = previewRestoreRemovedNodes(doc, inv);
  const res = restoreRemovedNodes(doc, inv, S);
  expect([preview.status, res.status]).toEqual(["refused", "refused"]);
  const matcher = opts?.contains ? expect.arrayContaining(want) : [...want].sort();
  expect(codes(preview as never)).toEqual(matcher);
  expect(codes(res as never)).toEqual(matcher);
  expect(n()).toBe(0);
  expect(nodesOf(doc)).toBe(before);
  if (beforeSv) expect(Y.encodeStateVector(doc)).toEqual(beforeSv);
  return res;
}

/** Restores, then a repeat on the reloaded canvas writes nothing. */
export function restoresThenRepeats(doc: Y.Doc, inv: NodeRemovalInverse) {
  expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
  expect(valid(doc)).toBeNull();
  const again = reload(doc);
  const n = updates(again);
  expect(previewRestoreRemovedNodes(again, inv)).toEqual({ status: "already-restored" });
  expect(restoreRemovedNodes(again, inv, S)).toEqual(ALREADY);
  expect(n()).toBe(0);
}
