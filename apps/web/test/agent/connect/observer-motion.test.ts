// @vitest-environment node
// Observer motion (2026-12-12): an observer created with `pixels: true, motion: true` gets view_live_motion, a timed
// contact sheet of the source clip behind the one selected video or GIF in the active tab. Real Connect routes, a test
// sync server, the real observe peer, the real source proof and the real ffmpeg sampler on synthetic clips made here.
// The sampler can be held at a gate, run a step while it samples, or return a forged result; ffmpeg can be "missing".
// Synthetic ids, titles and clips only.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeSnapshot, encodeStateAsUpdate, encodeStateVector, snapshot, type Map as YMap } from "yjs";
import type { RenderRequest, RenderResult } from "@stash/maker/export";

const lib = mkdtempSync(join(dirname(process.env.STASH_DB!), "motion-library-"));
writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [] }));
mkdirSync(join(lib, "fonts"), { recursive: true });
process.env.STASH_DATA_HOME = lib;

const remote = vi.hoisted(() => ({ ordinary: 0 }));
const peerHook = vi.hoisted(() => ({ opens: 0, fail: 0, gate: null as Promise<void> | null }));
vi.mock("@stash/agent/remote", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/agent/remote")>();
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
// The sampler: counted; optionally held at a gate (rejects when its signal aborts), runs `during` first, or returns a
// forged result instead of sampling.
type SampleArgs = [file: string, window?: { startMs: number; endMs: number }, signal?: AbortSignal];
const sampler = vi.hoisted(() => ({
  calls: 0, files: [] as string[], windows: [] as unknown[], aborted: 0,
  gate: null as Promise<void> | null, during: null as null | (() => Promise<void>), forge: null as null | ((...a: SampleArgs) => Promise<unknown>),
}));
vi.mock("@/agent-server/motion-samples", async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const inner = real.sampleMotionResult as ((...a: SampleArgs) => Promise<unknown>) | undefined;
  return {
    ...real,
    sampleMotionResult: async (...a: SampleArgs) => {
      sampler.calls++; sampler.files.push(a[0]); sampler.windows.push(a[1] ?? null);
      const signal = a[2];
      signal?.addEventListener("abort", () => { sampler.aborted++; }, { once: true });
      if (sampler.during) await sampler.during();
      if (sampler.gate) await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("sampling cancelled"));
        signal?.addEventListener("abort", () => reject(new Error("sampling cancelled")), { once: true });
        void sampler.gate!.then(resolve);
      });
      if (sampler.forge) return sampler.forge(...a);
      if (!inner) throw new Error("no sampler");
      return inner(...a);
    },
  };
});
const tools = vi.hoisted(() => ({ missing: false }));
vi.mock("@stash/maker/clip", async (orig) => {
  const real = await orig<typeof import("@stash/maker/clip")>();
  return { ...real, resolveFfmpeg: (...a: Parameters<typeof real.resolveFfmpeg>) => (tools.missing ? null : real.resolveFfmpeg(...a)) };
});
// The n-th digest read of one file can wait at a gate.
const fsGate = vi.hoisted(() => ({ path: "", nth: 2, calls: 0, reached: false, gate: null as Promise<void> | null }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  const { Readable } = await import("node:stream");
  const createReadStream = ((path: string, opts?: Parameters<typeof real.createReadStream>[1]) => {
    if (fsGate.gate && path === fsGate.path && ++fsGate.calls === fsGate.nth) {
      const gate = fsGate.gate;
      fsGate.reached = true;
      return Readable.from((async function* () { await gate; yield* real.createReadStream(path, opts); })());
    }
    return real.createReadStream(path, opts);
  }) as typeof real.createReadStream;
  return { ...real, default: { ...real, createReadStream }, createReadStream };
});
const ordinaryPeers = vi.hoisted(() => ({ grants: 0, peers: 0 }));
vi.mock("@/agent-server/canvas-peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    openCanvasPeerGrant: (...a: Parameters<typeof real.openCanvasPeerGrant>) => { ordinaryPeers.grants++; return real.openCanvasPeerGrant(...a); },
    withCanvasPeer: (...a: Parameters<typeof real.withCanvasPeer>) => { ordinaryPeers.peers++; return real.withCanvasPeer(...a); },
  };
});
type Browser = (req: RenderRequest, deps?: { signal?: AbortSignal }) => Promise<RenderResult>;
const browser = vi.hoisted(() => ({ calls: [] as RenderRequest[], impl: null as unknown as Browser }));
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<object>()),
  renderPage: (req: RenderRequest, deps?: { signal?: AbortSignal }) => { browser.calls.push(req); return browser.impl(req, deps); },
}));

const { GET, POST } = await import("../../../src/app/api/agent/connect/route");
const { POST: mcp } = await import("../../../src/app/api/agent/connect/mcp/route");
const { GET: framePage } = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const { resetBrokerForTests, findObserverForTests } = await import("../../../src/agent-server/connect/broker").then((m) => ({
  ...m, findObserverForTests: (token: string) => m.authenticate(new Request("http://127.0.0.1/", { headers: { authorization: "Bearer " + token } }), "observer"),
}));
const { observerStateForTests } = await import("../../../src/agent-server/connect/observer");
const { pixelStateForTests } = await import("../../../src/agent-server/connect/observer-pixels");
const { startTestSync, fixtureGrant, withFixtureDoc } = await import("../../../../sync/test/fixture");
const { loadDocState, updateCount } = await import("../../../../sync/src/store");
const { addLayer, addText, applyMembership, canvasDocName, createFrame, explode, groupNodes, LOCAL, orderMembership, placeItem, planLayerToCard, setGroup, setText, setVisible, ungroup } = await import("@stash/doc");
const { UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { buildUserItem, ensurePersonalOwner, getIdentityStore, getStore, PERSONAL_WORKSPACE_ID, saveUpload } = await import("@stash/data");
const { CreateItemInputSchema } = await import("@stash/schema");
const { heldCount } = await import("@/maker/motion/server/snapshots");
const { inspectImage } = await import("@/agent-server/providers/types");
const contracts = (await import("@/contracts/live-canvas")) as unknown as { PIXELS_TOOL: string; LIVE_STALE_MS: number; MOTION_REFUSALS?: Record<string, string> };
const { PIXELS_TOOL } = contracts;
type Rights = import("@stash/schema").Rights;
type StashItem = import("@stash/schema").StashItem;

const LIVE = "get_live_canvas";
const MOTION = "view_live_motion";
const ORIGIN = "http://127.0.0.1:5912";
const url = ORIGIN + "/api/agent/connect";
const GENERIC = "the selection could not be viewed";
type Rpc = { result?: { tools?: { name: string }[]; isError?: boolean; content?: { type: string; text?: string; data?: string; mimeType?: string }[] }; error?: { code: number; message: string } };
type Tab = { tabId: string; state: string; cursor: string; revision: string; active: boolean; [k: string]: unknown };
type Live = { cursor: string; activeTabId: string | null; tabs: Tab[] };
type Meta = Record<string, unknown> & { tabId: string; nodeId: string; nodeType: string; revision: string; cursor: string; frameTimesMs: number[]; largestChangesMs: number[]; width: number; height: number };
type Outcome = { status: number; refusal?: string; revision?: string; meta?: Meta; image?: { data: string; mimeType: string }; text: string; isError?: boolean; blocks: string[]; body?: Record<string, unknown> };

const REAL_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z",
  "base64",
);
// Minimal ftyp + empty moov: sniffs as mp4, has no frame to decode.
const EMPTY_MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);
const jpegOf = (width: number, height: number, pad = 0) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03]), Buffer.alloc(pad), Buffer.from([0xff, 0xd9])]);
const OPEN: Rights = {
  use: "open-licence", educationalUse: true, commercialUse: true, redistribution: true, licence: "CC-BY-4.0",
  attribution: "Synthetic fixture.", note: "Synthetic motion fixture.", basis: "synthetic test stamp", setAt: "2026-12-12",
};
const EDUCATIONAL: Rights = { ...OPEN, use: "educational", commercialUse: false, redistribution: false, licence: undefined, basis: "owner stamp" };

