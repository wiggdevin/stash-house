// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addLayer, addSwatch, addText, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { ItemsPageSchema, MakeResponseSchema, MakesResponseSchema, type Make } from "@stash/schema";
import { BASE, PNG, cleanupTempStore, firstLibraryImage, initTempStore, mctx, pctx, send, unsnap } from "./helpers";

const dir = initTempStore("stash-makes-");
const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
      const id = name.replace(/^workspace:personal:project:/, "");
      if (id === "down") throw new real.CanvasPeerError("the sync server did not answer");
      if (!docs.has(id)) docs.set(id, createCanvasDoc());
      return fn(docs.get(id)!);
    },
  };
});
const renders: { url: string; width: number; height: number; format: string; scale?: number; javaScript?: boolean }[] = [];
const mode = { real: false };
vi.mock("@stash/maker/export", async (orig) => {
  const real = await orig<typeof import("@stash/maker/export")>();
  return {
    ...real,
    renderPage: async (req: Parameters<typeof real.renderPage>[0], deps?: Parameters<typeof real.renderPage>[1]) =>
      mode.real ? real.renderPage(req, deps) : (renders.push({ ...req, url: unsnap(req.url) }), { bytes: PNG, contentType: "image/png", blocked: [] }),
  };
});

const { getLibrary, getStore, MakeStore } = await import("@stash/data");
const makesRoute = await import("@/app/api/makes/route");
const makeRoute = await import("@/app/api/makes/[makeId]/route");
const exportRoute = await import("@/app/api/makes/[makeId]/export/route");
const saveRoute = await import("@/app/api/makes/[makeId]/save/route");
const pageRoute = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const fontRoute = await import("@/app/export/font/[file]/route");
const items = await import("@/app/api/items/route");
const saves = await import("@/app/api/saves/route");

const create = (body: unknown) => makesRoute.POST(send("/api/makes", "POST", body));
let frameId = "", imageItem = { id: "", path: "" };

beforeAll(() => {
  const img = firstLibraryImage(getLibrary().summaries());
  imageItem = { id: img.id, path: img.path };
  const doc = createCanvasDoc();
  fixtureScope("cv1", "down");
  docs.set("cv1", doc);
  frameId = createFrame(doc, { makeType: "ad", width: 600, height: 400, x: 0, y: 0, name: "Spring ad", background: "#F4EFE6" }, "local-user");
  addLayer(doc, { frameId, width: 600, height: 300, itemId: img.id, itemKind: "image", media: img.media, mediaKind: "image", role: "background" }, "local-user");
  addText(doc, { frameId, x: 40, y: 320, width: 520, height: 60, text: "Spring <sale>" }, "local-user");
  addSwatch(doc, { frameId, x: 540, y: 20, width: 40, height: 40, hex: "#C2410C" }, "local-user");
});
afterAll(() => cleanupTempStore(() => getStore(fixtureScope()).close(), dir));

