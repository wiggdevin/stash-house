// @vitest-environment node
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatRequest, FrameNode, SiteFrameView } from "@stash/schema";
import { SITE_REVIEW_VIEWS } from "@stash/schema";
import { siteReviews } from "@/maker/site/review";
import { post, tempStore } from "./helpers";

const dir = tempStore("view-frames");
const REAL_JPEG = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z", "base64");
const ORIGIN = "http://127.0.0.1:5740";
const GOOGLE_ENV = { STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: "https://fixture.test", STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture", STASH_OWNER_EMAIL: "fixture@example.test", STASH_WEB_PORT: "5550", STASH_SYNC_URL: "ws://127.0.0.1:5551", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5551" };

const reads: string[] = [], renders: string[] = [], siteFrames = new Map<string, string>();
vi.mock("@/library/server/export/frame-source", async (orig) => ({
  ...(await orig<object>()),
  readFrame: vi.fn(async (canvasId: string, frameId: string) => {
    reads.push(`${canvasId}/${frameId}`);
    if (frameId === "other-canvas-frame") return null;
    const makeId = siteFrames.get(frameId);
    return { frame: { id: frameId, name: `Frame ${frameId}`, width: makeId ? 1280 : 1080, height: makeId ? 800 : 1350, makeType: makeId ? "site" : "ad", ...(makeId ? { makeId } : {}) }, children: [] };
  }),
}));
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<object>()),
  renderPage: vi.fn(async (r: { url: string }) => (renders.push(r.url), { bytes: REAL_JPEG, contentType: "image/jpeg", blocked: [] })),
}));

const { ExportBusyError, ExportLimitError, ExportUnavailableError } = await import("@stash/maker/export");
const { VIEW_FRAME_LIMITS, VIEW_FRAME_MAX_CHILDREN, VIEW_FRAME_MAX_MEDIA_BYTES, VIEW_MAX_CALLS, VIEW_MAX_SIDE, frameMediaBytes, viewFrames, viewItems } = await import("@/agent-server/view");
const { allowedTools, summarize, systemRules } = await import("@/agent-server/runner");
const { agentGlobals, closeRun } = await import("@/agent-server/state");
const { siteReadGrants } = await import("@/agent-server/awareness");
const { SKIP_REASON_MAX } = await import("@stash/agent/tools");
const { fixtureScope } = await import("../../fixture-store");
const { getStore, MakeStore, workspaceMediaPath } = await import("@stash/data");
const route = await import("@/app/api/agent/view/route");
type LiveRun = import("@/agent-server/state").LiveRun;
type CanvasSnap = import("@/agent-server/awareness").CanvasSnap;

const scope = fixtureScope("c1", "c2"), RUN = "r_" + "f".repeat(32), headers = { "x-stash-agent-run": RUN };
const jpeg = (w: number, h: number) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 0xff, 0xd9]);
const frame = (id: string, extra: Partial<FrameNode> = {}, children: unknown[] = []) => ({ frame: { id, name: `Frame ${id}`, width: 1080, height: 1350, makeType: "ad", ...extra } as FrameNode, children }) as unknown as import("@/library/server/export/frame-source").FrameSnapshot;
const ok = async () => ({ bytes: REAL_JPEG, contentType: "image/jpeg" as const, blocked: [] as string[] });
const mkRun = (s = "canvas:c1", tools = ["view_items", "view_frame"], extra: Partial<LiveRun> = {}) => ({ runId: "r", scope: s, storeScope: scope, views: 0, tools: new Set(tools), ...extra }) as unknown as LiveRun;
const addRun = (extra: Partial<LiveRun> = {}) => { const r = { runId: RUN, scope: "canvas:c1", storeScope: scope, views: 0, tools: new Set(["view_items", "view_frame", "get_canvas"]), ...extra } as unknown as LiveRun; agentGlobals().runs.set(RUN, r); return r; };
const call = (body: unknown, h: Record<string, string> = headers) => route.POST(post("/api/agent/view", body, h));

