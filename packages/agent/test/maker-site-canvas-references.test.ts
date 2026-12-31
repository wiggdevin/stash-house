import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { describe, expect, it } from "vitest";
import type { Doc, Map as YMap } from "yjs";
import { handlers as H } from "../src/maker/site";
import { recordSeen } from "../src/seen";
import { MAKE_D as MAKE, makeTestCtx, siteMake, siteState, siteVersion } from "./helpers";

const REFS = Array.from({ length: 12 }, (_, i) => `ref_${i}`);
const pageOf = (ids: readonly string[]) => ({ title: "Drop", pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "hero", html: `<section>${ids.map((id) => `<img src="stash:${id}#cover" alt="x">`).join("")}</section>` }] }] }) as never;
function canvasOf(ids: readonly string[]): Doc {
  const doc = createCanvasDoc();
  ids.forEach((itemId, i) => ops.placeItem(doc, { itemId, itemKind: "image", x: i * 300, y: 0, cache: { title: itemId, coverUrl: null, aspect: 1 } } as never, LOCAL));
  return doc;
}
const ctxOf = (canvas: Doc, extra: object = {}) => makeTestCtx({ canvas, ...extra, routes: { "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ rev: 1 }), version: siteVersion(1) }] } }).ctx;

describe("build_site on a canvas of the user's references", () => {
  it("refuses once, before anything is made, when they were not looked at or not used", async () => {
    const doc = canvasOf(REFS), ctx = ctxOf(doc);
    recordSeen(ctx, REFS.slice(0, 2));
    await expect(H.build_site(ctx, pageOf(["old_1", "old_2", "ref_0"]))).rejects.toThrow(/12 references on this canvas, and you looked at 2 of them, and 2 of the 3 library items on this page are not among them.*Nothing was built/s);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    await expect(H.build_site(ctx, pageOf(["old_1", "old_2"]))).resolves.toBeTruthy();
  });
  it("builds when a spread was seen and the pictures come from the canvas, or the page has none", async () => {
    for (const ids of [["ref_1", "ref_2", "old_1"], []]) {
      const ctx = ctxOf(canvasOf(REFS)); recordSeen(ctx, REFS.slice(0, 6));
      await expect(H.build_site(ctx, pageOf(ids))).resolves.toBeTruthy();
    }
  });
  it("does not apply to a near-empty canvas or to cards an agent placed", async () => {
    await expect(H.build_site(ctxOf(canvasOf(REFS.slice(0, 3))), pageOf(["old_1"]))).resolves.toBeTruthy();
    const byAgent = canvasOf(REFS);
    byAgent.transact(() => { for (const n of ops.listItemNodes(byAgent)) (byAgent.getMap("artboards").get(n.id) as YMap<unknown>).set("createdBy", "agent:chat"); });
    await expect(H.build_site(ctxOf(byAgent), pageOf(["old_1"]))).resolves.toBeTruthy();
  });
});