describe("makes CRUD, export page, and save-back", () => {
  it("handles CRUD, filtering, renaming, deleting drafts with files, and static export/font pages", async () => {
    const res = await create({ canvasId: "cv1", frameId, makeType: "ad", title: "Spring ad" });
    const make = MakeResponseSchema.parse(await res.json()).make;
    expect([res.status, make.status, make.rev]).toEqual([201, "draft", 0]);
    const again = await create({ canvasId: "cv1", frameId, makeType: "ad", title: "Other" });
    expect([again.status, MakeResponseSchema.parse(await again.json()).make.id]).toEqual([200, make.id]);
    expect([(await create({ canvasId: "cv1", frameId, makeType: "clip", title: "x" })).status, (await create({ canvasId: "bad id!", frameId, makeType: "ad", title: "x" })).status]).toEqual([409, 400]);

    expect(MakesResponseSchema.parse(await (await makesRoute.GET(send("/api/makes?canvasId=cv1&status=draft", "GET"))).json()).makes.map((m) => m.id)).toEqual([make.id]);
    expect([MakesResponseSchema.parse(await (await makesRoute.GET(send("/api/makes?status=saved", "GET"))).json()).makes, (await makesRoute.GET(send("/api/makes?status=nope", "GET"))).status]).toEqual([[], 400]);
    expect(MakeResponseSchema.parse(await (await makeRoute.GET(send(`/api/makes/${make.id}`, "GET"), mctx(make.id))).json()).make.title).toBe("Spring ad");
    expect(MakeResponseSchema.parse(await (await makeRoute.PATCH(send(`/api/makes/${make.id}`, "PATCH", { title: "  Spring ad v2 " }), mctx(make.id))).json()).make.title).toBe("Spring ad v2");
    expect([(await makeRoute.PATCH(send(`/api/makes/${make.id}`, "PATCH", { title: "" }), mctx(make.id))).status, (await makeRoute.GET(send("/api/makes/m_x", "GET"), mctx("m_x"))).status, (await makeRoute.GET(send("/api/makes/m", "GET"), mctx(`m_${"0".repeat(32)}`))).status]).toEqual([400, 404, 404]);

    const other = createFrame(docs.get("cv1")!, { makeType: "ad", width: 100, height: 100, x: 2000, y: 0 }, "local-user");
    const tmp = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: other, makeType: "ad", title: "Tmp" })).json()).make;
    await exportRoute.POST(send(`/api/makes/${tmp.id}/export`, "POST", { format: "png" }), mctx(tmp.id));
    const folder = join(dir, "store", "workspaces", "personal", "makes", tmp.id);
    expect([existsSync(folder), (await makeRoute.DELETE(send(`/api/makes/${tmp.id}`, "DELETE"), mctx(tmp.id))).status, existsSync(folder), (await makeRoute.DELETE(send(`/api/makes/${tmp.id}`, "DELETE"), mctx(tmp.id))).status]).toEqual([true, 200, false, 404]);

    const page = await pageRoute.GET(send(`/export/frame/cv1/${frameId}`, "GET"), pctx("cv1", frameId));
    const html = await page.text();
    expect([page.status, page.headers.get("content-type")?.includes("text/html"), page.headers.get("content-security-policy")?.includes("default-src 'none'"), html.includes("Spring &lt;sale&gt;"), html.includes("background:#F4EFE6"), html.includes("/media/library/"), /<script/i.test(html)]).toEqual([200, true, true, true, true, true, false]);
    expect([(await pageRoute.GET(send("/export/frame/cv1/nope", "GET"), pctx("cv1", "nope"))).status, (await pageRoute.GET(send("/x", "GET"), pctx("bad id", frameId))).status, (await pageRoute.GET(send("/x", "GET"), pctx("down", frameId))).status]).toEqual([404, 404, 503]);

    const font = await fontRoute.GET(send("/export/font/inter-latin.woff2", "GET"), { params: Promise.resolve({ file: "inter-latin.woff2" }) });
    expect([font.status, font.headers.get("content-type"), Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString("latin1"), (await fontRoute.GET(send("/x", "GET"), { params: Promise.resolve({ file: "../../package.json" }) })).status]).toEqual([200, "font/woff2", "wOF2", 404]);
  });

  it("exports PNG/JPG, handles remote origin and 400/503, saves to Made + boards, and enforces invariants", async () => {
    const make = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId, makeType: "ad", title: "Spring ad" })).json()).make;
    renders.length = 0;
    const res = await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "png", scale: 2 }), mctx(make.id));
    const body = (await res.json()) as { make: Make; output: Make["outputs"][number]; url: string };
    expect([res.status, renders[0], body.output, getFrame(docs.get("cv1")!, frameId)!.makeId]).toEqual([
      201, expect.objectContaining({ url: `${BASE}/export/frame/cv1/${frameId}`, width: 600, height: 400, format: "png", scale: 2, javaScript: false }),
      expect.objectContaining({ kind: "png", width: 1200, height: 800, bytes: PNG.byteLength, rev: 1 }), make.id,
    ]);
    expect(readFileSync(join(dir, "store", "workspaces", "personal", (body.output.media as { path: string }).path))).toEqual(PNG);
    expect((((await (await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "jpg", quality: 80 }), mctx(make.id))).json()) as { make: Make }).make.outputs.map((o) => o.kind))).toEqual(["png", "jpg"]);

    const host = "team-host.example:5692", origin = "https://" + host;
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", origin); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "team-host.example:5693"); vi.stubEnv("STASH_WEB_PORT", "5694");
    try {
      renders.length = 0;
      const r = await exportRoute.POST(new Request(origin + `/api/makes/${make.id}/export`, { method: "POST", headers: { host, origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ format: "png" }) }), mctx(make.id));
      expect([r.status, renders[0]?.url, /^\/media\/store\/makes\//.test((await r.json()).url)]).toEqual([201, `http://127.0.0.1:5694/export/frame/cv1/${frameId}`, true]);
    } finally { vi.unstubAllEnvs(); }

    expect([(await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "gif" }), mctx(make.id))).status, (await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "png", scale: 3 }), mctx(make.id))).status]).toEqual([400, 400]);
    const empty = mkdtempSync(join(tmpdir(), "stash-no-browsers-")), savedEnv = { b: process.env.PLAYWRIGHT_BROWSERS_PATH, c: process.env.STASH_CHROMIUM_PATH };
    process.env.PLAYWRIGHT_BROWSERS_PATH = empty; delete process.env.STASH_CHROMIUM_PATH; mode.real = true;
    try {
      const r503 = await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "png" }), mctx(make.id));
      expect([r503.status, /Chromium/.test(((await r503.json()) as { error: string }).error)]).toEqual([503, true]);
    } finally {
      mode.real = false;
      if (savedEnv.b === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH; else process.env.PLAYWRIGHT_BROWSERS_PATH = savedEnv.b;
      if (savedEnv.c !== undefined) process.env.STASH_CHROMIUM_PATH = savedEnv.c;
      rmSync(empty, { recursive: true, force: true });
    }

    const board = getStore(fixtureScope()).createBoard({ title: "Ads" });
    expect([(await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { boardIds: ["made"] }), mctx(make.id))).status, (await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { boardIds: ["b_missing"] }), mctx(make.id))).status]).toEqual([400, 400]);
    const sv = await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { title: "Spring ad final", boardIds: [board.id] }), mctx(make.id));
    const { make: saved, item } = (await sv.json()) as { make: Make; item: { id: string; colors: string[]; provenance: { madeFrom: unknown[] } } };
    expect([sv.status, saved.status, saved.itemId]).toEqual([201, "saved", item.id]);
    expect(item.colors).toEqual(expect.arrayContaining(["#f4efe6", "#c2410c"]));
    expect(item.provenance.madeFrom).toContainEqual({ itemId: imageItem.id, part: null, role: "background" });
    expect(ItemsPageSchema.parse(await (await items.GET(send("/api/items?board=made", "GET"))).json()).items.map((i) => i.id)).toContain(item.id);
    const again = await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { boardIds: [board.id] }), mctx(make.id));
    expect([((await again.json()) as { item: { id: string } }).item.id, getStore(fixtureScope()).listSaves(board.id).length, (await makeRoute.DELETE(send(`/api/makes/${make.id}`, "DELETE"), mctx(make.id))).status]).toEqual([item.id, 1, 409]);
    getStore(fixtureScope()).deleteItem(item.id);
    expect((await makeRoute.DELETE(send(`/api/makes/${make.id}`, "DELETE"), mctx(make.id))).status).toBe(200);

    const doc = docs.get("cv1")!, ms = new MakeStore(getStore(fixtureScope()));
    const sf = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 9000, y: 0 }, "local-user");
    const sm = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: sf, makeType: "ad", title: "Stale" })).json()).make;
    ms.update(sm.id, { itemId: imageItem.id });
    expect([(await saveRoute.POST(send(`/api/makes/${sm.id}/save`, "POST", {}), mctx(sm.id))).status, getStore(fixtureScope()).getItem(imageItem.id)]).toEqual([409, null]);

    const cf = createFrame(doc, { makeType: "clip", width: 1080, height: 1920, x: 5000, y: 0 }, "local-user");
    const clip = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: cf, makeType: "clip", title: "Clip" })).json()).make;
    expect((await saveRoute.POST(send(`/api/makes/${clip.id}/save`, "POST", {}), mctx(clip.id))).status).toBe(409);
    ms.update(clip.id, {}, { bumpRev: true });
    ms.addOutput(clip.id, { kind: "mp4", media: { root: "store", path: `makes/${clip.id}/clip.mp4` }, width: 1080, height: 1920, bytes: 10 });
    const okClip = await saveRoute.POST(send(`/api/makes/${clip.id}/save`, "POST", {}), mctx(clip.id));
    expect([okClip.status, ((await okClip.json()) as { item: { kind: string } }).item.kind]).toEqual([201, "video"]);
    const siteF = createFrame(doc, { makeType: "site", width: 1440, height: 900, x: 9000, y: 0 }, "local-user");
    const site = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: siteF, makeType: "site", title: "Site" })).json()).make;
    expect([(await saveRoute.POST(send(`/api/makes/${site.id}/save`, "POST", {}), mctx(site.id))).status, (await saves.POST(send("/api/saves", "POST", { boardId: "made", itemIds: [imageItem.id] }))).status]).toEqual([409, 409]);
  });
});