beforeEach(() => { reads.length = 0; renders.length = 0; });
afterEach(() => { agentGlobals().runs.delete(RUN); vi.unstubAllEnvs(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("viewFrames core, motion, site skips, budgets & errors", () => {
  it("renders motion poses at requested times and skips end/narrow samples", async () => {
    const { createCanvasDoc, createFrame, addText, setAnim, LOCAL } = await import("@stash/doc");
    const { snapshotFromDoc } = await import("@/library/server/export/frame-source");
    const { GET } = await import("@/app/export/frame-motion/[canvasId]/[nodeId]/route");
    const doc = createCanvasDoc(), fid = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0 }, LOCAL);
    setAnim(doc, addText(doc, { frameId: fid, text: "Headline", width: 600, height: 80 }, LOCAL), [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
    let html = "";
    const out = await viewFrames(mkRun(), [fid], "http://127.0.0.1:6200", {
      read: async () => snapshotFromDoc(doc, fid), mediaBytes: () => 0,
      render: async ({ url, width, height }) => {
        if (url.includes("/export/frame-motion/")) html = await (await GET(new Request(url), { params: Promise.resolve({ canvasId: "c1", nodeId: fid }) })).text();
        return { bytes: jpeg(width, height), contentType: "image/jpeg", blocked: [] };
      },
    }, undefined, [0, 500, 1000]);
    expect([...html.matchAll(/data-pose="[^"]+" style="[^"]*opacity:([0-9.]+)/g)].map((m) => Number(m[1]))).toEqual([0, 0.5, 1]);
    expect(out.images[0]).toMatchObject({ frameId: fid, frameTimesMs: [0, 500, 1000] });
    expect(Math.max(out.images[0]!.width, out.images[0]!.height)).toBeLessThanOrEqual(VIEW_MAX_SIDE);

    const readM = async (_c: string, id: string) => frame(id, { makeType: "motion", durationS: 2, width: id === "narrow" ? 2 : 500 });
    for (const [id, t, re] of [["end", 2000, /ends at 2/], ["narrow", 0, /too small/]] as const)
      expect(await viewFrames(mkRun(), [id], ORIGIN, { read: readM, render: ok }, undefined, [t])).toMatchObject({ images: [], skipped: [{ frameId: id, reason: expect.stringMatching(re) }] });
  });

  it("scales to VIEW_MAX_SIDE, enforces caps/permissions/busy/unavailable, and skips sites/failures/budgets", async () => {
    const rcalls: { url: string; width: number; height: number; scale?: number; format: string; javaScript?: boolean }[] = [], rids: string[] = [];
    const out = await viewFrames(mkRun(), ["f1", "gone", "site", "f1"], ORIGIN, {
      read: async (c, id) => (rids.push(`${c}/${id}`), id === "gone" ? null : id === "site" ? frame(id, { makeType: "site" }) : frame(id)),
      render: async (r) => (rcalls.push(r), { bytes: jpeg(Math.round(r.width * r.scale!), Math.round(r.height * r.scale!)), contentType: "image/jpeg", blocked: [] }),
    });
    expect(rids).toEqual(["c1/f1", "c1/gone", "c1/site"]);
    expect(out.images).toEqual([{ frameId: "f1", name: "Frame f1", width: 819, height: 1024, mimeType: "image/jpeg", data: jpeg(819, 1024).toString("base64") }]);
    expect(out.skipped).toEqual([{ frameId: "gone", reason: expect.stringContaining("not found") }, { frameId: "site", reason: "an empty site frame: nothing is built or placed in it yet" }]);
    expect(rcalls[0]).toMatchObject({ width: 1080, height: 1350, format: "jpg", javaScript: false });
    expect(rcalls[0]!.scale! * 1350).toBeCloseTo(VIEW_MAX_SIDE);
    expect(rcalls[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:5740\/export\/frame\/c1\/f1\?snap=/);

    const deps = { read: async (_c: string, id: string) => frame(id), render: ok, mediaBytes: () => 0 };
    await expect(viewFrames(mkRun("canvas:c1", ["get_canvas"]), ["f1"], ORIGIN, deps)).rejects.toMatchObject({ status: 403 });
    await expect(viewFrames(mkRun("library"), ["f1"], ORIGIN, deps)).rejects.toMatchObject({ status: 403 });
    const capRun = mkRun(); capRun.views = VIEW_MAX_CALLS - 1;
    await viewFrames(capRun, ["f1"], ORIGIN, deps);
    await expect(viewFrames(capRun, ["f1"], ORIGIN, deps)).rejects.toMatchObject({ status: 429 });
    await expect(viewItems(scope, capRun, [{ itemId: "x" }], async () => new Uint8Array())).rejects.toMatchObject({ status: 429 });

    expect(await viewFrames(mkRun(), ["f1"], ORIGIN, { read: deps.read, render: async () => { throw new ExportBusyError("busy"); } })).toEqual({ images: [], skipped: [{ frameId: "f1", reason: expect.stringContaining("busy"), again: "Try again in a moment" }], notCounted: true });
    await expect(viewFrames(mkRun(), ["f1"], ORIGIN, { read: deps.read, render: async () => { throw new ExportUnavailableError("none"); } })).rejects.toMatchObject({ status: 503 });

    const snaps: Record<string, ReturnType<typeof frame>> = {
      source: frame("source", { makeType: "site" }, [{ id: "t1", type: "text" }]), page: frame("page", { makeType: "site", sitePage: "about" } as Partial<FrameNode>),
      built: frame("built", { makeType: "site", makeId: "m1" } as Partial<FrameNode>), builtLayers: frame("builtLayers", { makeType: "site", makeId: "m2" } as Partial<FrameNode>, [{ id: "t2", type: "text" }]),
      empty: frame("empty", { makeType: "site" }),
    };
    const seen: string[] = [], tail = /you did not see it\. read_site gives text, not a picture, only if user selected the site frame or you built it; else ask him to select it$/;
    const s1 = await viewFrames(mkRun(), ["source", "page", "built"], ORIGIN, { read: async (_c, id) => snaps[id]!, render: async (q) => (seen.push(q.url), ok()), mediaBytes: () => 0 });
    const s2 = await viewFrames(mkRun(), ["builtLayers"], ORIGIN, { read: async () => snaps.builtLayers!, render: async (q) => (seen.push(q.url), ok()), mediaBytes: () => 0 });
    expect([s1.images.map((i) => i.frameId), seen.length, s2.images]).toEqual([["source"], 1, []]);
    for (const k of [...s1.skipped, ...s2.skipped]) { expect(k.reason).toMatch(tail); expect(k.reason.length).toBeLessThanOrEqual(SKIP_REASON_MAX); }
    expect((await viewFrames(mkRun(), ["empty"], ORIGIN, { read: async () => snaps.empty!, render: ok })).skipped[0]!.reason).not.toMatch(/read_site/);

    const errOut = await viewFrames(mkRun(), ["good", "readfail", "renderfail"], ORIGIN, {
      read: async (_c, id) => { if (id === "readfail") throw new Error("down"); return frame(id); },
      render: async (r) => { if (r.url.includes("/renderfail")) throw new Error("crash"); return ok(); }, mediaBytes: () => 0,
    });
    expect([errOut.images.map((i) => i.frameId), errOut.skipped.map((k) => k.frameId)]).toEqual([["good"], ["readfail", "renderfail"]]);
    for (const k of errOut.skipped) expect(k.reason).toMatch(/you did not see it/);

    const badOut = await viewFrames(mkRun(), ["limit", "junk"], ORIGIN, {
      read: deps.read, mediaBytes: () => 0,
      render: async (r) => { if (r.url.includes("/limit")) throw new ExportLimitError("HTTP 500"); return { bytes: Buffer.from([1, 2, 3]), contentType: "image/jpeg", blocked: [] }; },
    });
    expect(badOut.skipped).toEqual([{ frameId: "limit", reason: expect.stringMatching(/could not be rendered \(HTTP 500\), so you did not see it/) }, { frameId: "junk", reason: expect.stringMatching(/empty or invalid, so you did not see it/) }]);

    let rCount = 0;
    const many = Array.from({ length: VIEW_FRAME_MAX_CHILDREN + 1 }, (_, i) => ({ id: `n${i}`, type: "shape" }));
    const bud = await viewFrames(mkRun(), ["many", "heavy", "fine"], ORIGIN, {
      read: async (_c, id) => (id === "many" ? frame(id, {}, many) : frame(id)), render: async () => (rCount++, ok()),
      mediaBytes: (_r, s) => (s.frame.id === "heavy" ? VIEW_FRAME_MAX_MEDIA_BYTES + 1 : VIEW_FRAME_MAX_MEDIA_BYTES),
    });
    expect([rCount, bud.images.map((i) => i.frameId)]).toEqual([1, ["fine"]]);
    expect(bud.skipped).toEqual([{ frameId: "many", reason: expect.stringMatching(new RegExp(`${VIEW_FRAME_MAX_CHILDREN + 1} layers.*you did not see it`)) }, { frameId: "heavy", reason: expect.stringMatching(/media files are larger.*you did not see it/) }]);
  });

  it("aborts on chat cancellation or closeRun, refuses closed run, and computes frameMediaBytes (incl. video poster)", async () => {
    const ac = new AbortController();
    let seenDeps: { signal?: AbortSignal; limits?: unknown } | undefined;
    await expect(viewFrames(mkRun(), ["f1", "f2"], ORIGIN, {
      read: async (_c, id) => frame(id), mediaBytes: () => 0,
      render: (_r, d) => new Promise((_, rej) => { seenDeps = d; d?.signal?.addEventListener("abort", () => rej(new ExportLimitError("cancelled"))); queueMicrotask(() => ac.abort()); }),
    }, ac.signal)).rejects.toMatchObject({ status: 409 });
    expect(seenDeps?.limits).toEqual(VIEW_FRAME_LIMITS);
    expect(VIEW_FRAME_LIMITS.timeoutMs).toBeLessThan(30_000);

    const r1 = mkRun();
    await expect(viewFrames(r1, ["f1"], ORIGIN, { read: async (_c, id) => frame(id), render: async () => ((r1 as { closed?: boolean }).closed = true, ok()), mediaBytes: () => 0 })).rejects.toMatchObject({ status: 409 });

    const r2 = { ...mkRun(), ended: new AbortController() } as LiveRun, reqAc = new AbortController();
    let rSig: AbortSignal | undefined;
    await expect(viewFrames(r2, ["f1"], ORIGIN, {
      read: async (_c, id) => frame(id), mediaBytes: () => 0,
      render: (_q, d) => new Promise((_, rej) => { rSig = d?.signal; d?.signal?.addEventListener("abort", () => rej(new ExportLimitError("cancelled"))); queueMicrotask(() => closeRun(r2)); }),
    }, reqAc.signal)).rejects.toMatchObject({ status: 409 });
    expect([reqAc.signal.aborted, rSig?.aborted]).toEqual([false, true]);

    const root = workspaceMediaPath(scope); mkdirSync(join(root, "m"), { recursive: true });
    writeFileSync(join(root, "m", "a.jpg"), Buffer.alloc(1000)); writeFileSync(join(root, "m", "b.mp4"), Buffer.alloc(5000));
    writeFileSync(join(root, "m", "big.mp4"), ""); truncateSync(join(root, "m", "big.mp4"), VIEW_FRAME_MAX_MEDIA_BYTES + 1024);
    writeFileSync(join(root, "m", "poster.jpg"), Buffer.alloc(339));
    const layer = (id: string, path: string, mediaKind = "image") => ({ id, type: "layer", media: { root: "store", path }, mediaKind }), rStore = mkRun();
    expect(frameMediaBytes(rStore, frame("f", {}, [layer("1", "m/a.jpg"), layer("2", "m/a.jpg"), layer("3", "m/b.mp4", "video"), layer("4", "m/gone.jpg"), { id: "t", type: "text" }]))).toBe(6000);
    const vSnap = frame("f", {}, [{ id: "1", type: "layer", itemId: "vid", media: { root: "store", path: "m/big.mp4" }, mediaKind: "video" }]);
    expect([frameMediaBytes(rStore, vSnap, () => ({ root: "store", path: "m/poster.jpg" })), frameMediaBytes(rStore, vSnap, () => null)]).toEqual([339, VIEW_FRAME_MAX_MEDIA_BYTES + 1024]);
    expect((await viewFrames(rStore, ["f"], ORIGIN, { read: async () => vSnap, render: ok, mediaBytes: (rr, s) => frameMediaBytes(rr, s, () => ({ root: "store", path: "m/poster.jpg" })) })).images.map((i) => i.frameId)).toEqual(["f"]);
  });

  it("enforces agent sight rules, AVIF view-only support, and framesInView panning", async () => {
    const req = (type: "canvas" | "library"): ChatRequest => ({ scope: type === "canvas" ? { type: "canvas", canvasId: "c1" } : { type: "library" }, message: "what do you see?", context: { surface: type, selectedNodeIds: [], itemIds: [] } });
    const blind = allowedTools(req("canvas"), false);
    expect([allowedTools(req("canvas"), true).has("view_frame"), allowedTools(req("library"), true).has("view_frame"), blind.has("view_frame"), blind.has("view_items"), blind.has("get_canvas")]).toEqual([true, false, false, false, true]);

    const sees = systemRules(req("canvas"), false, true);
    for (const re of [/call view_frame first/, /still renders/, /say plainly that you could not see that frame and why, then answer from the layout and say so/, /ask exactly ONE short question/, /When the user asks for your opinion/, /your own suggestions or offers do not count until he picks one/, /A specific request \("fix the headline spacing"\) is not vague: do it/]) expect(sees).toMatch(re);
    expect(sees).not.toMatch(/Never say you cannot see/);
    const noVis = systemRules(req("canvas"), false, false);
    expect(noVis).not.toMatch(/view_frame shows you/); expect(noVis).toMatch(/cannot see the canvas/); expect(noVis).toMatch(/reading the layout/);
    expect(systemRules(req("library"), false, true)).not.toMatch(/view_frame shows you/);

    vi.stubEnv("STASH_AUTH_MODE", "google");
    expect(systemRules(req("canvas"), false, true)).toMatch(/You cannot see rendered frames in this mode/);
    expect(allowedTools(req("canvas"), true)).not.toContain("view_frame");
    expect(systemRules(req("library"), false, true)).not.toMatch(/rendered frames/);
    vi.unstubAllEnvs();

    expect([summarize("get_canvas", JSON.stringify({ nodes: [], sections: [], frames: [{ id: "f1" }, { id: "f2" }] })), summarize("view_frame", JSON.stringify({ shown: [{ frameId: "f1" }], skipped: [{ frameId: "s" }] }))]).toEqual(["2 frames, 0 items, 0 sections", "1 frame rendered, 1 skipped"]);

    const { resolveItemImage, VIEW_IMAGE_MIMES } = await import("@/agent-server/sources");
    const home = join(dir, "home"); mkdirSync(join(home, "media"), { recursive: true });
    writeFileSync(join(home, "media", "cover.avif"), Buffer.from([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]));
    const item = { id: "i1", title: "Avif", kind: "link", payload: {}, assets: [], rights: "unknown", cover: { media: { root: "library", path: "media/cover.avif" } } } as unknown as import("@stash/schema").StashItem;
    vi.stubEnv("STASH_DATA_HOME", home);
    expect(resolveItemImage(item, null, {} as import("@stash/data").Store)).toMatchObject({ itemId: "i1", mime: "image/avif" });
    expect(resolveItemImage(item, null, {} as import("@stash/data").Store, VIEW_IMAGE_MIMES)).toMatchObject({ itemId: "i1", mime: "image/avif" });

    const { createCanvasDoc, createFrame } = await import("@stash/doc");
    const { framesInView } = await import("@stash/agent/tools");
    const { visibleBand } = await import("@/agent-ui/dock/visibleBand");
    const doc = createCanvasDoc(), ids = [0, 2000, 4000].map((x, i) => createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x, y: 0, name: `F${i}` }, "local-user"));
    const at = (cx: number, zoom: number) => framesInView(doc, { surface: "canvas", selectedNodeIds: [], itemIds: [], visible: visibleBand({ x: 520 - cx * zoom, y: 450, zoom }, 1440, 900, { left: 1040, right: 1440, top: 0, bottom: 900 })! }).ids;
    expect([at(0, 0.5), at(2000, 0.5), at(4000, 0.5), at(2000, 0.15), at(1100, 0.5)]).toEqual([[ids[0]], [ids[1]], [ids[2]], ids, [ids[1], ids[0]]]);
  });
});

describe("POST /api/agent/view { frames }, site read grants & peer sites", () => {
  it("shows each screen of a phone app at the version the run wrote or may read, up to three in one call", async () => {
    const makes = new MakeStore(getStore(scope)), id = makes.ensure({ canvasId: "c1", frameId: "home", makeType: "site", title: "App" }).id;
    makes.update(id, {}, { bumpRev: true });
    const screen = (f: string, page?: string, extra: Partial<FrameNode> = {}) => frame(f, { makeType: "site", makeId: id, device: "iphone", width: 390, height: 844, ...(page ? { sitePage: page } : {}), ...extra } as Partial<FrameNode>);
    const all: Record<string, ReturnType<typeof frame>> = { home: screen("home"), camera: screen("camera", "camera"), cards: screen("cards", "cards"), site: screen("site", "about", { device: undefined }), odd: screen("odd", "../x") };
    const urls: string[] = [], deps = { read: async (_c: string, f: string) => all[f]!, render: async (q: { url: string }) => (urls.push(q.url), ok()), mediaBytes: () => 0 };
    const snap = { frames: [{ id: "home", name: "Home", makeType: "site", makeId: id, createdBy: null, device: "iphone" }, { id: "camera", name: "Camera", makeType: "site", makeId: id, createdBy: null, device: "iphone" }], items: [] } as unknown as CanvasSnap;
    const grants = siteReadGrants(scope, "c1", snap, [], ["camera"]);
    expect([...grants]).toEqual([["home", { makeId: id, rev: 1 }]]);
    const run = mkRun("canvas:c1", ["view_frame"], { siteReads: grants }), out = await viewFrames(run, ["home", "camera", "cards"], ORIGIN, deps);
    expect([out.skipped, out.images.map((i) => i.frameId), run.views]).toEqual([[], ["home", "camera", "cards"], 1]);
    expect(urls).toEqual(["index", "camera", "cards"].map((p) => `${ORIGIN}/makes/site/${id}/1/${p}.html`));

    urls.length = 0;
    const no = async (r: LiveRun, f: string) => (await viewFrames(r, [f], ORIGIN, deps)).images.length;
    // The app's own frame is gone, or holds another site: its screens no longer show.
    const home = all.home!;
    for (const changed of [undefined, frame("home", { makeType: "site", makeId: `m_${"9".repeat(32)}`, device: "iphone" } as Partial<FrameNode>)]) {
      all.home = changed!;
      expect(await no(mkRun("canvas:c1", ["view_frame"], { siteReads: grants }), "camera")).toBe(0);
    }
    all.home = home;
    expect(urls).toEqual([]);
    expect([await no(mkRun(), "camera"), await no(mkRun("canvas:c1", ["view_frame"], { siteReads: grants }), "site"), await no(mkRun("canvas:c1", ["view_frame"], { siteReads: grants }), "odd")]).toEqual([0, 0, 0]);
    makes.update(id, {}, { bumpRev: true });
    expect([await no(mkRun("canvas:c1", ["view_frame"], { siteReads: grants }), "camera"), urls]).toEqual([0, []]);
  });

  it("keeps the last looks for sites and app screens the run built, not for anything else", async () => {
    const makes = new MakeStore(getStore(scope)), id = makes.ensure({ canvasId: "c1", frameId: "built", makeType: "site", title: "Built" }).id;
    makes.update(id, {}, { bumpRev: true });
    const part = (f: string, page?: string) => frame(f, { makeType: "site", makeId: id, device: "iphone", width: 390, height: 844, ...(page ? { sitePage: page } : {}) } as Partial<FrameNode>);
    const all: Record<string, ReturnType<typeof frame>> = { built: part("built"), scan: part("scan", "scan"), more: part("more", "more"), ad: frame("ad") };
    const deps = { read: async (_c: string, f: string) => all[f] ?? null, render: async () => ok(), mediaBytes: () => 0 };
    const run = mkRun("canvas:c1", ["view_frame"], { siteReads: new Map([["built", { makeId: id, rev: 1 }]]) });
    run.views = VIEW_MAX_CALLS;
    // Reading an app is not building it.
    await expect(viewFrames(run, ["built"], ORIGIN, deps)).rejects.toMatchObject({ status: 429 });
    siteReviews(run).frames.set("built", { makeId: id, rev: 1 });
    for (const ids of [["ad"], ["scan", "ad"], ["gone"]]) await expect(viewFrames(run, ids, ORIGIN, deps)).rejects.toMatchObject({ status: 429 });
    expect(siteReviews(run).used).toBe(0);
    for (let i = 0; i < SITE_REVIEW_VIEWS; i++) expect((await viewFrames(run, ["built", "scan", "more"], ORIGIN, deps)).images.map((x) => x.frameId)).toEqual(["built", "scan", "more"]);
    await expect(viewFrames(run, ["scan"], ORIGIN, deps)).rejects.toMatchObject({ status: 429 });
  });

  it("gives back a look that failed to render, twice at most, and none that showed something or asked for nothing it can show", async () => {
    const read = async (_c: string, id: string) => (id === "gone" ? null : frame(id)), crash = async () => { throw new ExportLimitError("export timed out"); };
    const look = async (run: LiveRun, render: () => Promise<Awaited<ReturnType<typeof ok>>>, ids = ["f1"]) => [(await viewFrames(run, ids, ORIGIN, { read, render, mediaBytes: () => 0 })).notCounted, run.views, siteReviews(run).used];
    const run = mkRun();
    expect(await look(run, ok)).toEqual([undefined, 1, 0]);
    expect(await look(run, crash, ["gone"])).toEqual([undefined, 2, 0]);
    let n = 0;
    expect(await look(run, async () => (n++ ? crash() : ok()), ["f1", "f2"])).toEqual([undefined, 3, 0]);
    for (let i = 0; i < 2; i++) expect(await look(run, crash)).toEqual([true, 3, 0]);
    expect(await look(run, crash)).toEqual([undefined, 4, 0]);
    // One of the looks kept for the run's own site goes back to that count.
    const makes = new MakeStore(getStore(scope)), id = makes.ensure({ canvasId: "c1", frameId: "kept", makeType: "site", title: "Kept" }).id;
    makes.update(id, {}, { bumpRev: true });
    const own = mkRun(); own.views = VIEW_MAX_CALLS; siteReviews(own).frames.set("kept", { makeId: id, rev: 1 });
    const deps = { read: async () => frame("kept", { makeType: "site", makeId: id } as Partial<FrameNode>), render: crash, mediaBytes: () => 0 };
    expect((await viewFrames(own, ["kept"], ORIGIN, deps)).notCounted).toBe(true);
    expect([own.views, siteReviews(own).used]).toEqual([VIEW_MAX_CALLS, 0]);
  });

  it("renders live canvas frames, skips non-motion timed views, and enforces 403/400/429 denials before reading", async () => {
    addRun();
    const res = await call({ frames: ["f1", "other-canvas-frame"] });
    expect([res.status, reads]).toEqual([200, ["c1/f1", "c1/other-canvas-frame"]]);
    expect(renders[0]).toMatch(/\/export\/frame\/c1\/f1\?snap=/);
    expect(await res.json()).toEqual({ images: [{ frameId: "f1", name: "Frame f1", width: 80, height: 100, mimeType: "image/jpeg", data: REAL_JPEG.toString("base64") }], skipped: [{ frameId: "other-canvas-frame", reason: "frame not found on this canvas" }] });
    renders.length = 0;
    expect(await (await call({ frames: ["a"], timesMs: [0] })).json()).toMatchObject({ images: [], skipped: [{ frameId: "a", reason: expect.stringMatching(/motion frame/) }] });
    expect(renders).toEqual([]);

    for (const [setup, h] of [
      [() => agentGlobals().runs.delete(RUN), {}], [() => agentGlobals().runs.delete(RUN), headers],
      [() => addRun({ closed: true }), headers], [() => addRun({ tools: new Set(["get_canvas"]) }), headers], [() => addRun({ scope: "library" }), headers],
    ] as [() => unknown, Record<string, string>][]) {
      reads.length = 0; renders.length = 0; setup();
      expect([(await call({ frames: ["f1"] }, h)).status, reads, renders]).toEqual([403, [], []]);
    }

    addRun(); for (const [k, v] of Object.entries(GOOGLE_ENV)) vi.stubEnv(k, v);
    reads.length = 0; expect([(await call({ frames: ["f1"] })).status, reads]).toEqual([403, []]); vi.unstubAllEnvs();

    for (const body of [{ frames: ["a"], site: { act: 0, progress: 0.5 } }, { frames: ["a"], site: { width: 500 } }, { frames: ["a"], site: { act: 0 } }, { frames: [] }, { frames: ["a", "b"], timesMs: [0] }, { frames: ["a"], timesMs: Array(10).fill(0) }, { frames: ["a"], timesMs: [-1] }, { frames: ["a", "b", "c", "d"] }, { frames: ["f1"], canvasId: "c2" }, { frames: ["f1"], items: [{ itemId: "x" }] }, { frames: ["x".repeat(101)] }]) {
      reads.length = 0; expect([(await call(body)).status, reads]).toEqual([400, []]);
    }
    addRun({ views: 8 }); reads.length = 0; expect([(await call({ frames: ["f1"] })).status, reads]).toEqual([429, []]);
  });

  it("looks closely at a site the user selected before this run has changed it, and at no other site", async () => {
    const makes = new MakeStore(getStore(scope)), make = (f: string) => { const { id } = makes.ensure({ canvasId: "c1", frameId: f, makeType: "site", title: f }); makes.update(id, {}, { bumpRev: true }); return id; };
    const picked = make("picked"), other = make("other"), urls: string[] = [];
    const all: Record<string, ReturnType<typeof frame>> = {
      picked: frame("picked", { makeType: "site", makeId: picked } as Partial<FrameNode>), other: frame("other", { makeType: "site", makeId: other } as Partial<FrameNode>),
      screen: frame("screen", { makeType: "site", makeId: picked, sitePage: "about", device: "iphone" } as Partial<FrameNode>), ad: frame("ad"),
    };
    // The page is drawn for real elsewhere. Here it matters which page is opened, at what size, and that it is told where to stop.
    const deps = { read: async (_c: string, f: string) => all[f] ?? null, render: async (q: { url: string; width: number; positionSite?: unknown }) => { urls.push(`${q.url} ${q.width} ${!!q.positionSite}`); return ok(); }, mediaBytes: () => 0 };
    const look = (run: ReturnType<typeof mkRun>, ids: string[], site: SiteFrameView = { width: 390, whole: true }) => viewFrames(run, ids, ORIGIN, deps, undefined, undefined, site);
    const reads = () => ({ siteReads: new Map([["picked", { makeId: picked, rev: 1 }]]) }), run = mkRun("canvas:c1", ["view_frame"], reads());
    expect([(await look(run, ["picked"])).images.map((i) => i.frameId), urls, run.views]).toEqual([["picked"], [`${ORIGIN}/makes/site/${picked}/1/index.html 390 true`], 1]);
    urls.length = 0;
    for (const ids of [["other"], ["screen"], ["ad"], ["picked", "other"]]) await expect(look(run, ids)).rejects.toMatchObject({ status: 400 });
    expect([urls, run.views]).toEqual([[], 1]);
    // It costs an ordinary look, so it never uses the ones kept for this run's own work.
    run.views = VIEW_MAX_CALLS;
    await expect(look(run, ["picked"])).rejects.toMatchObject({ status: 429 });
    // A site someone changed since the message was sent is not shown as if it were the same one.
    makes.update(picked, {}, { bumpRev: true });
    expect((await look(mkRun("canvas:c1", ["view_frame"], reads()), ["picked"])).skipped[0]!.reason).toMatch(/^the site changed since this turn started/);
    // A pairing that may read every site gets a reason, not a picture, for a frame that is no site of its own.
    const peer = mkRun("canvas:c1", ["view_frame"], { canvasSiteReads: true });
    for (const id of ["screen", "ad"]) expect((await look(peer, [id])).skipped[0]!.reason).toMatch(/^site looks only at a built site's own frame/);
    expect([(await look(peer, ["other"])).images.length, urls]).toEqual([1, [`${ORIGIN}/makes/site/${other}/1/index.html 390 true`]]);
  });

  it("grants selected/own sites at pinned rev, rejects stale/rebound/ungranted/google/spent, and supports canvasSiteReads for peers", async () => {
    const makes = new MakeStore(getStore(scope)), ensure = (f: string, c = "c1") => makes.ensure({ canvasId: c, frameId: f, makeType: "site", title: f }).id;
    const own = ensure("own"), foreign = ensure("foreign"), plain = ensure("plain"), moved = ensure("moved", "c2"), stale = ensure("stale");
    for (const [f, m] of [["own", own], ["foreign", foreign], ["plain", plain], ["moved", moved], ["stale", stale]] as const) siteFrames.set(f, m);
    const THIS = "c_" + "a".repeat(32), OTHER = "c_" + "b".repeat(32);
    const snap: CanvasSnap = { frames: [{ id: "own", name: "Own", makeType: "site", makeId: own, createdBy: `agent:chat.${THIS}` }, { id: "foreign", name: "Foreign", makeType: "site", makeId: foreign, createdBy: `agent:chat.${OTHER}` }, { id: "plain", name: "Plain", makeType: "site", makeId: plain, createdBy: `agent:chat.${OTHER}` }, { id: "moved", name: "Moved", makeType: "site", makeId: moved, createdBy: null }, { id: "stale", name: "Stale", makeType: "site", makeId: stale, createdBy: null }], items: [], sections: [], cards: 0 };
    const hist = [{ id: "m1", conversationId: THIS, role: "assistant", text: "", createdAt: "2026-12-15T00:00:00.000Z", context: null, events: [{ type: "tool_result", callId: "t1", name: "build_site", ok: true, summary: `Built 1 page, make ${own}`, error: null }] }] as unknown as ChatMessage[];

    const r1 = addRun({ tools: new Set(["view_frame", "get_canvas"]), siteReads: siteReadGrants(scope, "c1", snap, hist, ["foreign"]) });
    expect([...r1.siteReads!.entries()]).toEqual([["foreign", { makeId: foreign, rev: 0 }], ["own", { makeId: own, rev: 0 }]]);
    const okRes = await call({ frames: ["own", "foreign"] }), okBody = await okRes.json();
    expect([okRes.status, okBody.skipped, okBody.images.map((i: { frameId: string }) => i.frameId), r1.views]).toEqual([200, [], ["own", "foreign"], 1]);
    expect(renders[0]).toMatch(new RegExp(`/makes/site/${own}/0/index\\.html$`));
    expect(renders[1]).toMatch(new RegExp(`/makes/site/${foreign}/0/index\\.html$`));

    renders.length = 0;
    const r2 = addRun({ siteReads: siteReadGrants(scope, "c1", snap, [], ["moved"]) });
    expect([r2.siteReads!.has("plain") || r2.siteReads!.has("moved"), (await (await call({ frames: ["plain", "moved"] })).json()).skipped.map((s: { frameId: string }) => s.frameId), renders]).toEqual([false, ["plain", "moved"], []]);

    const r3 = addRun({ siteReads: siteReadGrants(scope, "c1", snap, [], ["stale"]) });
    makes.update(stale, { title: "Edited" }, { bumpRev: true });
    expect([(await (await call({ frames: ["stale"] })).json()).skipped, renders]).toEqual([[{ frameId: "stale", reason: expect.stringMatching(/^the site changed since this turn started/) }], []]);

    addRun({ siteReads: siteReadGrants(scope, "c1", snap, hist, []) }); siteFrames.set("own", foreign);
    try { expect((await (await call({ frames: ["own"] })).json()).skipped[0].reason).toMatch(/^the site changed since this turn started/); } finally { siteFrames.set("own", own); }

    const r4 = addRun({ siteReads: siteReadGrants(scope, "c1", snap, hist, ["foreign"]) });
    for (const [k, v] of Object.entries(GOOGLE_ENV)) vi.stubEnv(k, v);
    expect((await call({ frames: ["own", "foreign"] })).status).toBe(403);
    await expect(viewFrames(r4, ["own", "foreign"], ORIGIN)).rejects.toMatchObject({ status: 403 });
    expect(r4.views).toBe(0); vi.unstubAllEnvs();

    r3.views = VIEW_MAX_CALLS;
    await expect(viewFrames(r3, ["stale"], ORIGIN)).rejects.toMatchObject({ status: 429, message: `this run may view images at most ${VIEW_MAX_CALLS} times` });

    const peer = ensure("peer"); makes.update(peer, {}, { bumpRev: true });
    const pMoved = ensure("pMoved", "c2"); makes.update(pMoved, {}, { bumpRev: true });
    const pUnbuilt = ensure("pUnbuilt"), pOther = ensure("pOther"); makes.update(pOther, {}, { bumpRev: true });
    const pMap: Record<string, string> = { peer, pMoved, pUnbuilt, pStale: pOther }, pRenders: string[] = [];
    const pDeps = { read: async (_c: string, id: string) => frame(id, { makeType: "site", makeId: pMap[id] } as Partial<FrameNode>), render: async (q: { url: string }) => (pRenders.push(q.url), ok()), mediaBytes: () => 0 };
    expect([(await viewFrames(mkRun("canvas:c1", ["view_frame"], { canvasSiteReads: true }), ["peer"], ORIGIN, pDeps)).skipped, pRenders]).toEqual([[], [`${ORIGIN}/makes/site/${peer}/1/index.html`]]);
    expect((await viewFrames(mkRun("canvas:c1", ["view_frame"]), ["peer"], ORIGIN, pDeps)).skipped[0]!.reason).toMatch(/^a built site: /);
    pRenders.length = 0;
    expect([(await viewFrames(mkRun("canvas:c1", ["view_frame"], { canvasSiteReads: true }), ["pMoved", "pUnbuilt", "pStale"], ORIGIN, pDeps)).skipped.map((s) => s.frameId), pRenders]).toEqual([["pMoved", "pUnbuilt", "pStale"], []]);
  });
});