// Synthetic clips, made once: 2 s at 10 fps (frames at 0, 100, ..., 1900 ms) with a moving block and a one-frame
// full-screen flash at 1000 ms; the same as a GIF; and a long clip of 1,900 frames at 100 fps for a partial scan.
const clips = mkdtempSync(join(dirname(process.env.STASH_DB!), "motion-clips-"));
const FF = "/opt/homebrew/bin/ffmpeg";
const ff = (args: string[]) => execFileSync(FF, ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
const MOVE = "drawbox=x='mod(t*40,64)':y=10:w=8:h=8:c=white:t=fill,drawbox=x=0:y=0:w=iw:h=ih:c=red:t=fill:enable='eq(n,10)'";
ff(["-f", "lavfi", "-i", "color=c=black:s=64x36:r=10:d=2", "-vf", MOVE, "-pix_fmt", "yuv420p", join(clips, "clip.mp4")]);
ff(["-f", "lavfi", "-i", "color=c=black:s=64x36:r=10:d=2", "-vf", MOVE, join(clips, "clip.gif")]);
ff(["-f", "lavfi", "-i", "color=c=black:s=32x18:r=100:d=19", "-vf", "drawbox=x='mod(t*100,32)':y=4:w=4:h=4:c=white:t=fill", "-pix_fmt", "yuv420p", join(clips, "long.mp4")]);
const CLIP = readFileSync(join(clips, "clip.mp4")), GIF = readFileSync(join(clips, "clip.gif")), LONG = readFileSync(join(clips, "long.mp4"));

const scope = () => ensurePersonalOwner(getIdentityStore());
const store = () => getStore(scope());
const upload = (bytes: Uint8Array) => ({ root: "store" as const, path: saveUpload(bytes, store()).path });
function videoItem(title: string, rights: Rights, bytes: Uint8Array = CLIP): StashItem {
  const item = buildUserItem(CreateItemInputSchema.parse({ kind: "video", title, payload: { media: upload(bytes), poster: upload(REAL_JPEG), width: 64, height: 36 } }));
  return store().putItem({ ...item, rights } as StashItem);
}
function imageItem(title: string, rights: Rights, bytes: Uint8Array): StashItem {
  const item = buildUserItem(CreateItemInputSchema.parse({ kind: "image", title, payload: { media: upload(bytes), width: 64, height: 36 } }));
  return store().putItem({ ...item, rights } as StashItem);
}
/** An image item whose first asset is a GIF. */
function gifAssetItem(title: string, rights: Rights): StashItem {
  const base = imageItem(title, rights, REAL_JPEG);
  const asset = { label: "gif", role: "shot", kind: "gif", media: upload(GIF), poster: null, width: 64, height: 36, durationS: null, sourceUrl: null, chapterStart: null, tags: [] };
  return store().putItem({ ...base, assets: [asset] } as unknown as StashItem);
}
/** A site template (an explodable kind) whose first asset is a GIF. */
function kitItem(title: string, rights: Rights): StashItem {
  const page = { name: "Home", media: { media: upload(REAL_JPEG), width: 64, height: 36 } };
  const item = buildUserItem(CreateItemInputSchema.parse({ kind: "site-template", title, payload: { demoUrl: "https://example.test/", pages: [page] } }));
  const asset = { label: "gif", role: "shot", kind: "gif", media: upload(GIF), poster: null, width: 64, height: 36, durationS: null, sourceUrl: null, chapterStart: null, tags: [] };
  return store().putItem({ ...item, rights, assets: [asset] } as unknown as StashItem);
}
const payloadOf = (item: StashItem) => item.payload as unknown as { media: { root: "store"; path: string }; poster?: { root: "store"; path: string } };
const storeFile = (path: string) => join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", path);

function req(body?: unknown, headers: Record<string, string> = {}, target = url, signal?: AbortSignal) {
  return new Request(target, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), signal, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });
}
const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;
const create = (cookie: string, body: Record<string, unknown>) => POST(req({ action: "create", name: "Agent", ...body }, cookie ? { cookie } : {}));
async function pair(cookie: string, canvasId: string, grant: { pixels?: boolean; motion?: boolean } = { pixels: true, motion: true }) {
  const res = await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId }, ...grant });
  expect(res.status, await res.clone().text()).toBe(200);
  const d = await res.json(); return { token: d.token as string, id: d.connection.id as string, connection: d.connection as Record<string, unknown> };
}
const revoke = (cookie: string, id: string) => POST(req({ action: "revoke", id }, { cookie }));
const listOf = async (cookie: string) => (await (await GET(req(undefined, { cookie }))).json()).connections as Record<string, unknown>[];
function mcpReq(token: string, method: string, params: unknown, signal?: AbortSignal) {
  return mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token }, ORIGIN + "/api/agent/connect/mcp", signal));
}
const instructionsOf = async (token: string) =>
  ((await (await mcpReq(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as { result: { instructions: string } }).result.instructions;
const toolsOf = async (token: string) => ((await (await mcpReq(token, "tools/list", {})).json()) as Rpc).result!.tools!.map((t) => t.name).sort();
async function read(token: string, args: Record<string, unknown> = {}): Promise<Live> {
  const res = await mcpReq(token, "tools/call", { name: LIVE, arguments: args });
  expect(res.status).toBe(200);
  const t = ((await res.json()) as Rpc).result!.content![0]!.text!;
  return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1)) as Live;
}
async function argsOf(token: string, tabId: string) {
  const t = (await read(token, { tabId })).tabs[0]!;
  return { tabId, revision: t.revision, cursor: t.cursor };
}
const motion = (token: string, args: Record<string, unknown>, signal?: AbortSignal) => mcpReq(token, "tools/call", { name: MOTION, arguments: args }, signal);
const pixels = (token: string, args: Record<string, unknown>, signal?: AbortSignal) => mcpReq(token, "tools/call", { name: PIXELS_TOOL, arguments: args }, signal);
async function outcome(res: Response): Promise<Outcome> {
  if (res.status !== 200) return { status: res.status, text: await res.text(), blocks: [] };
  const d = (await res.json()) as Rpc;
  const content = d.result?.content ?? [];
  const text = content.map((c) => c.text ?? "").join("\n") + (d.error?.message ?? "");
  const image = content.find((c) => c.type === "image");
  const out: Outcome = { status: 200, text, blocks: content.map((c) => c.type), ...(image ? { image: { data: image.data!, mimeType: image.mimeType! } } : {}), ...(d.result?.isError === undefined ? {} : { isError: d.result.isError }) };
  const first = content[0]?.text ?? "";
  if (first.startsWith(UNTRUSTED_PREFIX + "\n")) out.meta = JSON.parse(first.slice(UNTRUSTED_PREFIX.length + 1)) as Meta;
  else if (first.startsWith("{")) {
    const r = JSON.parse(first) as { refusal?: string; revision?: string };
    Object.assign(out, { body: r, refusal: r.refusal, ...(r.revision ? { revision: r.revision } : {}) });
  }
  return out;
}
/** A refusal: one text block, isError, the code with its fixed motion text, no image and nothing private. */
function refused(o: Outcome, code: string, secrets: string[] = [], revision?: string) {
  expect(o.status, o.text).toBe(200);
  expect(o.refusal, o.text).toBe(code);
  expect(o.isError, o.text).toBe(true);
  expect(o.blocks, o.text).toEqual(["text"]);
  const message = contracts.MOTION_REFUSALS?.[code];
  expect(typeof message, code).toBe("string");
  expect(o.body).toEqual({ refusal: code, message, ...(revision ? { revision } : {}) });
  expect(o.image).toBeUndefined();
  for (const s of secrets) expect(o.text).not.toContain(s);
}
function generic(o: Outcome) {
  expect(o.status, o.text).toBe(200);
  expect(o.isError, o.text).toBe(true);
  expect(o.blocks).toEqual(["text"]);
  expect(o.text).toBe(GENERIC);
  expect(o.image).toBeUndefined();
}
const META_KEYS = ["analyzedFrames", "columns", "coverage", "cursor", "evidenceOf", "frameTimesMs", "height", "largestChangesMs", "lastFrameMs", "nodeId", "nodeType", "revision", "sourceRevision", "tabId", "width", "window"];
/** A delivered contact sheet: untrusted meta then a real JPEG within the view caps; no item id, title or path. */
function delivered(o: Outcome, secrets: string[] = []) {
  expect(o.status, o.text).toBe(200);
  expect(o.isError, o.text).toBeUndefined();
  expect(o.blocks, o.text).toEqual(["text", "image"]);
  expect(o.image?.mimeType).toBe("image/jpeg");
  const bytes = Buffer.from(o.image!.data, "base64");
  const info = inspectImage(bytes);
  expect(info?.mime).toBe("image/jpeg");
  expect(Math.max(info!.width, info!.height)).toBeLessThanOrEqual(1024);
  expect(bytes.byteLength).toBeLessThanOrEqual(1_500_000);
  expect(o.meta).toMatchObject({ evidenceOf: "source_clip", width: info!.width, height: info!.height });
  expect(o.meta!.sourceRevision).toMatch(/^[0-9a-f]{64}$/);
  const keys = Object.keys(o.meta!).sort();
  expect(keys.filter((k) => k !== "resumeAtMs")).toEqual(META_KEYS);
  for (const s of secrets) expect(o.text).not.toContain(s);
  return o.meta!;
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what); await pause(5); }
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
async function replica(canvasId: string): Promise<Doc> {
  const u = await withFixtureDoc(sync.hocuspocus, canvasId, (doc) => encodeStateAsUpdate(doc));
  const d = new Doc(); applyUpdate(d, u); return d;
}
const revisionOf = (d: Doc) => createHash("sha256").update(encodeSnapshot(snapshot(d))).digest("hex");
function stored(canvasId: string) {
  const name = canvasDocName(PERSONAL_WORKSPACE_ID, canvasId), state = loadDocState(sync.db, name), d = new Doc();
  if (state) applyUpdate(d, state);
  const out = { revision: revisionOf(d), count: updateCount(sync.db, name) };
  d.destroy(); return out;
}

