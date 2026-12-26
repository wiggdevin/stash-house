// @vitest-environment node
// A made picture that is not in the library yet (a draft) is saved to it when a site is built with it: the canvas holds
// only the site's frame, so the sync server never sees the picture. Real store, real media, real site build.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-drafts"), CANVAS = "c_drafts";
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
vi.stubEnv("STASH_DATA_HOME", join(dir, "library"));
const { buildUserItem, getStore, MakeStore, saveUpload } = await import("@stash/data");
const { solidPng } = await import("@/agent-server/providers/mock");
const { buildSiteRev } = await import("@/maker/site/service");
afterAll(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const scope = fixtureScope(CANVAS), store = () => getStore(scope);
function draft(title: string, shade: number): string {
  const { path } = saveUpload(new Uint8Array(solidPng(64, 48, [shade, 90, 160])), store());
  const item = buildUserItem({ kind: "image", title, payload: { media: { root: "store", path }, width: 64, height: 48 } } as never);
  return store().putItem({ ...item, provenance: { ...item.provenance, generation: {
    jobId: `g_${"0".repeat(29)}${shade}`, mode: "generate", provider: "mock", model: "test", prompt: title, sourceItemIds: [], canvasId: null, draft: true,
  } } } as never).id;
}
const site = (html: string) => ({ title: "Chairs", lang: "en", mode: "static", palette: ["#0b0b0b", "#f4f4f4"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }] });

it("saves the pictures a site is built with to the library, and no others", { timeout: 60_000 }, async () => {
  const hero = draft("Hero", 100); draft("Unused", 200);
  const { id } = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: "f1", makeType: "site", title: "Chairs" });
  await buildSiteRev(scope, id, site(`<section><h1>Chairs</h1></section>`) as never, { expectRev: 0, deps: { defaultFontFile: null } as never });
  expect(store().listItems()).toEqual([]);
  await buildSiteRev(scope, id, site(`<section><h1>Chairs</h1><img src="stash:${hero}" alt="A chair"></section>`) as never, { expectRev: 1, deps: { defaultFontFile: null } as never });
  expect(store().listItems().map((i) => i.title)).toEqual(["Hero"]);
});
