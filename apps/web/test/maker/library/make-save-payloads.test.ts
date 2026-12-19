// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, setFrameMake, setLocked, showSitePages } from "@stash/doc";
import { MakeResponseSchema, MADE_BOARD_ID, makeRights } from "@stash/schema";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { BASE, PNG, cleanupTempStore, initTempStore, mctx, post } from "./helpers";

const dir = initTempStore("stash-save-payloads-");
const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...(await orig<typeof import("@/agent-server/canvas-peer")>()),
  withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
    const id = name.replace(/^workspace:personal:project:/, "");
    if (!docs.has(id)) docs.set(id, createCanvasDoc());
    return fn(docs.get(id)!);
  },
}));
const renders: string[] = [];
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<typeof import("@stash/maker/export")>()),
  renderPage: async (req: { url: string }) => (renders.push(req.url), { bytes: PNG, contentType: "image/png", blocked: [] }),
}));

const { getStore, MakeStore, addMakeVersion, makePath, workspaceMediaPath } = await import("@stash/data");
const { dropOldPoster, sourceRights } = await import("@/library/server/export/make-save");
const { deriveBrandKit } = await import("@stash/maker/brand");
const makesRoute = await import("@/app/api/makes/route");
const saveRoute = await import("@/app/api/makes/[makeId]/save/route");
const items = await import("@/app/api/items/route");

const doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);
const ms = () => new MakeStore(getStore(fixtureScope()));
const make = async (makeType: "brand-kit" | "site" | "clip", x: number) => {
  const frameId = createFrame(doc, { makeType, width: 1440, height: 900, x, y: 0 }, LOCAL);
  return MakeResponseSchema.parse(await (await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId, makeType, title: makeType }))).json()).make;
};
const save = (id: string) => saveRoute.POST(post(`/api/makes/${id}/save`, {}), mctx(id));

afterAll(() => cleanupTempStore(() => getStore(fixtureScope()).close(), dir));