class Publisher {
  readonly tabId = randomUUID();
  seq = 0;
  constructor(readonly cookie: string, readonly canvasId: string) {}
  async ok(selectedIds: string[], extra: Record<string, unknown> = {}) {
    const revision = (extra.revision as string | undefined) ?? revisionOf(await replica(this.canvasId));
    const res = await POST(req({ action: "publishLiveCanvas", canvasId: this.canvasId, tabId: this.tabId, seq: ++this.seq, revision, selectedIds, overflow: 0, focused: true, visible: true, ...extra }, { cookie: this.cookie }));
    expect(res.status, await res.clone().text()).toBe(200);
  }
}

async function screenshot(r: RenderRequest): Promise<RenderResult> {
  const u = new URL(r.url);
  const [, , , canvasId, nodeId] = u.pathname.split("/");
  const res = await framePage(new Request(r.url, { headers: { host: u.host } }), { params: Promise.resolve({ canvasId: decodeURIComponent(canvasId!), nodeId: decodeURIComponent(nodeId!) }) });
  expect(res.status).toBe(200);
  return { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, Math.round(r.height * r.scale!) >> 8, Math.round(r.height * r.scale!) & 255, Math.round(r.width * r.scale!) >> 8, Math.round(r.width * r.scale!) & 255, 0x03, 0xff, 0xd9]), contentType: "image/jpeg", blocked: [] };
}
function gatedBrowser() {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  browser.impl = (r, deps) => new Promise((resolve, reject) => {
    deps?.signal?.addEventListener("abort", () => reject(new Error("export cancelled")), { once: true });
    void gate.then(() => screenshot(r)).then(resolve, reject);
  });
  return { open };
}
function gatedSampler() {
  let open!: () => void;
  sampler.gate = new Promise<void>((r) => { open = r; });
  return { open };
}

const layerOf = (item: StashItem, media: unknown, mediaKind: "image" | "video", part: string | null = null) => ({ itemId: item.id, itemKind: item.kind, part, media: media as never, mediaKind, item: item as never });
let seq = 0;
/**
 * Frame F (400x300): a video layer, its poster as a layer, an uploaded GIF layer, a GIF asset layer, a still layer, an
 * uncleared video layer, a hidden video layer, a transparent video layer and one outside the box. A hidden frame with
 * a video layer. A plain text frame for pictures. Loose items: the video, the GIF, the still, a long clip and an
 * uncleared video.
 */
async function world() {
  const canvasId = `motion-${++seq}`;
  fixtureGrant(canvasId);
  const video = videoItem("Secret clip title", OPEN);
  const gif = imageItem("Secret gif title", OPEN, GIF);
  const still = imageItem("Secret still title", OPEN, REAL_JPEG);
  const asset = gifAssetItem("Secret asset title", OPEN);
  const uncleared = videoItem("Secret uncleared title", EDUCATIONAL);
  const long = videoItem("Secret long title", OPEN, LONG);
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
    setVisible(doc, [hiddenLayer], false, LOCAL);
    ((doc.getMap("artboards").get(clearLayer) as YMap<unknown>)).set("opacity", 0);
    const hiddenFrame = createFrame(doc, { makeType: "ad", width: 400, height: 300, name: "Hidden frame", x: 0, y: 600 }, LOCAL);
    const inHiddenFrame = addLayer(doc, { frameId: hiddenFrame, x: 10, y: 10, width: 80, height: 60, ...layerOf(video, payloadOf(video).media, "video") }, LOCAL);
    setVisible(doc, [hiddenFrame], false, LOCAL);
    const textFrame = createFrame(doc, { makeType: "ad", width: 400, height: 300, name: "Text frame", background: "#ff0000", x: 1200, y: 0 }, LOCAL);
    const headline = addText(doc, { frameId: textFrame, x: 20, y: 20, width: 300, height: 60, text: "SECRET HEADLINE" }, LOCAL);
    const place = (item: StashItem, x: number, extra: Record<string, unknown> = {}) => placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y: -600, width: 80, height: 60, ...extra } as never, LOCAL);
    const looseVideo = place(video, 0), looseGif = place(gif, 200), looseStill = place(still, 400), looseLong = place(long, 600), looseUncleared = place(uncleared, 800);
    const looseAsset = place(asset, 1000, { part: "assets[0]" });
    return { frameId, videoLayer, posterLayer, gifLayer, assetLayer, stillLayer, unclearedLayer, hiddenLayer, clearLayer, outsideLayer, hiddenFrame, inHiddenFrame, textFrame, headline, looseVideo, looseGif, looseStill, looseLong, looseUncleared, looseAsset };
  });
  return { canvasId, video, gif, still, asset, uncleared, long, ...ids };
}
type World = Awaited<ReturnType<typeof world>>;
const SECRETS = (w: World) => [
  "Secret clip title", "Secret gif title", "Secret still title", "Secret asset title", "Secret uncleared title", "Secret long title", "Secret frame name", "SECRET HEADLINE",
  w.video.id, w.gif.id, w.still.id, w.asset.id, w.uncleared.id, w.long.id, payloadOf(w.video).media.path, payloadOf(w.gif).media.path, "uploads/", "/workspaces/",
];
const edit = (w: World, fn: (doc: Doc) => void) => withFixtureDoc(sync.hocuspocus, w.canvasId, fn);
async function ready(w: World, ids: string[], cookie = session(), grant?: { pixels?: boolean; motion?: boolean }) {
  const o = await pair(cookie, w.canvasId, grant);
  const tab = new Publisher(cookie, w.canvasId);
  await tab.ok(ids);
  return { cookie, o, tab, args: await argsOf(o.token, tab.tabId) };
}
function settled() {
  expect(pixelStateForTests()).toEqual({ flights: 0, callers: 0 });
  expect(observerStateForTests()).toMatchObject({ permits: 0, peers: 0 });
  expect(heldCount()).toBe(0);
}
/** Empties the pairing's image window, so a test can make more than six calls in a row (the 429 has its own test). */
const fresh = (token: string) => { (findObserverForTests(token) as unknown as { observed: { views: number[] } }).observed.views = []; };
const motionOf = (token: string) => findObserverForTests(token) as unknown as { motion?: true; images?: { count: number } };

