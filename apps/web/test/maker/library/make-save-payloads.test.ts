// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Save-back of brand kits (design-kit + DESIGN.md/tokens.css links), sites (site-template with page shots) and clip
 * sources (integrator, phase 4). Temp user store, real read-only data home, fake Chromium and in-memory canvas.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, setFrameMake, setLocked, showSitePages } from "@stash/doc";
import { MakeResponseSchema, MADE_BOARD_ID } from "@stash/schema";
import { layoutKit } from "@/maker/brand/use-brand-kit";

const dir = mkdtempSync(join(tmpdir(), "stash-save-payloads-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
      const canvasId=name.replace(/^workspace:personal:project:/,"");
      if (!docs.has(canvasId)) docs.set(canvasId, createCanvasDoc());
      return fn(docs.get(canvasId)!);
    },
  };
});
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const renders: string[] = [];
vi.mock("@stash/maker/export", async (orig) => {
  const real = await orig<typeof import("@stash/maker/export")>();
  return { ...real, renderPage: async (req: { url: string }) => (renders.push(req.url), { bytes: PNG, contentType: "image/png", blocked: [] }) };
});

const { getStore, MakeStore, addMakeVersion, makePath, workspaceMediaPath } = await import("@stash/data");
const { dropOldPoster } = await import("@/library/server/export/make-save");
const { deriveBrandKit } = await import("@stash/maker/brand");
const makesRoute = await import("@/app/api/makes/route");
const saveRoute = await import("@/app/api/makes/[makeId]/save/route");
const items = await import("@/app/api/items/route");

const base = "http://127.0.0.1:5342";
const post = (path: string, body: unknown) => new Request(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const mctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);

async function make(makeType: "brand-kit" | "site" | "clip", x: number) {
  const frameId = createFrame(doc, { makeType, width: 1440, height: 900, x, y: 0 }, "local-user");
  return MakeResponseSchema.parse(await (await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId, makeType, title: makeType }))).json()).make;
}
const save = (id: string) => saveRoute.POST(post(`/api/makes/${id}/save`, {}), mctx(id));

afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("save-back payloads", () => {
  it("brand kit: 409 before a kit, then a design-kit item with DESIGN.md and tokens.css on the Made board", async () => {
    const m = await make("brand-kit", 0);
    expect((await save(m.id)).status).toBe(409);
    const { spec, madeFrom } = deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d"] });
    new MakeStore(getStore(fixtureScope())).update(m.id, { spec, madeFrom: [{ itemId: "savee-x", part: null, role: "reference" }, ...madeFrom] }, { bumpRev: true });
    const res = await save(m.id);
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: { id: string; kind: string; links: { label: string; url: string }[]; payload: { variant: string; tokens: unknown[] }; provenance: { madeFrom: unknown[] } } };
    expect(item.kind).toBe("design-kit");
    expect(item.payload.variant).toBe("collection");
    expect(item.payload.tokens.length).toBeGreaterThan(3);
    expect(item.links.map((l) => l.label)).toEqual(["DESIGN.md", "tokens.css"]);
    expect(item.provenance.madeFrom).toContainEqual({ itemId: "savee-x", part: null, role: "reference" });
    const md = new MakeStore(getStore(fixtureScope())).get(m.id)!.outputs.find((o) => o.kind === "design-md")!;
    const abs = md.media.root === "store" ? join(workspaceMediaPath(fixtureScope()), md.media.path) : null;
    expect(abs && existsSync(abs) && readFileSync(abs, "utf8")).toContain("Dune");
    const made = (await (await items.GET(new Request(`${base}/api/items?board=${MADE_BOARD_ID}`))).json()) as { items: { id: string }[] };
    expect(made.items.map((i) => i.id)).toContain(item.id);
  });

  it("brand kit: a locked swatch that kept its old colour does not block the save (review M1 W1)", async () => {
    const m = await make("brand-kit", 4500);
    const makes = new MakeStore(getStore(fixtureScope()));
    const { spec } = deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d"] });
    makes.update(m.id, { spec }, { bumpRev: true });
    layoutKit(doc, m.frameId, spec);
    const first = frameChildren(doc, m.frameId).find((node) => node.name === "brand.swatch.0")!;
    setLocked(doc, [first.id], true, LOCAL);
    const updated = { ...spec, palette: spec.palette.slice(0, 2).map((swatch, i) => i === 0 ? { ...swatch, hex: "#ff0055" } : swatch) };
    makes.update(m.id, { spec: updated }, { bumpRev: true });
    layoutKit(doc, m.frameId, updated);
    const kept = frameChildren(doc, m.frameId).find((node) => node.name === "brand.swatch.0") as { hex?: string };
    expect(kept.hex?.toLowerCase()).toBe(spec.palette[0]!.hex.toLowerCase());

    expect((await save(m.id)).status).toBe(201);
  });

  it("a re-save removes only the per-save poster the item used before (review M1 W2)", () => {
    const scope = fixtureScope();
    const id = "m_" + "a".repeat(32);
    const file = (rel: string) => {
      const at = makePath(id, rel, scope);
      mkdirSync(dirname(at.abs), { recursive: true });
      writeFileSync(at.abs, "jpg");
      return at;
    };
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const old = file(`clip/clip-r1-poster-${uuid}.jpg`);
    const fixed = file("clip/clip-r1-poster.jpg");
    const item = (path: string) => ({ payload: { poster: { root: "store", path } } }) as never;

    dropOldPoster(scope, id, old.mediaPath, item(old.mediaPath));
    expect(existsSync(old.abs)).toBe(true);
    dropOldPoster(scope, id, fixed.mediaPath, item("makes/x/new.jpg"));
    expect(existsSync(fixed.abs)).toBe(true);
    dropOldPoster(scope, "m_" + "b".repeat(32), old.mediaPath, item("makes/x/new.jpg"));
    expect(existsSync(old.abs)).toBe(true);
    dropOldPoster(scope, id, old.mediaPath, item("makes/x/new.jpg"));
    expect(existsSync(old.abs)).toBe(false);
  });

  it("brand kit: refuses a cover whose swatch differs from the persisted kit", async () => {
    const m = await make("brand-kit", 1500);
    const makes = new MakeStore(getStore(fixtureScope()));
    const { spec } = deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d"] });
    const updated = { ...spec, palette: spec.palette.map((swatch, i) => i === 0 ? { ...swatch, hex: "#ff0055" } : swatch) };
    const before = makes.update(m.id, { spec }, { bumpRev: true });
    layoutKit(doc, m.frameId, updated);

    const response = await save(m.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Use Save to make before saving this kit to Made." });
    expect(makes.get(m.id)).toEqual(before);

    makes.update(m.id, { spec: updated }, { bumpRev: true });
    const saved = await save(m.id);
    expect(saved.status).toBe(201);
    const { make: linked, item } = await saved.json();
    expect(item.colors).toContain("#ff0055");
    expect(item.payload.tokens).toEqual(expect.arrayContaining([expect.objectContaining({ value: "#ff0055" })]));
    for (const output of linked.outputs.filter((output: { kind: string }) => output.kind === "design-md" || output.kind === "tokens-css")) {
      expect(readFileSync(workspaceMediaPath(fixtureScope(), output.media.path), "utf8")).toContain("#ff0055");
    }
  });

  it("site: 409 before a build, then a site-template item whose pages are preview screenshots", async () => {
    const m = await make("site", 3000);
    expect((await save(m.id)).status).toBe(409);
    const ms = new MakeStore(getStore(fixtureScope()));
    ms.update(m.id, { madeFrom: [{ itemId: "savee-y", part: null, role: "media" }] }, { bumpRev: true });
    addMakeVersion(getStore(fixtureScope()), m.id, 1, "build", { rev: 1, kind: "build", createdAt: new Date().toISOString(), note: "Built 2 pages", pages: [{ path: "/", title: "Home", file: "index.html" }, { path: "/about", title: "About", file: "about/index.html" }], bytes: 10, fromRev: null, warnings: [] });
    renders.length = 0;
    const res = await save(m.id);
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: { kind: string; cover: unknown; payload: { pages: { name: string }[] }; provenance: { madeFrom: unknown[] } } };
    expect(item.kind).toBe("site-template");
    expect(item.payload.pages.map((p) => p.name)).toEqual(["Home", "About"]);
    expect(item.cover).not.toBeNull();
    expect(renders).toEqual([`${base}/makes/site/${m.id}/1/index.html`, `${base}/makes/site/${m.id}/1/about/index.html`]);
    expect(item.provenance.madeFrom).toContainEqual({ itemId: "savee-y", part: null, role: "media" });
  });

  it("site: page views change nothing in Save to Made (S3a-2a decision 10)", async () => {
    const m = await make("site", 12000);
    if (getFrame(doc, m.frameId)?.makeId !== m.id) setFrameMake(doc, m.frameId, m.id, "local-user");
    const ms = new MakeStore(getStore(fixtureScope()));
    ms.update(m.id, { madeFrom: [{ itemId: "savee-v", part: null, role: "media" }] }, { bumpRev: true });
    addMakeVersion(getStore(fixtureScope()), m.id, 1, "build", { rev: 1, kind: "build", createdAt: new Date().toISOString(), note: "Built 3 pages", pages: [{ path: "/", title: "Home", file: "index.html" }, { path: "/programs", title: "Programs", file: "programs.html" }, { path: "/contact", title: "Contact", file: "contact.html" }], bytes: 10, fromRev: null, warnings: [] });
    type Saved = { item: { kind: string; payload: { pages: { name: string }[] }; colors: string[]; provenance: { madeFrom: unknown[]; sourceMeta: Record<string, unknown> } } };
    const pick = ({ item }: Saved) => ({ kind: item.kind, pages: item.payload.pages.map((p) => p.name), colors: item.colors, madeFrom: item.provenance.madeFrom, sourceMeta: item.provenance.sourceMeta });
    renders.length = 0;
    const before = (await save(m.id)) as Response;
    expect(before.status).toBe(201);
    const without = pick((await before.json()) as Saved);
    const rendersWithout = [...renders];

    const views = showSitePages(doc, m.frameId, [{ path: "index", title: "Home" }, { path: "programs", title: "Programs" }, { path: "contact", title: "Contact" }], "local-user");
    expect(views).toHaveLength(2);
    expect(listFrames(doc).filter((f) => f.makeId === m.id)).toHaveLength(3);
    renders.length = 0;
    const after = (await save(m.id)) as Response;
    expect(after.status).toBe(201);
    const withViews = pick((await after.json()) as Saved);
    expect(withViews).toEqual(without);
    expect(withViews.sourceMeta.frameId).toBe(m.frameId);
    expect(renders).toEqual(rendersWithout);
  });

  it("clip: the timeline's items and overlay fonts become madeFrom", async () => {
    const m = await make("clip", 6000);
    const timeline = {
      width: 1920, height: 1080, fps: 30, background: "#000000",
      segments: ["a", "b", "c"].map((id) => ({ id, itemId: `savee-${id}`, part: null, inS: 0, durationS: 2, fit: "cover", transition: "cut", muted: true })),
      overlays: [{ id: "o", text: "Hi", startS: 0, endS: 1, fontItemId: "font-z", fontSize: 40, color: "#ffffff", position: "center" }],
    };
    const ms = new MakeStore(getStore(fixtureScope()));
    ms.update(m.id, { spec: { timeline } }, { bumpRev: true });
    ms.addOutput(m.id, { kind: "mp4", media: { root: "store", path: `makes/${m.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const res = await save(m.id);
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: { provenance: { madeFrom: { itemId: string; role: string }[] } } };
    expect(item.provenance.madeFrom.map((s) => `${s.itemId}:${s.role}`)).toEqual(["savee-a:media", "savee-b:media", "savee-c:media", "font-z:font"]);
  });

  it("clip: a film rendered before the last edit is refused (audit #81)", async () => {
    const m = await make("clip", 7000);
    const ms = new MakeStore(getStore(fixtureScope()));
    ms.update(m.id, { spec: { timeline: { segments: [] } } }, { bumpRev: true });
    ms.addOutput(m.id, { kind: "mp4", media: { root: "store", path: `makes/${m.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
    ms.update(m.id, { spec: { timeline: { segments: [] } } }, { bumpRev: true });
    expect((await save(m.id)).status).toBe(409);
  });
});

describe("POST /api/makes refuses a page view (fix batch B1)", () => {
  it("a view frame gets no make of any type; an ordinary site frame still gets its draft", async () => {
    const owner = await make("site", 20000);
    setFrameMake(doc, owner.frameId, owner.id, "local-user");
    showSitePages(doc, owner.frameId, [{ path: "index", title: "Home" }, { path: "about", title: "About" }], "local-user");
    const view = listFrames(doc).find((f) => f.sitePage === "about" && f.makeId === owner.id)!;
    for (const makeType of ["site", "clip"] as const) {
      const res = await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId: view.id, makeType, title: "x" }));
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/page view/);
    }
    expect(new MakeStore(getStore(fixtureScope())).byFrame("cv", view.id)).toBeFalsy();
    const plain = await make("site", 30000);
    expect(plain.makeType).toBe("site");
  });
});

describe("sourceRights (audit 2026-12-09)", () => {
  it("counts a source that no longer resolves as reference only, so the save is not own work", async () => {
    const { sourceRights } = await import("@/library/server/export/make-save");
    const { makeRights } = await import("@stash/schema");
    const sources = sourceRights([{ itemId: "gone", part: null, role: "media" }], () => null);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.rights.commercialUse).toBe(false);
    expect(makeRights(sources, "2026-12-09").use).toBe("educational");
  });
});