describe("save-back payloads, page-view guards, and helpers", () => {
  it("brand kit: saves DESIGN.md/tokens.css, guards unsaved swatches, and tolerates locked swatches", async () => {
    const m = await make("brand-kit", 0);
    expect((await save(m.id)).status).toBe(409);
    const { spec, madeFrom } = deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d"] });
    ms().update(m.id, { spec, madeFrom: [{ itemId: "savee-x", part: null, role: "reference" }, ...madeFrom] }, { bumpRev: true });
    const res = await save(m.id);
    const { item } = (await res.json()) as { item: { id: string; kind: string; links: { label: string }[]; payload: { variant: string; tokens: unknown[] }; provenance: { madeFrom: unknown[] } } };
    expect([res.status, item.kind, item.payload.variant, item.payload.tokens.length > 3, item.links.map((l) => l.label)]).toEqual([201, "design-kit", "collection", true, ["DESIGN.md", "tokens.css"]]);
    expect(item.provenance.madeFrom).toContainEqual({ itemId: "savee-x", part: null, role: "reference" });
    const md = ms().get(m.id)!.outputs.find((o) => o.kind === "design-md")!;
    expect(readFileSync(join(workspaceMediaPath(fixtureScope()), (md.media as { path: string }).path), "utf8")).toContain("Dune");
    expect(((await (await items.GET(new Request(`${BASE}/api/items?board=${MADE_BOARD_ID}`))).json()) as { items: { id: string }[] }).items.map((i) => i.id)).toContain(item.id);

    const m2 = await make("brand-kit", 1500), updated = { ...spec, palette: spec.palette.map((s, i) => (i === 0 ? { ...s, hex: "#ff0055" } : s)) };
    const before = ms().update(m2.id, { spec }, { bumpRev: true });
    layoutKit(doc, m2.frameId, updated);
    const bad = await save(m2.id);
    expect([bad.status, await bad.json(), ms().get(m2.id)]).toEqual([409, { error: "Use Save to make before saving this kit to Made." }, before]);
    ms().update(m2.id, { spec: updated }, { bumpRev: true });
    const ok = await save(m2.id), { make: linked, item: i2 } = await ok.json();
    expect([ok.status, i2.colors.includes("#ff0055")]).toEqual([201, true]);
    for (const o of linked.outputs.filter((x: { kind: string }) => x.kind === "design-md" || x.kind === "tokens-css")) {
      expect(readFileSync(workspaceMediaPath(fixtureScope(), o.media.path), "utf8")).toContain("#ff0055");
    }

    const m3 = await make("brand-kit", 4500);
    ms().update(m3.id, { spec }, { bumpRev: true });
    layoutKit(doc, m3.frameId, spec);
    setLocked(doc, [frameChildren(doc, m3.frameId).find((n) => n.name === "brand.swatch.0")!.id], true, LOCAL);
    const u3 = { ...spec, palette: spec.palette.slice(0, 2).map((s, i) => (i === 0 ? { ...s, hex: "#ff0055" } : s)) };
    ms().update(m3.id, { spec: u3 }, { bumpRev: true });
    layoutKit(doc, m3.frameId, u3);
    expect((await save(m3.id)).status).toBe(201);
  });

  it("site screenshots, page-view guards, clip madeFrom/staleness, dropOldPoster, and sourceRights", async () => {
    const m = await make("site", 3000);
    expect((await save(m.id)).status).toBe(409);
    if (getFrame(doc, m.frameId)?.makeId !== m.id) setFrameMake(doc, m.frameId, m.id, LOCAL);
    ms().update(m.id, { madeFrom: [{ itemId: "savee-y", part: null, role: "media" }] }, { bumpRev: true });
    const pages = [{ path: "/", title: "Home", file: "index.html" }, { path: "/about", title: "About", file: "about/index.html" }];
    addMakeVersion(getStore(fixtureScope()), m.id, 1, "build", { rev: 1, kind: "build", createdAt: new Date().toISOString(), note: "Built 2 pages", pages, bytes: 10, fromRev: null, warnings: [] });
    const expectedRenders = [`${BASE}/makes/site/${m.id}/1/index.html`, `${BASE}/makes/site/${m.id}/1/about/index.html`];
    renders.length = 0;
    const before = await save(m.id), bJson = await before.json();
    expect([before.status, bJson.item.kind, bJson.item.payload.pages.map((p: { name: string }) => p.name), renders]).toEqual([201, "site-template", ["Home", "About"], expectedRenders]);

    expect(showSitePages(doc, m.frameId, [{ path: "index", title: "Home" }, { path: "about", title: "About" }], LOCAL)).toHaveLength(1);
    renders.length = 0;
    const after = await save(m.id);
    expect([after.status, (await after.json()).item.provenance.sourceMeta.frameId, renders]).toEqual([201, m.frameId, expectedRenders]);
    const view = listFrames(doc).find((f) => f.sitePage === "about" && f.makeId === m.id)!;
    for (const makeType of ["site", "clip"] as const) {
      const r = await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId: view.id, makeType, title: "x" }));
      expect([r.status, /page view/.test(((await r.json()) as { error: string }).error)]).toEqual([409, true]);
    }
    expect(ms().byFrame("cv", view.id)).toBeFalsy();

    const cm = await make("clip", 6000);
    const tl = { width: 1920, height: 1080, fps: 30, background: "#000000", segments: ["a", "b", "c"].map((id) => ({ id, itemId: `savee-${id}`, part: null, inS: 0, durationS: 2, fit: "cover", transition: "cut", muted: true })), overlays: [{ id: "o", text: "Hi", startS: 0, endS: 1, fontItemId: "font-z", fontSize: 40, color: "#ffffff", position: "center" }] };
    ms().update(cm.id, { spec: { timeline: tl } }, { bumpRev: true });
    ms().addOutput(cm.id, { kind: "mp4", media: { root: "store", path: `makes/${cm.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const cRes = await save(cm.id);
    expect([cRes.status, ((await cRes.json()) as { item: { provenance: { madeFrom: { itemId: string; role: string }[] } } }).item.provenance.madeFrom.map((s) => `${s.itemId}:${s.role}`)]).toEqual([201, ["savee-a:media", "savee-b:media", "savee-c:media", "font-z:font"]]);
    ms().update(cm.id, { spec: { timeline: { segments: [] } } }, { bumpRev: true });
    expect((await save(cm.id)).status).toBe(409);

    const scope = fixtureScope(), id = "m_" + "a".repeat(32);
    const file = (rel: string) => { const at = makePath(id, rel, scope); mkdirSync(dirname(at.abs), { recursive: true }); writeFileSync(at.abs, "jpg"); return at; };
    const old = file("clip/clip-r1-poster-123e4567-e89b-42d3-a456-426614174000.jpg"), fixed = file("clip/clip-r1-poster.jpg");
    const itm = (path: string) => ({ payload: { poster: { root: "store", path } } }) as never;
    dropOldPoster(scope, id, old.mediaPath, itm(old.mediaPath));
    dropOldPoster(scope, id, fixed.mediaPath, itm("makes/x/new.jpg"));
    dropOldPoster(scope, "m_" + "b".repeat(32), old.mediaPath, itm("makes/x/new.jpg"));
    expect([existsSync(old.abs), existsSync(fixed.abs)]).toEqual([true, true]);
    dropOldPoster(scope, id, old.mediaPath, itm("makes/x/new.jpg"));
    expect(existsSync(old.abs)).toBe(false);

    const sources = sourceRights([{ itemId: "gone", part: null, role: "media" }], () => null);
    expect([sources.length, sources[0]!.rights.commercialUse, makeRights(sources, "2026-12-09").use]).toEqual([1, false, "educational"]);
  });
});