beforeAll(async () => {
  sync = await startTestSync({ dbPath: process.env.STASH_CANVAS_DB!, resolveItem: (id, s) => getStore(s).getItem(id) as never });
  vi.stubGlobal("fetch", vi.fn(async (u: string) => {
    const id = decodeURIComponent(String(u).match(/canvases\/([^/]+)\/sync-grant/)![1]!);
    const grant = fixtureGrant(id);
    return Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt });
  }));
}, 30000);
afterAll(async () => { vi.unstubAllGlobals(); await sync?.stop(); rmSync(lib, { recursive: true, force: true }); rmSync(clips, { recursive: true, force: true }); });
beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_WEB_PORT", "5912"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests(); remote.ordinary = 0; ordinaryPeers.grants = 0; ordinaryPeers.peers = 0;
  Object.assign(peerHook, { opens: 0, fail: 0, gate: null }); deadline.ms = null; tools.missing = false;
  Object.assign(sampler, { calls: 0, files: [], windows: [], aborted: 0, gate: null, during: null, forge: null });
  Object.assign(fsGate, { path: "", nth: 2, calls: 0, reached: false, gate: null });
  browser.calls.length = 0; browser.impl = screenshot;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("grant, tools and instructions", () => {
  it("plain, pictures-only and motion pairings list their own tools and instructions; a direct call without the grant does nothing", async () => {
    const w = await world();
    const cookie = session();
    const plain = await pair(cookie, w.canvasId, {});
    const pics = await pair(cookie, w.canvasId, { pixels: true });
    const both = await pair(cookie, w.canvasId);
    expect(await toolsOf(plain.token)).toEqual([LIVE]);
    expect(await toolsOf(pics.token)).toEqual([LIVE, PIXELS_TOOL].sort());
    expect(await toolsOf(both.token)).toEqual([LIVE, "view_live_frame_motion", MOTION, PIXELS_TOOL].sort());
    expect(await instructionsOf(plain.token)).not.toContain(MOTION);
    expect(await instructionsOf(pics.token)).not.toContain(MOTION);
    expect(await instructionsOf(pics.token)).toMatch(/view_live_selection returns one JPEG/);
    expect(await instructionsOf(both.token)).toContain(MOTION);
    expect(both.connection).toMatchObject({ pixels: true, motion: true, images: { count: 0, lastAt: null } });
    expect(pics.connection.motion).toBeUndefined();
    const tab = new Publisher(cookie, w.canvasId);
    await tab.ok([w.videoLayer]);
    for (const o of [plain, pics]) {
      const out = await outcome(await motion(o.token, await argsOf(o.token, tab.tabId)));
      expect(out.isError).toBe(true);
      expect(out.image).toBeUndefined();
      expect(out.text).toMatch(/not found/);
    }
    expect(sampler.calls).toBe(0);
    const rows = await listOf(cookie);
    expect(rows.find((r) => r.id === both.id)).toMatchObject({ motion: true });
    expect(Object.keys(rows.find((r) => r.id === pics.id)!).sort()).toEqual(["expires", "goal", "id", "images", "kind", "lastSeen", "name", "pixels", "scope"]);
    expect(Object.keys(rows.find((r) => r.id === plain.id)!).sort()).toEqual(["expires", "goal", "id", "kind", "lastSeen", "name", "scope"]);
  }, 30000);

  it("motion without pixels, motion on other kinds and malformed windows are refused", async () => {
    const w = await world();
    const cookie = session();
    const canvas = { type: "canvas", canvasId: w.canvasId };
    for (const grant of [{ motion: true }, { motion: true, pixels: false }, { motion: false }]) {
      expect((await create(cookie, { kind: "observer", scope: canvas, ...grant })).status, JSON.stringify(grant)).toBe(400);
    }
    for (const kind of ["mcp", "companion"]) for (const motionFlag of [true, false]) {
      expect((await create(cookie, { kind, scope: canvas, pixels: true, motion: motionFlag })).status).toBe(400);
      expect((await create(cookie, { kind, scope: canvas, motion: motionFlag })).status).toBe(400);
    }
    // The shape is checked before the request conditions: an unregistered canvas (403 on its own) is still 400 here.
    const unknown = { type: "canvas", canvasId: "motion-not-registered" };
    expect((await create(cookie, { kind: "observer", scope: unknown, pixels: true, motion: true })).status).toBe(403);
    for (const grant of [{ motion: true }, { motion: true, pixels: false }, { motion: false }]) {
      const res = await create(cookie, { kind: "observer", scope: unknown, ...grant });
      expect(res.status, JSON.stringify(grant)).toBe(400);
    }
    expect(await listOf(cookie)).toEqual([]);
    const { o, args } = await ready(w, [w.videoLayer], cookie);
    const bad: [string, Record<string, unknown>][] = [
      ["extra argument", { ...args, frameId: w.frameId }],
      ["window extra key", { ...args, window: { startMs: 0, endMs: 100, fps: 2 } }],
      ["window empty length", { ...args, window: { startMs: 100, endMs: 100 } }],
      ["window reversed", { ...args, window: { startMs: 200, endMs: 100 } }],
      ["window negative", { ...args, window: { startMs: -1, endMs: 100 } }],
      ["window fraction", { ...args, window: { startMs: 0.5, endMs: 100 } }],
      ["window missing end", { ...args, window: { startMs: 0 } }],
      ["no cursor", { tabId: args.tabId, revision: args.revision }],
    ];
    for (const [label, a] of bad) {
      fresh(o.token);
      const out = await outcome(await motion(o.token, a));
      expect(out.isError, label).toBe(true);
      expect(out.text, label).toMatch(/^MCP error -32602: Input validation error: Invalid arguments for tool view_live_motion/);
      expect(out.image, label).toBeUndefined();
    }
    expect(sampler.calls).toBe(0);
  }, 30000);
});

