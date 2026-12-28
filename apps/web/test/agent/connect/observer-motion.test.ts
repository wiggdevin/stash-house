// @vitest-environment node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, type Map as YMap } from "yjs";
import type { RenderRequest, RenderResult } from "@stash/maker/export";
import {
  assertDeliveredJpeg, assertGeneric, assertRefused, deferred, EDUCATIONAL_RIGHTS as EDUCATIONAL, EMPTY_MP4, jpegOf,
  LivePublisher, makeConnectApi, makeTempLibrary, OPEN_RIGHTS as OPEN, parseOutcome, pause, REAL_JPEG, replicaOf,
  revisionOf, storedDoc, storeFile, until, type ViewOutcome,
} from "./_harness";

const lib = makeTempLibrary("motion-library-");
const remote = vi.hoisted(() => ({ ordinary: 0 }));
const peerHook = vi.hoisted(() => ({ opens: 0, fail: 0, gate: null as Promise<void> | null }));
vi.mock("@stash/agent/remote", async (orig) => {
  const real = await orig<typeof import("@stash/agent/remote")>();
  return {
    ...real,
    remoteMcp: (...a: Parameters<typeof real.remoteMcp>) => { remote.ordinary++; return real.remoteMcp(...a); },
    openObservePeer: async (...a: Parameters<typeof real.openObservePeer>) => {
      peerHook.opens++;
      if (peerHook.fail > 0) { peerHook.fail--; throw new Error("the observe peer could not open"); }
      if (peerHook.gate) await peerHook.gate;
      return real.openObservePeer(...a);
    },
  };
});
const deadline = vi.hoisted(() => ({ ms: null as number | null }));
vi.mock("@/contracts/live-canvas", async (orig) => {
  const real = await orig<typeof import("@/contracts/live-canvas")>();
  return { ...real, PIXEL_LIMITS: { ...real.PIXEL_LIMITS, get deadlineMs() { return deadline.ms ?? real.PIXEL_LIMITS.deadlineMs; } } };
});
type SampleArgs = [file: string, window?: { startMs: number; endMs: number }, signal?: AbortSignal];
const sampler = vi.hoisted(() => ({
  calls: 0, files: [] as string[], windows: [] as unknown[], aborted: 0,
  gate: null as Promise<void> | null, during: null as null | (() => Promise<void>), forge: null as null | ((...a: SampleArgs) => Promise<unknown>),
}));
vi.mock("@/agent-server/motion-samples", async (orig) => {
  const real = await orig<Record<string, unknown>>(), inner = real.sampleMotionResult as ((...a: SampleArgs) => Promise<unknown>) | undefined;
  return {
    ...real,
    sampleMotionResult: async (...a: SampleArgs) => {
      sampler.calls++; sampler.files.push(a[0]); sampler.windows.push(a[1] ?? null);
      const signal = a[2]; signal?.addEventListener("abort", () => { sampler.aborted++; }, { once: true });
      if (sampler.during) await sampler.during();
      if (sampler.gate) await new Promise<void>((res, rej) => { if (signal?.aborted) return rej(new Error("sampling cancelled")); signal?.addEventListener("abort", () => rej(new Error("sampling cancelled")), { once: true }); void sampler.gate!.then(res); });
      return sampler.forge ? sampler.forge(...a) : inner!(...a);
    },
  };
});
const tools = vi.hoisted(() => ({ missing: false }));
vi.mock("@stash/maker/clip", async (orig) => {
  const real = await orig<typeof import("@stash/maker/clip")>();
  return { ...real, resolveFfmpeg: (...a: Parameters<typeof real.resolveFfmpeg>) => (tools.missing ? null : real.resolveFfmpeg(...a)) };
});
const fsGate = vi.hoisted(() => ({ suffix: "", nth: 2, calls: 0, reached: false, gate: null as Promise<void> | null }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>(), { Readable } = await import("node:stream");
  const createReadStream = ((path: string, opts?: Parameters<typeof real.createReadStream>[1]) => {
    if (fsGate.gate && fsGate.suffix && path.endsWith(fsGate.suffix) && ++fsGate.calls === fsGate.nth) {
      const g = fsGate.gate; fsGate.reached = true;
      return Readable.from((async function* () { await g; yield* real.createReadStream(path, opts); })());
    }
    return real.createReadStream(path, opts);
  }) as typeof real.createReadStream;
  return { ...real, default: { ...real, createReadStream }, createReadStream };
});
const ordinaryPeers = vi.hoisted(() => ({ grants: 0, peers: 0 }));
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    openCanvasPeerGrant: (...a: Parameters<typeof real.openCanvasPeerGrant>) => { ordinaryPeers.grants++; return real.openCanvasPeerGrant(...a); },
    withCanvasPeer: (...a: Parameters<typeof real.withCanvasPeer>) => { ordinaryPeers.peers++; return real.withCanvasPeer(...a); },
  };
});
type Browser = (req: RenderRequest, deps?: { signal?: AbortSignal }) => Promise<RenderResult>;
const browser = vi.hoisted(() => ({ calls: [] as RenderRequest[], impl: null as unknown as Browser }));
vi.mock("@stash/maker/export", async (orig) => ({ ...(await orig<object>()), renderPage: (r: RenderRequest, d?: { signal?: AbortSignal }) => { browser.calls.push(r); return browser.impl(r, d); } }));

