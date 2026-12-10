// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Makes CRUD, the export page, export and save-back against a temp user store and the REAL (read-only) data home.
 * The canvas peer runs on in-memory Y.Docs; Chromium is a fake launcher except for the 503 case, which runs the real
 * renderPage with an empty browser cache.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addLayer, addSwatch, addText, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { ItemsPageSchema, MakeResponseSchema, MakesResponseSchema, type Make } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-makes-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
      const canvasId=name.replace(/^workspace:personal:project:/,"");
      if (canvasId === "down") throw new real.CanvasPeerError("the sync server did not answer");
      if (!docs.has(canvasId)) docs.set(canvasId, createCanvasDoc());
      return fn(docs.get(canvasId)!);
    },
  };
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const renders: { url: string; width: number; height: number; format: string; scale?: number; javaScript?: boolean }[] = [];
const mode = { real: false };
// The held-snapshot token (verify R1) differs per export; its use is proven in snapshot-provenance-r1.test.ts.
const unsnap = (url: string) => url.replace(/[?&]snap=[0-9a-f]+$/, "");
vi.mock("@stash/maker/export", async (orig) => {
  const real = await orig<typeof import("@stash/maker/export")>();
  return {
    ...real,
    renderPage: async (req: Parameters<typeof real.renderPage>[0], deps?: Parameters<typeof real.renderPage>[1]) => {
      if (mode.real) return real.renderPage(req, deps);
      renders.push({ ...req, url: unsnap(req.url) });
      return { bytes: PNG, contentType: "image/png", blocked: [] };
    },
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

const base = "http://127.0.0.1:5342";
const send = (path: string, method: string, body?: unknown) =>
  new Request(base + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const mctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });

let frameId = "";
let imageItem = { id: "", path: "" };

beforeAll(() => {
  const img = getLibrary()
    .summaries()
    .find((s) => s.kind === "image" && s.cover?.media.root === "library");
  if (!img || img.cover?.media.root !== "library") throw new Error("the data home has no local image item");
  imageItem = { id: img.id, path: img.cover.media.path };
  const doc = createCanvasDoc();
  fixtureScope("cv1","down");
  docs.set("cv1", doc);
  frameId = createFrame(doc, { makeType: "ad", width: 600, height: 400, x: 0, y: 0, name: "Spring ad", background: "#F4EFE6" }, "local-user");
  addLayer(doc, { frameId, width: 600, height: 300, itemId: img.id, itemKind: "image", media: img.cover.media, mediaKind: "image", role: "background" }, "local-user");
  addText(doc, { frameId, x: 40, y: 320, width: 520, height: 60, text: "Spring <sale>" }, "local-user");
  addSwatch(doc, { frameId, x: 540, y: 20, width: 40, height: 40, hex: "#C2410C" }, "local-user");
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

async function create(body: unknown) {
  return makesRoute.POST(send("/api/makes", "POST", body));
}

describe("makes CRUD", () => {
  let make: Make;
  it("creates once (201) then returns the same make (200); a type clash is 409", async () => {
    const res = await create({ canvasId: "cv1", frameId, makeType: "ad", title: "Spring ad" });
    expect(res.status).toBe(201);
    make = MakeResponseSchema.parse(await res.json()).make;
    expect(make).toMatchObject({ canvasId: "cv1", frameId, status: "draft", rev: 0 });
    const again = await create({ canvasId: "cv1", frameId, makeType: "ad", title: "Other" });
    expect(again.status).toBe(200);
    expect(MakeResponseSchema.parse(await again.json()).make.id).toBe(make.id);
    expect((await create({ canvasId: "cv1", frameId, makeType: "clip", title: "x" })).status).toBe(409);
    expect((await create({ canvasId: "bad id!", frameId, makeType: "ad", title: "x" })).status).toBe(400);
  });

  it("lists with filters, gets, renames; unknown ids are 404", async () => {
    const list = MakesResponseSchema.parse(await (await makesRoute.GET(send("/api/makes?canvasId=cv1&status=draft", "GET"))).json());
    expect(list.makes.map((m) => m.id)).toEqual([make.id]);
    expect(MakesResponseSchema.parse(await (await makesRoute.GET(send("/api/makes?status=saved", "GET"))).json()).makes).toEqual([]);
    expect((await makesRoute.GET(send("/api/makes?status=nope", "GET"))).status).toBe(400);
    const got = await makeRoute.GET(send(`/api/makes/${make.id}`, "GET"), mctx(make.id));
    expect(MakeResponseSchema.parse(await got.json()).make.title).toBe("Spring ad");
    const renamed = await makeRoute.PATCH(send(`/api/makes/${make.id}`, "PATCH", { title: "  Spring ad v2 " }), mctx(make.id));
    expect(MakeResponseSchema.parse(await renamed.json()).make.title).toBe("Spring ad v2");
    expect((await makeRoute.PATCH(send(`/api/makes/${make.id}`, "PATCH", { title: "" }), mctx(make.id))).status).toBe(400);
    expect((await makeRoute.GET(send("/api/makes/m_x", "GET"), mctx("m_x"))).status).toBe(404);
    expect((await makeRoute.GET(send("/api/makes/m", "GET"), mctx(`m_${"0".repeat(32)}`))).status).toBe(404);
  });

  it("deletes a draft and its files", async () => {
    const doc = docs.get("cv1")!;
    const other = createFrame(doc, { makeType: "ad", width: 100, height: 100, x: 2000, y: 0 }, "local-user");
    const m = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: other, makeType: "ad", title: "Tmp" })).json()).make;
    await exportRoute.POST(send(`/api/makes/${m.id}/export`, "POST", { format: "png" }), mctx(m.id));
    const folder = join(dir, "store", "workspaces", "personal", "makes", m.id);
    expect(existsSync(folder)).toBe(true);
    expect((await makeRoute.DELETE(send(`/api/makes/${m.id}`, "DELETE"), mctx(m.id))).status).toBe(200);
    expect(existsSync(folder)).toBe(false);
    expect((await makeRoute.DELETE(send(`/api/makes/${m.id}`, "DELETE"), mctx(m.id))).status).toBe(404);
  });
});