describe("one clip of the active tab", () => {
  it("a video layer gives a timed contact sheet of its source clip, bound to tab, revision and cursor, and counts it", async () => {
    const w = await world();
    const { cookie, o, args } = await ready(w, [w.videoLayer]);
    const before = stored(w.canvasId);
    const m = delivered(await outcome(await motion(o.token, args)), SECRETS(w));
    expect(m).toMatchObject({ tabId: args.tabId, nodeId: w.videoLayer, nodeType: "layer", revision: args.revision, cursor: args.cursor, window: null, coverage: "clip", analyzedFrames: 20, lastFrameMs: 1900 });
    expect(m.frameTimesMs[0]).toBe(0);
    expect(m.frameTimesMs.at(-1)).toBe(1900);
    expect(m.largestChangesMs).toContain(1000);
    // An opaque hash of the proven source, never the clip's own digest.
    expect(m.sourceRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(m.sourceRevision).not.toBe(createHash("sha256").update(CLIP).digest("hex"));
    expect(sampler.files).toEqual([storeFile(payloadOf(w.video).media.path)]);
    const row = (await listOf(cookie)).find((c) => c.id === o.id)!;
    expect(row.images).toMatchObject({ count: 1 });
    expect(stored(w.canvasId)).toEqual(before);
    expect(remote.ordinary).toBe(0);
    expect(ordinaryPeers).toEqual({ grants: 0, peers: 0 });
    settled();
  }, 30000);

  it("an uploaded GIF (an image item) and a GIF asset are clips by their file type; a loose video and GIF item too", async () => {
    const w = await world();
    expect(w.gif.kind).toBe("image");
    const cookie = session();
    const o = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    for (const [id, type] of [[w.gifLayer, "layer"], [w.assetLayer, "layer"], [w.looseVideo, "item"], [w.looseGif, "item"], [w.looseAsset, "item"]] as const) {
      await tab.ok([id]);
      const m = delivered(await outcome(await motion(o.token, await argsOf(o.token, tab.tabId))), SECRETS(w));
      expect(m, id).toMatchObject({ nodeId: id, nodeType: type, coverage: "clip" });
      expect(m.frameTimesMs.length, id).toBeGreaterThan(1);
    }
    expect((await listOf(cookie)).find((c) => c.id === o.id)!.images).toMatchObject({ count: 5 });
    settled();
  }, 60000);

  it("a selected poster is never upgraded to its video; the actual video layer is", async () => {
    const w = await world();
    const { o, tab, args } = await ready(w, [w.posterLayer]);
    refused(await outcome(await motion(o.token, args)), "not_one_clip", SECRETS(w));
    expect(sampler.calls).toBe(0);
    await tab.ok([w.videoLayer]);
    delivered(await outcome(await motion(o.token, await argsOf(o.token, tab.tabId))));
    settled();
  }, 30000);

  it("a loose clip that names a group ungrouped by a concurrent peer reads as ungrouped and is viewed", async () => {
    const w = await world();
    let group = "";
    await edit(w, (doc) => {
      // The merge in packages/doc/test/reference-groups-peers.test.ts (BLOCK 2): one peer ungroups while another adds
      // the clip to the same group, so the clip keeps the id of a group that is gone.
      group = groupNodes(doc, [w.looseStill], "Syn group", LOCAL);
      const fork = new Doc();
      applyUpdate(fork, encodeStateAsUpdate(doc));
      const vector = encodeStateVector(doc);
      ungroup(doc, group, LOCAL);
      setGroup(fork, [w.looseVideo], group, LOCAL);
      applyUpdate(doc, encodeStateAsUpdate(fork, vector));
    });
    await edit(w, (doc) => {
      expect(doc.getMap("sections").has(group)).toBe(false);
      expect((doc.getMap("artboards").get(w.looseVideo) as YMap<unknown>).get("parentId")).toBe(group);
    });
    const { o, args } = await ready(w, [w.looseVideo]);
    const m = delivered(await outcome(await motion(o.token, args)), SECRETS(w));
    expect(m).toMatchObject({ nodeId: w.looseVideo, nodeType: "item" });
    settled();
  }, 30000);

  it("a loose item made from a poster layer reads its current item, not the stale layer media it kept", async () => {
    const w = await world();
    await edit(w, (doc) => {
      const step = planLayerToCard(doc, w.posterLayer, w.video as never, { title: "c", cover: null, width: 80, height: 60 } as never);
      if (typeof step === "string") throw new Error(step);
      const plan = orderMembership(doc, [step]);
      if (typeof plan === "string") throw new Error(plan);
      applyMembership(doc, plan, LOCAL);
      const node = doc.getMap("artboards").get(w.posterLayer) as YMap<unknown>;
      expect(node.get("type")).toBe("item");
      expect(node.get("mediaKind")).toBe("image");
      expect((node.get("media") as { path: string }).path).toBe(payloadOf(w.video).poster!.path);
    });
    const { o, args } = await ready(w, [w.posterLayer]);
    const m = delivered(await outcome(await motion(o.token, args)), SECRETS(w));
    expect(m).toMatchObject({ nodeId: w.posterLayer, nodeType: "item" });
    expect(sampler.files).toEqual([storeFile(payloadOf(w.video).media.path)]);
    settled();
  }, 30000);

  it("an exploded clip part of a visible card is viewed; under a hidden or transparent card, or a card in a hidden section, it is not", async () => {
    const w = await world();
    const kit = kitItem("Secret kit title", OPEN);
    let card = "", part = "", group = "";
    await edit(w, (doc) => {
      card = placeItem(doc, { itemId: kit.id, itemKind: kit.kind, x: 1400, y: -600, width: 80, height: 60, parts: ["assets[0]"] } as never, LOCAL);
      part = explode(doc, card, LOCAL)[0]!;
      const node = doc.getMap("artboards").get(part) as YMap<unknown>;
      expect([node.get("parentId"), node.get("part")]).toEqual([card, "assets[0]"]);
    });
    const secrets = [...SECRETS(w), "Secret kit title", kit.id];
    const { o, tab } = await ready(w, [part]);
    const call = async () => { fresh(o.token); await tab.ok([part]); return outcome(await motion(o.token, await argsOf(o.token, tab.tabId))); };
    expect(delivered(await call(), secrets)).toMatchObject({ nodeId: part, nodeType: "item", coverage: "clip" });
    // The card hidden, then transparent.
    await edit(w, (doc) => setVisible(doc, [card], false, LOCAL));
    refused(await call(), "not_one_clip", secrets);
    await edit(w, (doc) => { setVisible(doc, [card], true, LOCAL); (doc.getMap("artboards").get(card) as YMap<unknown>).set("opacity", 0); });
    refused(await call(), "not_one_clip", secrets);
    // The card in a section: visible, then hidden.
    await edit(w, (doc) => {
      (doc.getMap("artboards").get(card) as YMap<unknown>).set("opacity", 1);
      group = groupNodes(doc, [card], "Syn group", LOCAL);
      expect((doc.getMap("artboards").get(card) as YMap<unknown>).get("parentId")).toBe(group);
      expect((doc.getMap("artboards").get(part) as YMap<unknown>).get("parentId")).toBe(card);
    });
    delivered(await call(), secrets);
    await edit(w, (doc) => setVisible(doc, [group], false, LOCAL));
    refused(await call(), "not_one_clip", secrets);
    settled();
  }, 60000);

  it("a card on an asset that is not media (svg, file) is not_one_clip, not a missing file", async () => {
    const w = await world();
    writeFileSync(join(lib, "mark.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    // The "file" asset holds real clip bytes: its kind, not its bytes, says it is not a clip.
    const medias = { svg: { root: "library", path: "mark.svg" }, file: upload(CLIP) } as const;
    const cookie = session();
    const o = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    for (const kind of ["svg", "file"] as const) {
      const base = imageItem(`Secret ${kind} title`, OPEN, REAL_JPEG);
      const asset = { label: kind, role: "logo", kind, media: medias[kind], poster: null, width: 64, height: 36, durationS: null, sourceUrl: null, chapterStart: null, tags: [] };
      const item = store().putItem({ ...base, assets: [asset] } as unknown as StashItem);
      let card = "";
      await edit(w, (doc) => { card = placeItem(doc, { itemId: item.id, itemKind: item.kind, x: 1600, y: -600, width: 80, height: 60, part: "assets[0]" } as never, LOCAL); });
      await tab.ok([card]);
      const out = await outcome(await motion(o.token, await argsOf(o.token, tab.tabId)));
      expect.soft(out.refusal, kind).toBe("not_one_clip");
      refused(out, out.refusal!, [...SECRETS(w), `Secret ${kind} title`, item.id]);
    }
    expect(sampler.calls).toBe(0);
    settled();
  }, 30000);

  it("refuses everything that is not exactly one visible clip", async () => {
    const w = await world();
    const cookie = session();
    const o = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    const cases: [string, string[], string, Record<string, unknown>?][] = [
      ["nothing", [], "no_selection"],
      ["overflow", [w.videoLayer], "not_one_clip", { overflow: 1 }],
      ["two clips", [w.videoLayer, w.gifLayer], "not_one_clip"],
      ["layer and loose item", [w.videoLayer, w.looseVideo], "not_one_clip"],
      ["the frame", [w.frameId], "not_one_clip"],
      ["a missing id", ["no-such-node"], "not_one_clip"],
      ["still layer", [w.stillLayer], "not_one_clip"],
      ["still loose item", [w.looseStill], "not_one_clip"],
      ["hidden layer", [w.hiddenLayer], "not_one_clip"],
      ["transparent layer", [w.clearLayer], "not_one_clip"],
      ["outside the frame box", [w.outsideLayer], "not_one_clip"],
      ["in a hidden frame", [w.inHiddenFrame], "not_one_clip"],
      ["text", [w.headline], "not_one_clip"],
      ["uncleared layer", [w.unclearedLayer], "not_cleared"],
      ["uncleared loose item", [w.looseUncleared], "not_cleared"],
    ];
    for (const [label, ids, code, extra] of cases) {
      fresh(o.token);
      await tab.ok(ids, extra);
      const out = await outcome(await motion(o.token, await argsOf(o.token, tab.tabId)));
      expect(out.refusal, label).toBe(code);
      refused(out, code, SECRETS(w));
    }
    // A hidden loose item.
    await edit(w, (doc) => setVisible(doc, [w.looseVideo], false, LOCAL));
    fresh(o.token);
    await tab.ok([w.looseVideo]);
    refused(await outcome(await motion(o.token, await argsOf(o.token, tab.tabId))), "not_one_clip", SECRETS(w));
    expect(sampler.calls).toBe(0);
    expect((await listOf(cookie)).find((c) => c.id === o.id)!.images).toMatchObject({ count: 0 });
    settled();
  }, 60000);

  it("remote, missing and mismatched sources are refused without a path or title", async () => {
    const w = await world();
    const cookie = session();
    const o = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    const call = async (id: string) => { await tab.ok([id]); return outcome(await motion(o.token, await argsOf(o.token, tab.tabId))); };
    // A loose video whose item is remote media.
    store().putItem({ ...w.long, payload: { ...(w.long.payload as object), media: { root: "remote", url: "https://example.test/secret-remote.mp4" } } } as StashItem);
    refused(await call(w.looseLong), "no_local_source", [...SECRETS(w), "secret-remote"]);
    // (A layer cannot hold remote media: the sync server refuses such an update.)
    // The GIF's file is gone: layer and loose item.
    unlinkSync(storeFile(payloadOf(w.gif).media.path));
    refused(await call(w.gifLayer), "no_local_source", SECRETS(w));
    refused(await call(w.looseGif), "no_local_source", SECRETS(w));
    // A layer whose item no longer offers its media (binding mismatch).
    store().putItem({ ...w.video, payload: { ...(w.video.payload as object), media: upload(CLIP) } } as StashItem);
    refused(await call(w.videoLayer), "not_one_clip", SECRETS(w));
    expect(sampler.calls).toBe(0);
    settled();
  }, 30000);
});

describe("source proof before and after sampling", () => {
  it("rights revoked during sampling give no image (not_cleared)", async () => {
    const w = await world();
    const { o, args } = await ready(w, [w.videoLayer]);
    sampler.during = async () => { store().putItem({ ...w.video, rights: EDUCATIONAL } as StashItem); };
    refused(await outcome(await motion(o.token, args)), "not_cleared", SECRETS(w));
    expect(sampler.calls).toBe(1);
    expect(findObserverForTests(o.token).images).toMatchObject({ count: 0 });
    settled();
  }, 30000);

  it("a binding replaced during sampling with identical bytes gives no image (layer and loose item)", async () => {
    const w = await world();
    const { o, tab, args } = await ready(w, [w.videoLayer]);
    // Same bytes, new file: the layer no longer matches its item.
    sampler.during = async () => { store().putItem({ ...w.video, payload: { ...(w.video.payload as object), media: upload(CLIP) } } as StashItem); };
    refused(await outcome(await motion(o.token, args)), "not_one_clip", SECRETS(w));
    // A loose item resolves to the new file: a different source.
    store().putItem(w.gif);
    await tab.ok([w.looseGif]);
    sampler.during = async () => { store().putItem({ ...w.gif, payload: { ...(w.gif.payload as object), media: upload(GIF) } } as StashItem); };
    refused(await outcome(await motion(o.token, await argsOf(o.token, tab.tabId))), "stale_revision", SECRETS(w));
    settled();
  }, 30000);

  it("file bytes changed during sampling give stale_revision, with size and mtime unchanged (only the digest sees it)", async () => {
    const w = await world();
    const { o, args } = await ready(w, [w.videoLayer]);
    const file = storeFile(payloadOf(w.video).media.path);
    // A whole-second mtime, which every filesystem stores exactly, so it can be put back after the write.
    const T = new Date("2026-12-01T00:00:00Z");
    utimesSync(file, T, T);
    const before = statSync(file);
    let after: ReturnType<typeof statSync> | null = null;
    sampler.during = async () => {
      const b = Buffer.from(CLIP); b[b.length - 5] = b[b.length - 5]! ^ 1; writeFileSync(file, b);
      utimesSync(file, T, T);
      after = statSync(file);
    };
    refused(await outcome(await motion(o.token, args)), "stale_revision", SECRETS(w));
    expect(after).not.toBeNull();
    expect({ size: after!.size, mtimeMs: after!.mtimeMs }).toEqual({ size: before.size, mtimeMs: before.mtimeMs });
    expect(readFileSync(file).equals(CLIP)).toBe(false);
    settled();
  }, 30000);

  it("a document edit while the final digest reads the file is stale_revision", async () => {
    const w = await world();
    const { o, args } = await ready(w, [w.videoLayer]);
    let open!: () => void;
    Object.assign(fsGate, { path: storeFile(payloadOf(w.video).media.path), nth: 2, calls: 0, reached: false, gate: new Promise<void>((r) => { open = r; }) });
    const call = motion(o.token, args);
    await until(() => fsGate.reached, "the final digest reading the clip");
    await edit(w, (doc) => setText(doc, w.headline, "EDIT IN THE FINAL DIGEST", LOCAL));
    await pause(200);
    open();
    refused(await outcome(await call), "stale_revision", SECRETS(w));
    expect(sampler.calls).toBe(1);
    settled();
  }, 30000);

  it("a store-only change while the final digest reads the file is refused: rights revoked (not_cleared), binding replaced (not_one_clip)", async () => {
    for (const change of ["rights", "binding"] as const) {
      sampler.calls = 0;
      const w = await world();
      const { o, args } = await ready(w, [w.videoLayer]);
      const revision = args.revision;
      let open!: () => void;
      Object.assign(fsGate, { path: storeFile(payloadOf(w.video).media.path), nth: 2, calls: 0, reached: false, gate: new Promise<void>((r) => { open = r; }) });
      const call = motion(o.token, args);
      await until(() => fsGate.reached, "the final digest reading the clip");
      // No canvas edit: only the store changes, so the peer revision stays the same.
      if (change === "rights") store().putItem({ ...w.video, rights: EDUCATIONAL } as StashItem);
      else store().putItem({ ...w.video, payload: { ...(w.video.payload as object), media: upload(CLIP) } } as StashItem);
      open();
      refused(await outcome(await call), change === "rights" ? "not_cleared" : "not_one_clip", SECRETS(w));
      expect((await argsOf(o.token, args.tabId)).revision, change).toBe(revision);
      expect(sampler.calls, change).toBe(1);
      expect(findObserverForTests(o.token).images, change).toMatchObject({ count: 0 });
      fsGate.gate = null;
      settled();
    }
  }, 60000);

  it("an input over 150 MiB is too_large before it is hashed or sampled", async () => {
    const w = await world();
    const file = storeFile(payloadOf(w.gif).media.path);
    truncateSync(file, 150 * 1024 * 1024 + 1);
    Object.assign(fsGate, { path: file, nth: 1, calls: 0, reached: false, gate: new Promise<void>(() => {}) });
    const { o, args } = await ready(w, [w.gifLayer]);
    refused(await outcome(await motion(o.token, args)), "too_large", SECRETS(w));
    expect(fsGate.calls).toBe(0);
    expect(sampler.calls).toBe(0);
    settled();
  }, 30000);
});

describe("the motion grant at every authorization boundary", () => {
  it("a grant withdrawn while the peer loads, while sampling, or during the final digest gives the generic error", async () => {
    for (const at of ["peer", "sampling", "digest"] as const) {
      const w = await world();
      const { o, args } = await ready(w, [w.videoLayer]);
      const c = motionOf(o.token);
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      if (at === "peer") peerHook.gate = gate;
      if (at === "sampling") sampler.gate = gate;
      if (at === "digest") Object.assign(fsGate, { path: storeFile(payloadOf(w.video).media.path), nth: 2, calls: 0, reached: false, gate });
      const opens = peerHook.opens;
      const call = motion(o.token, args);
      if (at === "peer") await until(() => peerHook.opens === opens + 1, "peer load");
      if (at === "sampling") await until(() => sampler.calls === 1, "sampling");
      if (at === "digest") await until(() => fsGate.reached, "final digest");
      delete c.motion;
      open();
      generic(await outcome(await call));
      expect(c.images, at).toMatchObject({ count: 0 });
      c.motion = true;
      await until(() => pixelStateForTests().flights === 0 && observerStateForTests().peers === 0, "released");
      peerHook.gate = null; sampler.gate = null; fsGate.gate = null;
      settled();
    }
  }, 60000);

  it("a pairing without the grant is refused even when the route sees the tool name", async () => {
    const w = await world();
    const { o, args } = await ready(w, [w.videoLayer], session(), { pixels: true });
    // Forged at the connection: the pixels-only pairing still has no motion server tool.
    const out = await outcome(await motion(o.token, args));
    expect(out.image).toBeUndefined();
    expect(sampler.calls).toBe(0);
  }, 30000);
});

describe("freshness during sampling", () => {
  it("A to B to A during sampling is stale_selection; focus loss is tab_not_live", async () => {
    const w = await world();
    const { o, tab, args } = await ready(w, [w.videoLayer]);
    sampler.during = async () => { await tab.ok([w.gifLayer]); await tab.ok([w.videoLayer]); };
    refused(await outcome(await motion(o.token, args)), "stale_selection", SECRETS(w));
    await until(() => pixelStateForTests().flights === 0, "settled");
    const a2 = await argsOf(o.token, tab.tabId);
    sampler.during = async () => { await tab.ok([w.videoLayer], { focused: false }); await pause(50); };
    refused(await outcome(await motion(o.token, a2)), "tab_not_live", SECRETS(w));
    await until(() => pixelStateForTests().flights === 0, "settled");
    settled();
  }, 30000);

  it("a heartbeat lapse during sampling stays tab_not_live after the heartbeat resumes", async () => {
    const w = await world();
    const { o, tab, args } = await ready(w, [w.videoLayer]);
    const g = gatedSampler();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    vi.setSystemTime(Date.now() + 13_000);
    const call = motion(o.token, args);
    await until(() => sampler.calls === 1, "sampling started");
    vi.setSystemTime(Date.now() + 3_000);
    await pause(2_500);
    await tab.ok([w.videoLayer]);
    g.open();
    refused(await outcome(await call), "tab_not_live", SECRETS(w));
    vi.useRealTimers();
    await until(() => pixelStateForTests().flights === 0, "settled");
    settled();
  }, 30000);

  it("a lost peer during sampling is render_failed; a pairing that expires during sampling gets the generic error", async () => {
    const w = await world();
    const { o, tab, args } = await ready(w, [w.videoLayer]);
    sampler.during = async () => { sync.hocuspocus.closeConnections(); await pause(100); };
    refused(await outcome(await motion(o.token, args)), "render_failed", SECRETS(w));
    sampler.during = null;
    await tab.ok([w.videoLayer]);
    const a2 = await argsOf(o.token, tab.tabId);
    const g = gatedSampler();
    findObserverForTests(o.token).expires = Date.now() + 800;
    const call = motion(o.token, a2);
    await until(() => sampler.calls === 2, "sampling");
    await pause(1_200);
    g.open();
    generic(await outcome(await call));
    await until(() => pixelStateForTests().flights === 0 && observerStateForTests().peers === 0, "released");
    settled();
  }, 30000);
});

describe("sampler failures", () => {
  it("missing tools, decode failure, malformed and oversized output, and the deadline are typed refusals", async () => {
    const w = await world();
    const cookie = session();
    const o = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    await tab.ok([w.videoLayer]);
    const call = async () => { fresh(o.token); return outcome(await motion(o.token, await argsOf(o.token, tab.tabId))); };
    tools.missing = true;
    refused(await call(), "sampler_unavailable", SECRETS(w));
    expect(sampler.calls).toBe(0);
    tools.missing = false;
    const meta = { kind: "sampled", columns: 1, frameTimesMs: [0], analyzedFrames: 1, largestChangesMs: [], lastFrameMs: 0, coverage: "clip" };
    sampler.forge = async () => ({ ok: true, jpeg: Buffer.from("not a jpeg at all"), motion: meta });
    refused(await call(), "render_failed", SECRETS(w));
    sampler.forge = async () => ({ ok: true, jpeg: jpegOf(2048, 2048), motion: meta });
    refused(await call(), "render_failed", SECRETS(w));
    sampler.forge = async () => ({ ok: true, jpeg: jpegOf(1024, 1024, 1_600_000), motion: meta });
    refused(await call(), "too_large", SECRETS(w));
    sampler.forge = async () => { throw new Error("ffmpeg said /secret/path.mp4 failed"); };
    refused(await call(), "render_failed", [...SECRETS(w), "/secret/path"]);
    sampler.forge = null;
    // The deadline from call entry covers sampling.
    deadline.ms = 400;
    gatedSampler();
    const t0 = Date.now();
    refused(await call(), "render_failed", SECRETS(w));
    expect(Date.now() - t0).toBeLessThan(5_000);
    await until(() => pixelStateForTests().flights === 0, "cancelled");
    expect(sampler.aborted).toBeGreaterThan(0);
    deadline.ms = null; sampler.gate = null;
    // A real clip that cannot be decoded.
    const broken = videoItem("Secret broken title", OPEN, EMPTY_MP4);
    let brokenId = "";
    await edit(w, (doc) => { brokenId = placeItem(doc, { itemId: broken.id, itemKind: "video", x: 2000, y: -600, width: 80, height: 60 } as never, LOCAL); });
    await tab.ok([brokenId]);
    refused(await call(), "render_failed", [...SECRETS(w), "Secret broken title"]);
    expect((await listOf(cookie)).find((c) => c.id === o.id)!.images).toMatchObject({ count: 0 });
    settled();
  }, 60000);

  it("windows: one frame, empty, past the end, and a partial scan with resumeAtMs", async () => {
    const w = await world();
    const cookie = session();
    const o = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    await tab.ok([w.videoLayer]);
    const call = async (window?: { startMs: number; endMs: number }) => outcome(await motion(o.token, { ...(await argsOf(o.token, tab.tabId)), ...(window ? { window } : {}) }));
    const one = delivered(await call({ startMs: 1000, endMs: 1050 }));
    expect(one).toMatchObject({ window: { startMs: 1000, endMs: 1050 }, coverage: "window", frameTimesMs: [1000], analyzedFrames: 1, columns: 1 });
    const narrow = delivered(await call({ startMs: 500, endMs: 1000 }));
    expect(narrow.frameTimesMs).toEqual([500, 600, 700, 800, 900]);
    refused(await call({ startMs: 1010, endMs: 1050 }), "window_empty", SECRETS(w));
    refused(await call({ startMs: 5000, endMs: 6000 }), "window_empty", SECRETS(w));
    await tab.ok([w.looseLong]);
    const partial = await call();
    const p = delivered(partial);
    expect(p).toMatchObject({ coverage: "partial", analyzedFrames: 1800 });
    expect(p.resumeAtMs).toBe(18_000);
    settled();
  }, 60000);
});

describe("shared cost with pictures", () => {
  it("identical windows share one sampling; a different or absent window is another flight (busy)", async () => {
    const w = await world();
    const cookie = session();
    const a = await pair(cookie, w.canvasId), b = await pair(cookie, w.canvasId), c = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    await tab.ok([w.videoLayer]);
    const args = await argsOf(a.token, tab.tabId);
    const window = { startMs: 0, endMs: 1000 };
    const g = gatedSampler();
    const first = motion(a.token, { ...args, window });
    await until(() => sampler.calls === 1, "sampling");
    const second = motion(b.token, { ...args, window: { ...window } });
    await until(() => pixelStateForTests().callers === 2, "joined");
    refused(await outcome(await motion(c.token, { ...args, window: { startMs: 0, endMs: 999 } })), "busy");
    refused(await outcome(await motion(c.token, args)), "busy");
    g.open();
    const [one, two] = await Promise.all([first.then(outcome), second.then(outcome)]);
    delivered(one); delivered(two);
    expect(sampler.calls).toBe(1);
    const rows = await listOf(cookie);
    expect(rows.find((r) => r.id === a.id)!.images).toMatchObject({ count: 1 });
    expect(rows.find((r) => r.id === b.id)!.images).toMatchObject({ count: 1 });
    expect(rows.find((r) => r.id === c.id)!.images).toMatchObject({ count: 0 });
    settled();
  }, 30000);

  it("one caller revoked while another succeeds; when every caller leaves the sampling is cancelled", async () => {
    const w = await world();
    const cookie = session();
    const a = await pair(cookie, w.canvasId), b = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    await tab.ok([w.videoLayer]);
    const args = await argsOf(a.token, tab.tabId);
    let g = gatedSampler();
    const first = motion(a.token, args), second = motion(b.token, args);
    await until(() => pixelStateForTests().callers === 2 && sampler.calls === 1, "both joined");
    expect((await revoke(cookie, a.id)).status).toBe(200);
    await until(() => pixelStateForTests().callers === 1, "revoked caller left", 8_000);
    g.open();
    generic(await outcome(await first));
    delivered(await outcome(await second));
    expect((await listOf(cookie)).find((r) => r.id === b.id)!.images).toMatchObject({ count: 1 });
    settled();
    const c = await pair(cookie, w.canvasId);
    const a2 = await argsOf(c.token, tab.tabId);
    g = gatedSampler();
    const sb = new AbortController(), sc = new AbortController();
    const calls = [motion(b.token, a2, sb.signal), motion(c.token, a2, sc.signal)];
    await until(() => pixelStateForTests().callers === 2 && sampler.calls === 2, "both joined again");
    sb.abort(); sc.abort();
    await until(() => sampler.aborted >= 1, "sampling cancelled");
    for (const r of await Promise.allSettled(calls)) if (r.status === "fulfilled") expect((await outcome(r.value)).image).toBeUndefined();
    await until(() => pixelStateForTests().flights === 0 && observerStateForTests().peers === 0, "released");
    settled();
    void g;
  }, 30000);

  it("pictures and motion share the capture slot both ways (busy)", async () => {
    const w = await world();
    // Two owners, so one owner's tab does not change the other's selection while its capture runs.
    const pics = await ready(w, [w.textFrame]);
    const clip = await ready(w, [w.videoLayer]);
    const g = gatedBrowser();
    const pic = pixels(pics.o.token, pics.args);
    await until(() => browser.calls.length === 1, "picture capture");
    refused(await outcome(await motion(clip.o.token, clip.args)), "busy");
    expect(sampler.calls).toBe(0);
    g.open();
    expect((await outcome(await pic)).blocks).toEqual(["text", "image"]);
    await until(() => pixelStateForTests().flights === 0, "picture settled");
    const s = gatedSampler();
    const sheet = motion(clip.o.token, clip.args);
    await until(() => sampler.calls === 1, "sampling");
    const busy = await outcome(await pixels(pics.o.token, await argsOf(pics.o.token, pics.tab.tabId)));
    expect(busy.refusal).toBe("busy");
    expect(browser.calls).toHaveLength(1);
    s.open();
    delivered(await outcome(await sheet));
    settled();
  }, 30000);

  it("pictures and motion share six calls a minute: the seventh mixed call is 429", async () => {
    const w = await world();
    const cookie = session();
    const o = await pair(cookie, w.canvasId);
    const tab = new Publisher(cookie, w.canvasId);
    await tab.ok([w.videoLayer]);
    const args = await argsOf(o.token, tab.tabId);
    for (let i = 0; i < 3; i++) expect((await motion(o.token, args)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await pixels(o.token, { ...args, cursor: "x" })).status).toBe(200);
    const seen = (await listOf(cookie)).find((c) => c.id === o.id)!.lastSeen;
    await pause(5);
    for (const over of [await motion(o.token, args), await pixels(o.token, args)]) {
      expect(over.status).toBe(429);
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect((await listOf(cookie)).find((c) => c.id === o.id)!.lastSeen).toBe(seen);
    expect((await listOf(cookie)).find((c) => c.id === o.id)!.images).toMatchObject({ count: 3 });
    expect((await read(o.token)).tabs).toHaveLength(1);
    settled();
  }, 60000);
});
