import { createCanvasDoc } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { handlers as H } from "../src/maker/site";
import { recordSeen } from "../src/seen";
import { MAKE_D as MAKE, makeTestCtx, siteMake, siteState, siteVersion } from "./helpers";

const REFS = Array.from({ length: 12 }, (_, i) => `ref_${i}`);
const pageOf = (ids: readonly string[]) => ({ title: "Drop", pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "hero", html: `<section><p>stash:not_a_picture</p>${ids.map((id) => `<img src="stash:${id}#cover" alt="x">`).join("")}</section>` }] }] }) as never;
function ctxOf(references?: readonly string[]) {
  const { ctx } = makeTestCtx({ canvas: createCanvasDoc(), routes: { "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ rev: 1 }), version: siteVersion(1) }] } });
  Object.assign(ctx.config, { references });
  return ctx;
}

describe("build_site from the canvas's references", () => {
  it("refuses once, before anything is made, when they were not looked at or not used", async () => {
    const ctx = ctxOf(REFS);
    recordSeen(ctx, REFS.slice(0, 2));
    await expect(H.build_site(ctx, pageOf(["old_1", "old_2", "ref_0"]))).rejects.toThrow(/12 references for this page, and you looked at 2 of them, and 2 of the 3 library items.*Nothing was built/s);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    await expect(H.build_site(ctx, pageOf(["old_1", "old_2"]))).resolves.toBeTruthy();
  });
  it("builds when a spread was seen and the pictures come from the canvas, or the page has none", async () => {
    for (const ids of [["ref_1", "ref_2", "old_1"], []]) {
      const ctx = ctxOf(REFS); recordSeen(ctx, REFS.slice(0, 6));
      await expect(H.build_site(ctx, pageOf(ids))).resolves.toBeTruthy();
    }
  });
  it("applies only to a run given enough references, with calls left to act on it", async () => {
    for (const refs of [undefined, REFS.slice(0, 3)]) await expect(H.build_site(ctxOf(refs), pageOf(["old_1"]))).resolves.toBeTruthy();
    const late = ctxOf(REFS); late.budget.callsLeft = 3;
    await expect(H.build_site(late, pageOf(["old_1"]))).resolves.toBeTruthy();
  });
  it("never asks for a look that is no longer possible", async () => {
    const ctx = ctxOf(REFS); ctx.budget.views = 8;
    const refusal = await H.build_site(ctx, pageOf(["old_1"])).then(() => "", (e: Error) => e.message);
    expect(refusal).toContain("1 of the 1 library items"); expect(refusal).not.toMatch(/view_items|you looked at/);
  });
  it("reads the list the chat hands over", () => {
    const env = { STASH_API: "http://127.0.0.1:1/api", STASH_SYNC: "ws://127.0.0.1:1", STASH_AGENT_NAME: "chat", STASH_AGENT_RUN: "r", STASH_AGENT_SCOPE: '{"type":"library"}', STASH_AGENT_CONTEXT: '{"surface":"library","selectedNodeIds":[],"itemIds":[]}' };
    expect(readConfig({ ...env, STASH_AGENT_REFERENCES: '["a","b",3]' }).references).toEqual(["a", "b"]);
    expect(readConfig({ ...env, STASH_AGENT_REFERENCES: "nope" }).references).toEqual([]);
  });
});