describe("export page", () => {
  const pctx = (canvasId: string, nodeId: string) => ({ params: Promise.resolve({ canvasId, nodeId }) });
  it("serves the frame as static HTML with a strict CSP", async () => {
    const res = await pageRoute.GET(send(`/export/frame/cv1/${frameId}`, "GET"), pctx("cv1", frameId));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("Spring &lt;sale&gt;");
    expect(html).toContain("background:#F4EFE6");
    expect(html).toContain(`/media/library/`);
    expect(html).not.toMatch(/<script/i);
  });
  it("404s an unknown frame or bad canvas id, 503s when the sync server is down", async () => {
    expect((await pageRoute.GET(send("/export/frame/cv1/nope", "GET"), pctx("cv1", "nope"))).status).toBe(404);
    expect((await pageRoute.GET(send("/x", "GET"), pctx("bad id", frameId))).status).toBe(404);
    expect((await pageRoute.GET(send("/x", "GET"), pctx("down", frameId))).status).toBe(503);
  });
  it("serves Inter woff2 by known name only", async () => {
    const ok = await fontRoute.GET(send("/export/font/inter-latin.woff2", "GET"), { params: Promise.resolve({ file: "inter-latin.woff2" }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("font/woff2");
    expect(Buffer.from(await ok.arrayBuffer()).subarray(0, 4).toString("latin1")).toBe("wOF2");
    expect((await fontRoute.GET(send("/x", "GET"), { params: Promise.resolve({ file: "../../package.json" }) })).status).toBe(404);
  });
});

describe("export and save-back", () => {
  let make: Make;
  beforeAll(async () => {
    make = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId, makeType: "ad", title: "Spring ad" })).json()).make;
  });

  it("exports PNG at 2x through our own loopback page, records the output and links the frame", async () => {
    renders.length = 0;
    const res = await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "png", scale: 2 }), mctx(make.id));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { make: Make; output: Make["outputs"][number]; url: string };
    expect(renders[0]).toMatchObject({ url: `${base}/export/frame/cv1/${frameId}`, width: 600, height: 400, format: "png", scale: 2, javaScript: false });
    expect(body.output).toMatchObject({ kind: "png", width: 1200, height: 800, bytes: PNG.byteLength, rev: 1 });
    expect(body.url).toMatch(new RegExp(`^/media/store/makes/${make.id}/export-.*-2x\\.png$`));
    const media = body.output.media as { root: "store"; path: string };
    expect(readFileSync(join(dir, "store", "workspaces", "personal", media.path))).toEqual(PNG);
    expect(getFrame(docs.get("cv1")!, frameId)!.makeId).toBe(make.id);
    const second = await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "jpg", quality: 80 }), mctx(make.id));
    expect(((await second.json()) as { make: Make }).make.outputs.map((o) => o.kind)).toEqual(["png", "jpg"]);
  });

  it("remote frame export renders via the configured private web origin and returns a relative download", async () => {
    const host = "team-host.example:5692", origin = "https://" + host;
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",origin);
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST","team-host.example:5693");
    vi.stubEnv("STASH_WEB_PORT","5694");
    try {
      renders.length = 0;
      const r = new Request(origin + `/api/makes/${make.id}/export`, {method:"POST",headers:{host,origin,"sec-fetch-site":"same-origin","content-type":"application/json"},body:JSON.stringify({format:"png"})});
      const res = await exportRoute.POST(r,mctx(make.id));
      expect(res.status).toBe(201);
      expect(renders[0]?.url).toBe(`http://127.0.0.1:5694/export/frame/cv1/${frameId}`);
      expect((await res.json()).url).toMatch(/^\/media\/store\/makes\//);
    } finally { vi.unstubAllEnvs(); }
  });
  it("refuses bad input (400) and answers 503 when Chromium is missing", async () => {
    expect((await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "gif" }), mctx(make.id))).status).toBe(400);
    expect((await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "png", scale: 3 }), mctx(make.id))).status).toBe(400);
    const empty = mkdtempSync(join(tmpdir(), "stash-no-browsers-"));
    const saved = { b: process.env.PLAYWRIGHT_BROWSERS_PATH, c: process.env.STASH_CHROMIUM_PATH };
    process.env.PLAYWRIGHT_BROWSERS_PATH = empty;
    delete process.env.STASH_CHROMIUM_PATH;
    mode.real = true;
    try {
      const res = await exportRoute.POST(send(`/api/makes/${make.id}/export`, "POST", { format: "png" }), mctx(make.id));
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toMatch(/Chromium/);
    } finally {
      mode.real = false;
      if (saved.b === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
      else process.env.PLAYWRIGHT_BROWSERS_PATH = saved.b;
      if (saved.c !== undefined) process.env.STASH_CHROMIUM_PATH = saved.c;
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("saves an ad as an image item on the Made board and a user board, with sources and colours", async () => {
    const board = getStore(fixtureScope()).createBoard({ title: "Ads" });
    expect((await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { boardIds: ["made"] }), mctx(make.id))).status).toBe(400);
    expect((await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { boardIds: ["b_missing"] }), mctx(make.id))).status).toBe(400);
    const res = await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { title: "Spring ad final", boardIds: [board.id] }), mctx(make.id));
    expect(res.status).toBe(201);
    const { make: saved, item } = (await res.json()) as { make: Make; item: { id: string; kind: string; title: string; colors: string[]; provenance: { madeFrom: unknown[] }; payload: { media: { root: string } } } };
    expect(saved).toMatchObject({ status: "saved", itemId: item.id, title: "Spring ad final" });
    expect(item).toMatchObject({ kind: "image", title: "Spring ad final" });
    expect(item.payload.media.root).toBe("store");
    expect(item.colors).toEqual(expect.arrayContaining(["#f4efe6", "#c2410c"]));
    expect(item.provenance.madeFrom).toContainEqual({ itemId: imageItem.id, part: null, role: "background" });
    const made = ItemsPageSchema.parse(await (await items.GET(send("/api/items?board=made", "GET"))).json());
    expect(made.items.map((i) => i.id)).toContain(item.id);
    expect(getStore(fixtureScope()).listSaves(board.id).map((s) => s.itemId)).toEqual([item.id]);
    // saving again updates the same item, no duplicate save
    const again = await saveRoute.POST(send(`/api/makes/${make.id}/save`, "POST", { boardIds: [board.id] }), mctx(make.id));
    expect(((await again.json()) as { item: { id: string } }).item.id).toBe(item.id);
    expect(getStore(fixtureScope()).listSaves(board.id)).toHaveLength(1);
    expect((await makeRoute.DELETE(send(`/api/makes/${make.id}`, "DELETE"), mctx(make.id))).status).toBe(409);
    // Once its library item is deleted the record is an orphan and can be deleted too (audit #167).
    getStore(fixtureScope()).deleteItem(item.id);
    expect((await makeRoute.DELETE(send(`/api/makes/${make.id}`, "DELETE"), mctx(make.id))).status).toBe(200);
  });

  it("a make that points at an item that is not its own is refused, not overwritten (audit #85)", async () => {
    const doc = docs.get("cv1")!;
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 9000, y: 0 }, "local-user");
    const m = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: f, makeType: "ad", title: "Stale" })).json()).make;
    new MakeStore(getStore(fixtureScope())).update(m.id, { itemId: imageItem.id });
    const res = await saveRoute.POST(send(`/api/makes/${m.id}/save`, "POST", {}), mctx(m.id));
    expect(res.status).toBe(409);
    expect(getStore(fixtureScope()).getItem(imageItem.id)).toBeNull(); // no user item was written over the library item
  });

  it("clips need a rendered MP4 (409); a site needs a build first (409)", async () => {
    const doc = docs.get("cv1")!;
    const clipFrame = createFrame(doc, { makeType: "clip", width: 1080, height: 1920, x: 5000, y: 0 }, "local-user");
    const clip = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: clipFrame, makeType: "clip", title: "Clip" })).json()).make;
    expect((await saveRoute.POST(send(`/api/makes/${clip.id}/save`, "POST", {}), mctx(clip.id))).status).toBe(409);
    const ms = new MakeStore(getStore(fixtureScope()));
    ms.update(clip.id, {}, { bumpRev: true });
    ms.addOutput(clip.id, { kind: "mp4", media: { root: "store", path: `makes/${clip.id}/clip.mp4` }, width: 1080, height: 1920, bytes: 10 });
    const ok = await saveRoute.POST(send(`/api/makes/${clip.id}/save`, "POST", {}), mctx(clip.id));
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { item: { kind: string } }).item.kind).toBe("video");
    const siteFrame = createFrame(doc, { makeType: "site", width: 1440, height: 900, x: 9000, y: 0 }, "local-user");
    const site = MakeResponseSchema.parse(await (await create({ canvasId: "cv1", frameId: siteFrame, makeType: "site", title: "Site" })).json()).make;
    expect((await saveRoute.POST(send(`/api/makes/${site.id}/save`, "POST", {}), mctx(site.id))).status).toBe(409);
  });

  it("manual saves to the Made board are refused", async () => {
    const res = await saves.POST(send("/api/saves", "POST", { boardId: "made", itemIds: [imageItem.id] }));
    expect(res.status).toBe(409);
  });
});