const { GET, POST } = await import("../../../src/app/api/agent/connect/route");
const { POST: mcp } = await import("../../../src/app/api/agent/connect/mcp/route");
const { GET: framePage } = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const { authenticate, resetBrokerForTests } = await import("../../../src/agent-server/connect/broker");
const { observerStateForTests } = await import("../../../src/agent-server/connect/observer");
const { pixelStateForTests } = await import("../../../src/agent-server/connect/observer-pixels");
const { startTestSync, fixtureGrant, withFixtureDoc } = await import("../../../../sync/test/fixture");
const { loadDocState, updateCount } = await import("../../../../sync/src/store");
const { addLayer, addText, applyMembership, canvasDocName, createFrame, explode, groupNodes, LOCAL, orderMembership, placeItem, planLayerToCard, setGroup, setText, setVisible, ungroup } = await import("@stash/doc");
const { buildUserItem, ensurePersonalOwner, getIdentityStore, getStore, PERSONAL_WORKSPACE_ID, saveUpload } = await import("@stash/data");
const { CreateItemInputSchema } = await import("@stash/schema");
const { heldCount } = await import("@/maker/motion/server/snapshots");
const { inspectImage } = await import("@/agent-server/providers/types");
const { MOTION_REFUSALS, PIXELS_TOOL } = await import("@/contracts/live-canvas");
type Rights = import("@stash/schema").Rights;
type StashItem = import("@stash/schema").StashItem;

const LIVE = "get_live_canvas", MOTION = "view_live_motion", ORIGIN = "http://127.0.0.1:5912";
const api = makeConnectApi({ GET, POST, mcp, origin: ORIGIN });
const motion = (token: string, args: Record<string, unknown>, signal?: AbortSignal) => api.callTool(token, MOTION, args, signal);
const motionOut = async (token: string, args: Record<string, unknown>, signal?: AbortSignal) => parseOutcome(await motion(token, args, signal));
const pixels = (token: string, args: Record<string, unknown>, signal?: AbortSignal) => api.callTool(token, PIXELS_TOOL, args, signal);
const findObs = (token: string) => authenticate(new Request("http://127.0.0.1/", { headers: { authorization: "Bearer " + token } }), "observer");
const fresh = (token: string) => { findObs(token).observed!.views = []; };
const refused = (o: ViewOutcome, code: string, secrets: string[] = [], revision?: string) => assertRefused(o, code, MOTION_REFUSALS, secrets, revision);
const META_KEYS = ["analyzedFrames", "columns", "coverage", "cursor", "evidenceOf", "frameTimesMs", "height", "largestChangesMs", "lastFrameMs", "nodeId", "nodeType", "revision", "sourceRevision", "tabId", "width", "window"];
function delivered(o: ViewOutcome, secrets: string[] = []) {
  assertDeliveredJpeg(o);
  const bytes = Buffer.from(o.image!.data, "base64"), info = inspectImage(bytes);
  expect(info?.mime).toBe("image/jpeg"); expect(Math.max(info!.width, info!.height)).toBeLessThanOrEqual(1024); expect(bytes.byteLength).toBeLessThanOrEqual(1_500_000);
  expect(o.meta).toMatchObject({ evidenceOf: "source_clip", width: info!.width, height: info!.height, sourceRevision: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(Object.keys(o.meta!).sort().filter((k) => k !== "resumeAtMs")).toEqual(META_KEYS);
  for (const s of secrets) expect(o.text).not.toContain(s);
  return o.meta!;
}

const clips = mkdtempSync(join(dirname(process.env.STASH_DB!), "motion-clips-"));
const ff = (args: string[]) => execFileSync("/opt/homebrew/bin/ffmpeg", ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"], timeout: 30_000, killSignal: "SIGKILL" });
const MOVE = "drawbox=x='mod(t*40,64)':y=10:w=8:h=8:c=white:t=fill,drawbox=x=0:y=0:w=iw:h=ih:c=red:t=fill:enable='eq(n,10)'";
ff(["-f", "lavfi", "-i", "color=c=black:s=64x36:r=10:d=2", "-vf", MOVE, "-pix_fmt", "yuv420p", join(clips, "clip.mp4")]);
ff(["-f", "lavfi", "-i", "color=c=black:s=64x36:r=10:d=2", "-vf", MOVE, join(clips, "clip.gif")]);
ff(["-f", "lavfi", "-i", "color=c=black:s=32x18:r=100:d=19", "-vf", "drawbox=x='mod(t*100,32)':y=4:w=4:h=4:c=white:t=fill", "-pix_fmt", "yuv420p", join(clips, "long.mp4")]);
const CLIP = readFileSync(join(clips, "clip.mp4")), GIF = readFileSync(join(clips, "clip.gif")), LONG = readFileSync(join(clips, "long.mp4"));

const store = () => getStore(ensurePersonalOwner(getIdentityStore()));
const upload = (bytes: Uint8Array) => ({ root: "store" as const, path: saveUpload(bytes, store()).path });
const videoItem = (title: string, rights: Rights, bytes: Uint8Array = CLIP) =>
  store().putItem({ ...buildUserItem(CreateItemInputSchema.parse({ kind: "video", title, payload: { media: upload(bytes), poster: upload(REAL_JPEG), width: 64, height: 36 } })), rights } as StashItem);
const imageItem = (title: string, rights: Rights, bytes: Uint8Array) =>
  store().putItem({ ...buildUserItem(CreateItemInputSchema.parse({ kind: "image", title, payload: { media: upload(bytes), width: 64, height: 36 } })), rights } as StashItem);
const gifAssetItem = (title: string, rights: Rights) => store().putItem({
  ...imageItem(title, rights, REAL_JPEG),
  assets: [{ label: "gif", role: "shot", kind: "gif", media: upload(GIF), poster: null, width: 64, height: 36, durationS: null, sourceUrl: null, chapterStart: null, tags: [] }],
} as unknown as StashItem);
const kitItem = (title: string, rights: Rights) => store().putItem({
  ...buildUserItem(CreateItemInputSchema.parse({ kind: "site-template", title, payload: { demoUrl: "https://example.test/", pages: [{ name: "Home", media: { media: upload(REAL_JPEG), width: 64, height: 36 } }] } })),
  rights, assets: [{ label: "gif", role: "shot", kind: "gif", media: upload(GIF), poster: null, width: 64, height: 36, durationS: null, sourceUrl: null, chapterStart: null, tags: [] }],
} as unknown as StashItem);
const payloadOf = (item: StashItem) => item.payload as unknown as { media: { root: "store"; path: string }; poster?: { root: "store"; path: string } };
const layerOf = (item: StashItem, media: unknown, mediaKind: "image" | "video", part: string | null = null) => ({ itemId: item.id, itemKind: item.kind, part, media: media as never, mediaKind, item: item as never });

let sync: Awaited<ReturnType<typeof startTestSync>>, seq = 0;
const pub = (cookie: string, canvasId: string) => new LivePublisher(api.owner, async (id) => revisionOf(await replicaOf(sync.hocuspocus, withFixtureDoc, id)), cookie, canvasId, { focused: true, visible: true });
const stored = (canvasId: string) => storedDoc(sync.db, canvasDocName(PERSONAL_WORKSPACE_ID, canvasId), loadDocState, updateCount);
async function screenshot(r: RenderRequest): Promise<RenderResult> {
  const u = new URL(r.url), [, , , canvasId, nodeId] = u.pathname.split("/");
  const res = await framePage(new Request(r.url, { headers: { host: u.host } }), { params: Promise.resolve({ canvasId: decodeURIComponent(canvasId!), nodeId: decodeURIComponent(nodeId!) }) });
  expect(res.status).toBe(200); return { bytes: jpegOf(Math.round(r.width * r.scale!), Math.round(r.height * r.scale!)), contentType: "image/jpeg", blocked: [] };
}
function gatedBrowser() {
  const g = deferred();
  browser.impl = (r, d) => new Promise((res, rej) => { d?.signal?.addEventListener("abort", () => rej(new Error("export cancelled")), { once: true }); void g.promise.then(() => screenshot(r)).then(res, rej); });
  return { open: g.resolve };
}
function gatedSampler() { const g = deferred(); sampler.gate = g.promise; return { open: g.resolve }; }

async function world() {
  const canvasId = `motion-${++seq}`; fixtureGrant(canvasId);
  const video = videoItem("Secret clip title", OPEN), gif = imageItem("Secret gif title", OPEN, GIF), still = imageItem("Secret still title", OPEN, REAL_JPEG);
  const asset = gifAssetItem("Secret asset title", OPEN), uncleared = videoItem("Secret uncleared title", EDUCATIONAL), long = videoItem("Secret long title", OPEN, LONG);
  const ids = await withFixtureDoc(sync.hocuspocus, canvasId, (doc) => {
    const frameId = createFrame(doc, { makeType: "ad", width: 400, height: 300, name: "Secret frame name", background: "#202020", x: 0, y: 0 }, LOCAL);
    const at = (x: number, y: number) => ({ frameId, x, y, width: 80, height: 60 });
    const videoLayer = addLayer(doc, { ...at(10, 10), ...layerOf(video, payloadOf(video).media, "video") }, LOCAL);
    const posterLayer = addLayer(doc, { ...at(100, 10), ...layerOf(video, payloadOf(video).poster, "image") }, LOCAL);
    const gifLayer = addLayer(doc, { ...at(190, 10), ...layerOf(gif, payloadOf(gif).media, "image") }, LOCAL);
    const assetLayer = addLayer(doc, { ...at(280, 10), ...layerOf(asset, (asset.assets[0] as { media: unknown }).media, "image", "assets[0]") }, LOCAL);
    const stillLayer = addLayer(doc, { ...at(10, 100), ...layerOf(still, payloadOf(still).media, "image") }, LOCAL);
    const unclearedLayer = addLayer(doc, { ...at(100, 100), ...layerOf(uncleared, payloadOf(uncleared).media, "video") }, LOCAL);
    const hiddenLayer = addLayer(doc, { ...at(190, 100), ...layerOf(video, payloadOf(video).media, "video") }, LOCAL);
    const clearLayer = addLayer(doc, { ...at(280, 100), ...layerOf(video, payloadOf(video).media, "video") }, LOCAL);
    const outsideLayer = addLayer(doc, { ...at(900, 10), ...layerOf(video, payloadOf(video).media, "video") }, LOCAL);
    setVisible(doc, [hiddenLayer], false, LOCAL); (doc.getMap("artboards").get(clearLayer) as YMap<unknown>).set("opacity", 0);
    const hiddenFrame = createFrame(doc, { makeType: "ad", width: 400, height: 300, name: "Hidden frame", x: 0, y: 600 }, LOCAL);
    const inHiddenFrame = addLayer(doc, { frameId: hiddenFrame, x: 10, y: 10, width: 80, height: 60, ...layerOf(video, payloadOf(video).media, "video") }, LOCAL);
    setVisible(doc, [hiddenFrame], false, LOCAL);
    const textFrame = createFrame(doc, { makeType: "ad", width: 400, height: 300, name: "Text frame", background: "#ff0000", x: 1200, y: 0 }, LOCAL);
    const headline = addText(doc, { frameId: textFrame, x: 20, y: 20, width: 300, height: 60, text: "SECRET HEADLINE" }, LOCAL);
    const place = (item: StashItem, x: number, extra: Record<string, unknown> = {}) => placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y: -600, width: 80, height: 60, ...extra } as never, LOCAL);
    return { frameId, videoLayer, posterLayer, gifLayer, assetLayer, stillLayer, unclearedLayer, hiddenLayer, clearLayer, outsideLayer, inHiddenFrame, textFrame, headline, looseVideo: place(video, 0), looseGif: place(gif, 200), looseStill: place(still, 400), looseLong: place(long, 600), looseUncleared: place(uncleared, 800), looseAsset: place(asset, 1000, { part: "assets[0]" }) };
  });
  return { canvasId, video, gif, still, asset, uncleared, long, ...ids };
}
type World = Awaited<ReturnType<typeof world>>;
const SECRETS = (w: World) => ["Secret clip title", "Secret gif title", "Secret still title", "Secret asset title", "Secret uncleared title", "Secret long title", "Secret frame name", "SECRET HEADLINE", w.video.id, w.gif.id, w.still.id, w.asset.id, w.uncleared.id, w.long.id, payloadOf(w.video).media.path, payloadOf(w.gif).media.path, "uploads/", "/workspaces/"];
const edit = (w: World, fn: (doc: Doc) => void) => withFixtureDoc(sync.hocuspocus, w.canvasId, fn);
async function ready(w: World, ids: string[], cookie = api.session(), grant: { pixels?: boolean; motion?: boolean } = { pixels: true, motion: true }) {
  const o = await api.pairObserver(cookie, w.canvasId, grant), tab = pub(cookie, w.canvasId);
  await tab.ok(ids); return { cookie, o, tab, args: await api.argsOf(o.token, tab.tabId) };
}
const settled = () => { expect(pixelStateForTests()).toEqual({ flights: 0, callers: 0 }); expect(observerStateForTests()).toMatchObject({ permits: 0, peers: 0 }); expect(heldCount()).toBe(0); };

beforeAll(async () => {
  sync = await startTestSync({ dbPath: process.env.STASH_CANVAS_DB!, resolveItem: (id, s) => getStore(s).getItem(id) as never });
  vi.stubGlobal("fetch", vi.fn(async (u: string) => { const g = fixtureGrant(decodeURIComponent(String(u).match(/canvases\/([^/]+)\/sync-grant/)![1]!)); return Response.json({ token: g.token, documentName: g.name, expiresAt: g.expiresAt }); }));
});
afterAll(async () => { vi.unstubAllGlobals(); await sync?.stop(); rmSync(lib, { recursive: true, force: true }); rmSync(clips, { recursive: true, force: true }); });
beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_WEB_PORT", "5912"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests(); remote.ordinary = 0; ordinaryPeers.grants = 0; ordinaryPeers.peers = 0;
  Object.assign(peerHook, { opens: 0, fail: 0, gate: null }); deadline.ms = null; tools.missing = false;
  Object.assign(sampler, { calls: 0, files: [], windows: [], aborted: 0, gate: null, during: null, forge: null });
  Object.assign(fsGate, { suffix: "", nth: 2, calls: 0, reached: false, gate: null });
  browser.calls.length = 0; browser.impl = screenshot;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("observer clip motion (view_live_motion)", () => {
  it("gates grant/tools/windows, samples video/GIF/asset layers & cards, and handles poster/convert/explode/invalid targets", async () => {
    const w = await world(), cookie = api.session(), canvas = { type: "canvas", canvasId: w.canvasId }, unknown = { type: "canvas", canvasId: "motion-not-registered" };
    for (const grant of [{ motion: true }, { motion: true, pixels: false }, { motion: false }]) {
      expect((await api.create(cookie, { kind: "observer", scope: canvas, ...grant })).status).toBe(400);
      expect((await api.create(cookie, { kind: "observer", scope: unknown, ...grant })).status).toBe(400);
    }
    expect((await api.create(cookie, { kind: "observer", scope: unknown, pixels: true, motion: true })).status).toBe(403);
    for (const kind of ["mcp", "companion"]) for (const m of [true, false]) {
      expect((await api.create(cookie, { kind, scope: canvas, pixels: true, motion: m })).status).toBe(400);
      expect((await api.create(cookie, { kind, scope: canvas, motion: m })).status).toBe(400);
    }
    const plain = await api.pairObserver(cookie, w.canvasId, {}), pics = await api.pairObserver(cookie, w.canvasId, { pixels: true }), both = await api.pairObserver(cookie, w.canvasId, { pixels: true, motion: true });
    expect(await api.toolsOf(plain.token)).toEqual([LIVE]); expect(await api.toolsOf(pics.token)).toEqual([LIVE, PIXELS_TOOL].sort());
    expect(await api.toolsOf(both.token)).toEqual([LIVE, "view_live_frame_motion", MOTION, PIXELS_TOOL].sort());
    expect(await api.instructionsOf(plain.token)).not.toContain(MOTION); expect(await api.instructionsOf(both.token)).toContain(MOTION);
    expect(both.connection).toMatchObject({ pixels: true, motion: true, images: { count: 0, lastAt: null } }); expect(pics.connection.motion).toBeUndefined();
    const rows = await api.listOf(cookie);
    expect(Object.keys(rows.find((r) => r.id === pics.id)!).sort()).toEqual(["expires", "goal", "id", "images", "kind", "lastSeen", "name", "pixels", "scope"]);
    expect(Object.keys(rows.find((r) => r.id === plain.id)!).sort()).toEqual(["expires", "goal", "id", "kind", "lastSeen", "name", "scope"]);

    const tab = pub(cookie, w.canvasId); await tab.ok([w.videoLayer]); const args = await api.argsOf(both.token, tab.tabId);
    for (const o of [plain, pics]) expect(await motionOut(o.token, await api.argsOf(o.token, tab.tabId))).toMatchObject({ isError: true, text: expect.stringMatching(/not found/) });
    for (const a of [{ ...args, frameId: w.frameId }, { ...args, window: { startMs: 0, endMs: 100, fps: 2 } }, { ...args, window: { startMs: 100, endMs: 100 } }, { ...args, window: { startMs: 200, endMs: 100 } }, { ...args, window: { startMs: -1, endMs: 100 } }, { ...args, window: { startMs: 0.5, endMs: 100 } }, { ...args, window: { startMs: 0 } }, { tabId: args.tabId, revision: args.revision }]) {
      fresh(both.token);
      expect(await motionOut(both.token, a)).toMatchObject({ isError: true, text: expect.stringMatching(/^MCP error -32602: Input validation error: Invalid arguments for tool view_live_motion/) });
    }
    expect(sampler.calls).toBe(0);

    // Contact sheet for video, GIF, asset layers & loose cards without touching doc or ordinary peers.
    const before = stored(w.canvasId), m = delivered(await motionOut(both.token, args), SECRETS(w));
    expect(m).toMatchObject({ tabId: args.tabId, nodeId: w.videoLayer, nodeType: "layer", revision: args.revision, cursor: args.cursor, window: null, coverage: "clip", analyzedFrames: 20, lastFrameMs: 1900 });
    expect([m.frameTimesMs[0], m.frameTimesMs.at(-1)]).toEqual([0, 1900]); expect(m.largestChangesMs).toContain(1000);
    expect(m.sourceRevision).not.toBe(createHash("sha256").update(CLIP).digest("hex"));
    expect(sampler.files).toEqual([realpathSync(storeFile(payloadOf(w.video).media.path))]);
    expect(stored(w.canvasId)).toEqual(before); expect(remote.ordinary).toBe(0); expect(ordinaryPeers).toEqual({ grants: 0, peers: 0 });
    const call = async (ids: string[], extra?: Record<string, unknown>) => { fresh(both.token); await tab.ok(ids, extra); return motionOut(both.token, await api.argsOf(both.token, tab.tabId)); };
    for (const [id, type] of [[w.gifLayer, "layer"], [w.assetLayer, "layer"], [w.looseVideo, "item"], [w.looseGif, "item"], [w.looseAsset, "item"]] as const) {
      const r = delivered(await call([id]), SECRETS(w)); expect(r, id).toMatchObject({ nodeId: id, nodeType: type, coverage: "clip" }); expect(r.frameTimesMs.length, id).toBeGreaterThan(1);
    }
    expect((await api.listOf(cookie)).find((c) => c.id === both.id)!.images).toMatchObject({ count: 6 });

    // Poster refused, dangling ungroup ok, converted poster->card ok, exploded part visibility, non-media assets & invalid targets refused.
    refused(await call([w.posterLayer]), "not_one_clip", SECRETS(w));
    await edit(w, (doc) => {
      const grp = groupNodes(doc, [w.looseStill], "Syn", LOCAL), fork = new Doc();
      applyUpdate(fork, encodeStateAsUpdate(doc)); const vec = encodeStateVector(doc);
      ungroup(doc, grp, LOCAL); setGroup(fork, [w.looseVideo], grp, LOCAL); applyUpdate(doc, encodeStateAsUpdate(fork, vec));
    });
    expect(delivered(await call([w.looseVideo]), SECRETS(w))).toMatchObject({ nodeId: w.looseVideo, nodeType: "item" });
    await edit(w, (doc) => applyMembership(doc, orderMembership(doc, [planLayerToCard(doc, w.posterLayer, w.video as never, { title: "c", cover: null, width: 80, height: 60 } as never) as never]) as never, LOCAL));
    expect(delivered(await call([w.posterLayer]), SECRETS(w))).toMatchObject({ nodeId: w.posterLayer, nodeType: "item" });
    expect(sampler.files.at(-1)).toBe(realpathSync(storeFile(payloadOf(w.video).media.path)));

    const kit = kitItem("Secret kit title", OPEN); let card = "", part = "", grp = "";
    await edit(w, (doc) => { card = placeItem(doc, { itemId: kit.id, itemKind: kit.kind, x: 1400, y: -600, width: 80, height: 60, parts: ["assets[0]"] } as never, LOCAL); part = explode(doc, card, LOCAL)[0]!; });
    const kSec = [...SECRETS(w), "Secret kit title", kit.id];
    expect(delivered(await call([part]), kSec)).toMatchObject({ nodeId: part, nodeType: "item", coverage: "clip" });
    await edit(w, (doc) => setVisible(doc, [card], false, LOCAL)); refused(await call([part]), "not_one_clip", kSec);
    await edit(w, (doc) => { setVisible(doc, [card], true, LOCAL); (doc.getMap("artboards").get(card) as YMap<unknown>).set("opacity", 0); }); refused(await call([part]), "not_one_clip", kSec);
    await edit(w, (doc) => { (doc.getMap("artboards").get(card) as YMap<unknown>).set("opacity", 1); grp = groupNodes(doc, [card], "Syn", LOCAL); }); delivered(await call([part]), kSec);
    await edit(w, (doc) => setVisible(doc, [grp], false, LOCAL)); refused(await call([part]), "not_one_clip", kSec);

    writeFileSync(join(lib, "mark.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    for (const [kind, media] of [["svg", { root: "library", path: "mark.svg" }], ["file", upload(CLIP)]] as const) {
      const item = store().putItem({ ...imageItem(`Secret ${kind}`, OPEN, REAL_JPEG), assets: [{ label: kind, role: "logo", kind, media, poster: null, width: 64, height: 36, durationS: null, sourceUrl: null, chapterStart: null, tags: [] }] } as unknown as StashItem);
      let cId = ""; await edit(w, (doc) => { cId = placeItem(doc, { itemId: item.id, itemKind: item.kind, x: 1600, y: -600, width: 80, height: 60, part: "assets[0]" } as never, LOCAL); });
      refused(await call([cId]), "not_one_clip", [...SECRETS(w), `Secret ${kind}`, item.id]);
    }
    const prevCalls = sampler.calls;
    for (const [ids, code, extra] of [
      [[], "no_selection"], [[w.videoLayer], "not_one_clip", { overflow: 1 }], [[w.videoLayer, w.gifLayer], "not_one_clip"], [[w.videoLayer, w.looseVideo], "not_one_clip"],
      [[w.frameId], "not_one_clip"], [["no-such-node"], "not_one_clip"], [[w.stillLayer], "not_one_clip"], [[w.looseStill], "not_one_clip"],
      [[w.hiddenLayer], "not_one_clip"], [[w.clearLayer], "not_one_clip"], [[w.outsideLayer], "not_one_clip"], [[w.inHiddenFrame], "not_one_clip"],
      [[w.headline], "not_one_clip"], [[w.unclearedLayer], "not_cleared"], [[w.looseUncleared], "not_cleared"],
    ] as [string[], string, Record<string, unknown>?][]) refused(await call(ids, extra), code, SECRETS(w));
    await edit(w, (doc) => setVisible(doc, [w.looseVideo], false, LOCAL)); refused(await call([w.looseVideo]), "not_one_clip", SECRETS(w));
    store().putItem({ ...w.long, payload: { ...(w.long.payload as object), media: { root: "remote", url: "https://example.test/secret-remote.mp4" } } } as StashItem);
    refused(await call([w.looseLong]), "no_local_source", [...SECRETS(w), "secret-remote"]);
    unlinkSync(storeFile(payloadOf(w.gif).media.path));
    refused(await call([w.gifLayer]), "no_local_source", SECRETS(w)); refused(await call([w.looseGif]), "no_local_source", SECRETS(w));
    store().putItem({ ...w.video, payload: { ...(w.video.payload as object), media: upload(CLIP) } } as StashItem);
    refused(await call([w.videoLayer]), "not_one_clip", SECRETS(w));
    expect(sampler.calls).toBe(prevCalls); settled();
  }, 120000);

  it("checks source proof/digest/size/grant/freshness races, sampler failures, windows, partial scans & shared cost/caps", async () => {
    const w = await world(), { o, tab, args } = await ready(w, [w.videoLayer]);
    sampler.during = async () => { store().putItem({ ...w.video, rights: EDUCATIONAL } as StashItem); };
    refused(await motionOut(o.token, args), "not_cleared", SECRETS(w)); store().putItem(w.video);
    sampler.during = async () => { store().putItem({ ...w.video, payload: { ...(w.video.payload as object), media: upload(CLIP) } } as StashItem); };
    refused(await motionOut(o.token, args), "not_one_clip", SECRETS(w));
    await tab.ok([w.looseGif]);
    sampler.during = async () => { store().putItem({ ...w.gif, payload: { ...(w.gif.payload as object), media: upload(GIF) } } as StashItem); };
    refused(await motionOut(o.token, await api.argsOf(o.token, tab.tabId)), "stale_revision", SECRETS(w));

    // Same-mtime byte edit + 150 MiB cap before hashing.
    const w2 = await world(), r2 = await ready(w2, [w2.videoLayer]), file = storeFile(payloadOf(w2.video).media.path), T = new Date("2026-12-01T00:00:00Z");
    utimesSync(file, T, T); const before = statSync(file);
    sampler.during = async () => { const b = Buffer.from(CLIP); b[b.length - 5] = b[b.length - 5]! ^ 1; writeFileSync(file, b); utimesSync(file, T, T); };
    refused(await motionOut(r2.o.token, r2.args), "stale_revision", SECRETS(w2));
    expect({ size: statSync(file).size, mtimeMs: statSync(file).mtimeMs }).toEqual({ size: before.size, mtimeMs: before.mtimeMs });
    expect(readFileSync(file).equals(CLIP)).toBe(false);

    const w3 = await world(); truncateSync(storeFile(payloadOf(w3.gif).media.path), 150 * 1024 * 1024 + 1);
    Object.assign(fsGate, { suffix: payloadOf(w3.gif).media.path, nth: 1, calls: 0, reached: false, gate: new Promise<void>(() => {}) });
    sampler.calls = 0; sampler.during = null;
    const r3 = await ready(w3, [w3.gifLayer]);
    refused(await motionOut(r3.o.token, r3.args), "too_large", SECRETS(w3));
    expect([fsGate.calls, sampler.calls]).toEqual([0, 0]); fsGate.gate = null;

    // Final-digest mutations & withdrawing motion grant during peer/sampling/digest.
    for (const [code, mutate] of [
      ["stale_revision", async (x: World) => { await edit(x, (doc) => setText(doc, x.headline, "EDIT IN DIGEST", LOCAL)); await pause(200); }],
      ["not_cleared", async (x: World) => { store().putItem({ ...x.video, rights: EDUCATIONAL } as StashItem); }],
      ["not_one_clip", async (x: World) => { store().putItem({ ...x.video, payload: { ...(x.video.payload as object), media: upload(CLIP) } } as StashItem); }],
    ] as [string, (x: World) => Promise<void>][]) {
      const wd = await world(), rd = await ready(wd, [wd.videoLayer]), g = deferred();
      Object.assign(fsGate, { suffix: payloadOf(wd.video).media.path, nth: 2, calls: 0, reached: false, gate: g.promise });
      sampler.calls = 0; const call = motionOut(rd.o.token, rd.args);
      await until(() => fsGate.reached, "final digest"); await mutate(wd); g.resolve();
      refused(await call, code, SECRETS(wd)); expect(sampler.calls).toBe(1); expect(findObs(rd.o.token).images).toMatchObject({ count: 0 });
    }
    fsGate.gate = null;
    for (const at of ["peer", "sampling", "digest"] as const) {
      const wg = await world(), rg = await ready(wg, [wg.videoLayer]), c = findObs(rg.o.token), g = deferred();
      if (at === "peer") peerHook.gate = g.promise;
      if (at === "sampling") sampler.gate = g.promise;
      if (at === "digest") Object.assign(fsGate, { suffix: payloadOf(wg.video).media.path, nth: 2, calls: 0, reached: false, gate: g.promise });
      const opens = peerHook.opens, sc = sampler.calls, call = motionOut(rg.o.token, rg.args);
      if (at === "peer") await until(() => peerHook.opens === opens + 1, "peer load");
      if (at === "sampling") await until(() => sampler.calls === sc + 1, "sampling");
      if (at === "digest") await until(() => fsGate.reached, "final digest");
      delete c.motion; g.resolve(); assertGeneric(await call); expect(c.images).toMatchObject({ count: 0 }); c.motion = true;
      peerHook.gate = null; sampler.gate = null; fsGate.gate = null;
      await until(() => pixelStateForTests().flights === 0 && observerStateForTests().peers === 0, "released");
    }

    // Selection/focus/peer/heartbeat/expiry during sampling.
    const wf = await world(), rf = await ready(wf, [wf.videoLayer]);
    sampler.during = async () => { await rf.tab.ok([wf.gifLayer]); await rf.tab.ok([wf.videoLayer]); };
    refused(await motionOut(rf.o.token, rf.args), "stale_selection", SECRETS(wf)); await until(() => pixelStateForTests().flights === 0, "settled");
    sampler.during = async () => { await rf.tab.ok([wf.videoLayer], { focused: false }); await pause(50); };
    refused(await motionOut(rf.o.token, await api.argsOf(rf.o.token, rf.tab.tabId)), "tab_not_live", SECRETS(wf)); await until(() => pixelStateForTests().flights === 0, "settled");
    await rf.tab.ok([wf.videoLayer]);
    sampler.during = async () => { sync.hocuspocus.closeConnections(); await pause(100); };
    refused(await motionOut(rf.o.token, await api.argsOf(rf.o.token, rf.tab.tabId)), "render_failed", SECRETS(wf)); sampler.during = null;

    const wh = await world(), rh = await ready(wh, [wh.videoLayer]), g1 = gatedSampler();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }); vi.setSystemTime(Date.now() + 13_000);
    const ch = motionOut(rh.o.token, rh.args), sc1 = sampler.calls;
    await until(() => sampler.calls > sc1, "sampling"); vi.setSystemTime(Date.now() + 3_000); await pause(2_500);
    await rh.tab.ok([wh.videoLayer]); g1.open(); refused(await ch, "tab_not_live", SECRETS(wh));
    vi.useRealTimers(); await until(() => pixelStateForTests().flights === 0, "settled");

    const g2 = gatedSampler(); findObs(rh.o.token).expires = Date.now() + 800;
    const sc2 = sampler.calls, ce = motionOut(rh.o.token, await api.argsOf(rh.o.token, rh.tab.tabId));
    await until(() => sampler.calls === sc2 + 1, "sampling 2"); await pause(1_200); g2.open();
    assertGeneric(await ce); await until(() => pixelStateForTests().flights === 0 && observerStateForTests().peers === 0, "released");
    sampler.gate = null;

    // Sampler failures, windows, partial scans & shared flights/slot/6-cap with pixels.
    const ws = await world(), rs = await ready(ws, [ws.videoLayer]);
    const callWin = async (window?: { startMs: number; endMs: number }) => { fresh(rs.o.token); return motionOut(rs.o.token, { ...(await api.argsOf(rs.o.token, rs.tab.tabId)), ...(window ? { window } : {}) }); };
    tools.missing = true; sampler.calls = 0; refused(await callWin(), "sampler_unavailable", SECRETS(ws)); expect(sampler.calls).toBe(0); tools.missing = false;
    const meta = { kind: "sampled", columns: 1, frameTimesMs: [0], analyzedFrames: 1, largestChangesMs: [], lastFrameMs: 0, coverage: "clip" };
    for (const [forge, code, ex] of [
      [async () => ({ ok: true, jpeg: Buffer.from("not a jpeg"), motion: meta }), "render_failed", []],
      [async () => ({ ok: true, jpeg: jpegOf(2048, 2048), motion: meta }), "render_failed", []],
      [async () => ({ ok: true, jpeg: jpegOf(1024, 1024, 1_600_000), motion: meta }), "too_large", []],
      [async () => { throw new Error("ffmpeg said /secret/path.mp4 failed"); }, "render_failed", ["/secret/path"]],
    ] as [typeof sampler.forge, string, string[]][]) { sampler.forge = forge; refused(await callWin(), code, [...SECRETS(ws), ...ex]); }
    sampler.forge = null; deadline.ms = 400; gatedSampler(); const t0 = Date.now();
    refused(await callWin(), "render_failed", SECRETS(ws)); expect(Date.now() - t0).toBeLessThan(5_000);
    await until(() => pixelStateForTests().flights === 0, "cancelled"); expect(sampler.aborted).toBeGreaterThan(0); deadline.ms = null; sampler.gate = null;
    const broken = videoItem("Secret broken title", OPEN, EMPTY_MP4); let brokenId = "";
    await edit(ws, (doc) => { brokenId = placeItem(doc, { itemId: broken.id, itemKind: "video", x: 2000, y: -600, width: 80, height: 60 } as never, LOCAL); });
    await rs.tab.ok([brokenId]); refused(await callWin(), "render_failed", [...SECRETS(ws), "Secret broken title"]);
    expect((await api.listOf(rs.cookie)).find((c) => c.id === rs.o.id)!.images).toMatchObject({ count: 0 });

    await rs.tab.ok([ws.videoLayer]);
    expect(delivered(await callWin({ startMs: 1000, endMs: 1050 }))).toMatchObject({ window: { startMs: 1000, endMs: 1050 }, coverage: "window", frameTimesMs: [1000], analyzedFrames: 1, columns: 1 });
    expect(delivered(await callWin({ startMs: 500, endMs: 1000 })).frameTimesMs).toEqual([500, 600, 700, 800, 900]);
    refused(await callWin({ startMs: 1010, endMs: 1050 }), "window_empty", SECRETS(ws));
    refused(await callWin({ startMs: 5000, endMs: 6000 }), "window_empty", SECRETS(ws));
    await rs.tab.ok([ws.looseLong]);
    expect(delivered(await callWin())).toMatchObject({ coverage: "partial", analyzedFrames: 1800, resumeAtMs: 18_000 });

    // Shared flight dedup, revoke/abort callers, slot sharing with pixels & shared 6/min cap.
    const cSh = api.session(), a = await api.pairObserver(cSh, ws.canvasId, { pixels: true, motion: true }), b = await api.pairObserver(cSh, ws.canvasId, { pixels: true, motion: true }), c = await api.pairObserver(cSh, ws.canvasId, { pixels: true, motion: true });
    const tSh = pub(cSh, ws.canvasId); await tSh.ok([ws.videoLayer]); const aSh = await api.argsOf(a.token, tSh.tabId), win = { startMs: 0, endMs: 1000 };
    sampler.calls = 0; let gs = gatedSampler();
    const f1 = motionOut(a.token, { ...aSh, window: win }); await until(() => sampler.calls === 1, "sampling");
    const f2 = motionOut(b.token, { ...aSh, window: { ...win } }); await until(() => pixelStateForTests().callers === 2, "joined");
    refused(await motionOut(c.token, { ...aSh, window: { startMs: 0, endMs: 999 } }), "busy");
    refused(await motionOut(c.token, aSh), "busy");
    gs.open(); delivered(await f1); delivered(await f2); expect(sampler.calls).toBe(1);

    gs = gatedSampler(); const r1 = motionOut(a.token, aSh), r2m = motionOut(b.token, aSh);
    await until(() => pixelStateForTests().callers === 2 && sampler.calls === 2, "both joined");
    expect((await api.revoke(cSh, a.id)).status).toBe(200); await until(() => pixelStateForTests().callers === 1, "revoked left", 8_000);
    gs.open(); assertGeneric(await r1); delivered(await r2m);

    gs = gatedSampler(); const sb = new AbortController(), sc = new AbortController();
    const aborts = [motion(b.token, aSh, sb.signal), motion(c.token, aSh, sc.signal)];
    await until(() => pixelStateForTests().callers === 2 && sampler.calls === 3, "joined for abort");
    sb.abort(); sc.abort(); await until(() => sampler.aborted >= 1, "aborted");
    for (const r of await Promise.allSettled(aborts)) if (r.status === "fulfilled") expect((await parseOutcome(r.value)).image).toBeUndefined();
    await until(() => pixelStateForTests().flights === 0 && observerStateForTests().peers === 0, "released");

    const pics = await ready(ws, [ws.textFrame]), clip = await ready(ws, [ws.videoLayer]), bg = gatedBrowser();
    browser.calls.length = 0; const pic = pixels(pics.o.token, pics.args); await until(() => browser.calls.length === 1, "pic capture");
    refused(await motionOut(clip.o.token, clip.args), "busy"); bg.open(); expect((await parseOutcome(await pic)).blocks).toEqual(["text", "image"]);
    await until(() => pixelStateForTests().flights === 0, "pic settled");
    sampler.gate = null; const sg = gatedSampler(), prev = sampler.calls;
    const sheet = motionOut(clip.o.token, clip.args); await until(() => sampler.calls === prev + 1, "clip capture");
    expect((await parseOutcome(await pixels(pics.o.token, await api.argsOf(pics.o.token, pics.tab.tabId)))).refusal).toBe("busy");
    sg.open(); delivered(await sheet);

    sampler.gate = null; const lim = await ready(ws, [ws.videoLayer]);
    for (let i = 0; i < 3; i++) expect((await motion(lim.o.token, lim.args)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await pixels(lim.o.token, { ...lim.args, cursor: "x" })).status).toBe(200);
    const seen = (await api.listOf(lim.cookie)).find((x) => x.id === lim.o.id)!.lastSeen; await pause(5);
    for (const over of [await motion(lim.o.token, lim.args), await pixels(lim.o.token, lim.args)]) { expect(over.status).toBe(429); expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0); }
    expect((await api.listOf(lim.cookie)).find((x) => x.id === lim.o.id)).toMatchObject({ lastSeen: seen, images: { count: 3 } });
    expect((await api.readLive(lim.o.token)).tabs).toHaveLength(1); settled();
  }, 180000);
});
