// @vitest-environment node
// Live canvas read: a browser owner publishes its selection; only that owner's enabled canvas MCP pairing reads it.
// Real Connect routes, real remoteMcp and a test sync server; the grant endpoint is stubbed. Synthetic ids and text only.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeSnapshot, encodeStateAsUpdate, snapshot } from "yjs";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { CONNECT_TOOLS, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { liveReaderFor, publishOwner } from "../../../src/agent-server/connect/live-owner";
import { startTestSync, fixtureGrant, withFixtureDoc } from "../../../../sync/test/fixture";
import { addCard, addLayer, addText, createFrame, LOCAL, placeItem, remove, setReference } from "@stash/doc";
import { UNTRUSTED_PREFIX } from "@stash/agent/tools";

const frame = vi.hoisted(() => ({ renderReviewFrame: vi.fn(), assertReviewCurrent: vi.fn() }));
vi.mock("@/agent-server/connect/review-frame", () => frame);

const LIVE = "get_live_canvas";
const ORIGIN = "http://127.0.0.1:5911";
const url = ORIGIN + "/api/agent/connect";
const A = "live-canvas-a", B = "live-canvas-b";
type Rpc = { result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] }; error?: { code: number; message: string } };
type Tab = { tabId: string; state: string; reason?: string; selectedIds?: string[]; frameChildren?: { id: string; frameId: string }[]; references?: Record<string, unknown>[]; [k: string]: unknown };
type Live = { canvasId: string; actor: string; cursor: string; state?: string; reason?: string; tabs: Tab[]; activeTabId?: string | null; task?: string | null; taskState?: string; notVisible?: string[] };

function req(body?: unknown, headers: Record<string, string> = {}, target = url) {
  return new Request(target, { ...(body === undefined ? {} : { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });
}
const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;
async function pair(cookie: string, scope: unknown, live: boolean | null = true, kind: "mcp" | "companion" = "mcp"): Promise<string> {
  // null leaves `live` out of the create body.
  const res = await POST(req({ action: "create", name: "Live agent", kind, scope, ...(live === null ? {} : { live }) }, { cookie }));
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()).token as string;
}
async function rpc(token: string, method: string, params: unknown, headers: Record<string, string> = {}, target = ORIGIN + "/api/agent/connect/mcp") {
  const res = await mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token, ...headers }, target));
  return { status: res.status, data: res.status === 200 ? ((await res.json()) as Rpc) : {}, text: res.status === 200 ? "" : await res.text() };
}
const tools = async (token: string) => (await rpc(token, "tools/list", {})).data.result!.tools!.map((t) => t.name);
async function call(token: string, name: string, args: unknown) {
  const { status, data } = await rpc(token, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  return data;
}
const text = (d: Rpc) => d.result?.content?.[0]?.text ?? d.error?.message ?? "";
async function read(token: string, args: Record<string, unknown> = {}): Promise<Live & { raw: string }> {
  const d = await call(token, LIVE, args);
  const t = text(d);
  expect(d.result?.isError, t).not.toBe(true);
  expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
  return { ...(JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1)) as Live), raw: t };
}
async function refusal(token: string, name: string, args: unknown): Promise<string> {
  const d = await call(token, name, args);
  expect(d.result?.isError ?? !!d.error, text(d)).toBe(true);
  return text(d);
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
/** The canvas as a synced browser holds it: a replica of the server document. */
async function replica(canvasId: string): Promise<Doc> {
  const u = await withFixtureDoc(sync.hocuspocus, canvasId, (doc) => encodeStateAsUpdate(doc));
  const d = new Doc(); applyUpdate(d, u); return d;
}
const revisionOf = (d: Doc) => createHash("sha256").update(encodeSnapshot(snapshot(d))).digest("hex");

/** One simulated browser tab: its own tab id and sequence, publishing what a synced CanvasHost would. */
class Publisher {
  readonly tabId = randomUUID();
  seq = 0;
  constructor(readonly cookie: string, readonly canvasId: string) {}
  async publish(selectedIds: string[], extra: Record<string, unknown> = {}) {
    const revision = revisionOf(await replica(this.canvasId));
    return POST(req({ action: "publishLiveCanvas", canvasId: this.canvasId, tabId: this.tabId, seq: ++this.seq, revision, selectedIds, overflow: 0, ...extra }, { cookie: this.cookie }));
  }
  async ok(selectedIds: string[], extra: Record<string, unknown> = {}) {
    const res = await this.publish(selectedIds, extra);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    return res.json() as Promise<{ accepted: true; cursor: string }>;
  }
}

/** Canvas A: an item with a note, a frame with a text layer and a picture layer, and a person's own card. */
let seed: { item: string; frameId: string; textId: string; layerId: string; card: string; other: string };
async function seedCanvas(canvasId: string) {
  return withFixtureDoc(sync.hocuspocus, canvasId, (doc) => {
    const item = placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 0, name: "Secret item title" }, LOCAL);
    setReference(doc, item, { referenceRole: "layout", referenceNote: "Use the grid. " + "n".repeat(400) }, LOCAL);
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0, name: "Secret frame name" }, LOCAL);
    const textId = addText(doc, { frameId, width: 200, height: 40, text: "Secret headline text" }, LOCAL);
    const layerId = addLayer(doc, { frameId, width: 400, height: 300, itemId: "u_" + "b".repeat(32), itemKind: "image", part: null, media: { root: "store", path: "gen/secret.png" }, mediaKind: "image" }, LOCAL);
    setReference(doc, layerId, { referenceRole: "colour", referenceNote: "Warm palette" }, LOCAL);
    const card = addCard(doc, { cardKind: "note", title: "Private card title", body: "Private card body", x: 0, y: 3000 }, LOCAL);
    const other = placeItem(doc, { itemId: "u_" + "c".repeat(32), itemKind: "image", x: 0, y: -3000 }, LOCAL);
    return { item, frameId, textId, layerId, card, other };
  });
}

beforeAll(async () => {
  // Synthetic image items: the sync server checks that every placed item and layer names a real item.
  sync = await startTestSync({ dbPath: process.env.STASH_CANVAS_DB!, resolveItem: (id) => /^u_[a-z]{32}$/.test(id) ? { id, kind: "image", cover: { media: { root: "store", path: "gen/secret.png" }, width: 100, height: 100 } } : null });
  const grants = new Map([A, B].map((id) => [id, fixtureGrant(id)]));
  vi.stubGlobal("fetch", vi.fn(async (u: string) => {
    const grant = grants.get(decodeURIComponent(String(u).match(/canvases\/([^/]+)\/sync-grant/)![1]!))!;
    return Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt });
  }));
  seed = await seedCanvas(A);
}, 30000);
afterAll(async () => { vi.unstubAllGlobals(); await sync?.stop(); });
beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("live canvas: who reads what", () => {
  it("offers get_live_canvas only to an enabled canvas MCP pairing, outside the fixed Connect tools", async () => {
    expect(CONNECT_TOOLS as readonly string[]).not.toContain(LIVE);
    const cookie = session();
    expect(await tools(await pair(cookie, { type: "canvas", canvasId: A }))).toContain(LIVE);
    expect(await tools(await pair(cookie, { type: "canvas", canvasId: A }, null))).not.toContain(LIVE);
    expect(await tools(await pair(cookie, { type: "canvas", canvasId: A }, false))).not.toContain(LIVE);
    // The capability exists only for canvas MCP pairings.
    for (const body of [{ kind: "mcp", scope: { type: "library" } }, { kind: "companion", scope: { type: "canvas", canvasId: A } }]) {
      const res = await POST(req({ action: "create", name: "x", ...body, live: true }, { cookie }));
      expect(res.status).toBe(400);
    }
  }, 30000);

  it("two owners on canvas A each read only their own tab", async () => {
    const one = session(), two = session();
    const t1 = await pair(one, { type: "canvas", canvasId: A }), t2 = await pair(two, { type: "canvas", canvasId: A });
    const p1 = new Publisher(one, A), p2 = new Publisher(two, A);
    await p1.ok([seed.item]); await p2.ok([seed.other]);
    const r1 = await read(t1), r2 = await read(t2);
    expect(r1.tabs.map((t) => t.tabId)).toEqual([p1.tabId]);
    expect(r2.tabs.map((t) => t.tabId)).toEqual([p2.tabId]);
    expect(r1.tabs[0]).toMatchObject({ state: "live", selectedIds: [seed.item] });
    expect(r2.tabs[0]).toMatchObject({ state: "live", selectedIds: [seed.other] });
    expect(r1).toMatchObject({ canvasId: A, actor: "paired_browser" });
  }, 30000);

  it("one owner on A and B cannot read B through A's credential", async () => {
    const cookie = session();
    const ta = await pair(cookie, { type: "canvas", canvasId: A });
    await pair(cookie, { type: "canvas", canvasId: B });
    const pa = new Publisher(cookie, A), pb = new Publisher(cookie, B);
    await pa.ok([seed.item]); await pb.ok(["b-node"]);
    const r = await read(ta);
    expect(r.tabs.map((t) => t.tabId)).toEqual([pa.tabId]);
    expect(r.raw).not.toContain(pb.tabId);
    // There is no canvas input to point elsewhere, and B's tab id finds nothing on A.
    expect(await refusal(ta, LIVE, { canvasId: B })).toMatch(/unrecognized|invalid/i);
    expect(await read(ta, { tabId: pb.tabId })).toMatchObject({ tabs: [], state: "unavailable", reason: "tab_not_found" });
  }, 30000);

  it("several tabs stay separate, a tab id picks one, and a heartbeat does not swap them", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const x = new Publisher(cookie, A), y = new Publisher(cookie, A);
    await x.ok([seed.item]); await y.ok([seed.layerId]);
    const before = await read(t);
    expect(before.tabs).toHaveLength(2);
    await x.ok([seed.item]); // heartbeat: same selection
    const after = await read(t);
    const by = (r: Live) => Object.fromEntries(r.tabs.map((tab) => [tab.tabId, tab.selectedIds]));
    expect(by(after)).toEqual({ [x.tabId]: [seed.item], [y.tabId]: [seed.layerId] });
    expect(by(after)).toEqual(by(before));
    expect((await read(t, { tabId: y.tabId })).tabs.map((tab) => tab.tabId)).toEqual([y.tabId]);
  }, 30000);
});

describe("live canvas: what a read holds", () => {
  it("returns roles and clipped notes for selected items and media layers, frame children with their frame, and nothing else", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    await p.ok([seed.item, seed.textId, seed.layerId, seed.card, seed.frameId], { focused: true, visible: true });
    const r = await read(t);
    const tab = r.tabs[0]!;
    expect(tab.state).toBe("live");
    expect(tab.selectedIds).toEqual([seed.item, seed.textId, seed.layerId, seed.card, seed.frameId]);
    expect(tab.frameChildren).toEqual([{ id: seed.textId, frameId: seed.frameId }, { id: seed.layerId, frameId: seed.frameId }]);
    const refs = Object.fromEntries(tab.references!.map((x) => [x.id, x]));
    expect(refs[seed.item]).toMatchObject({ referenceRole: "layout", noteTruncated: true });
    expect(String(refs[seed.item]!.referenceNote)).toMatch(/^Use the grid\. n{286}…$/); // 300 note characters, then the clip marker
    expect(refs[seed.layerId]).toMatchObject({ referenceRole: "colour", referenceNote: "Warm palette" });
    expect(Object.keys(refs).sort()).toEqual([seed.item, seed.layerId].sort());
    // Response snapshot: no credential, pixel, media path, title, body or unrelated text.
    for (const secret of ["Secret item title", "Secret frame name", "Secret headline text", "Private card", "gen/secret.png", "stash_v2_agent_owner", cookie.split("=")[1]!, t, "data:image", "base64"]) {
      expect(r.raw).not.toContain(secret);
    }
    expect(r.raw).not.toMatch(/[a-f0-9]{64}"?,?\s*"owner/i);
  }, 30000);

  it("gives empty on deselect and drops ids that are not on the canvas without inventing relations", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    await p.ok([seed.item]);
    expect((await read(t)).tabs[0]!.state).toBe("live");
    await p.ok([]);
    expect((await read(t)).tabs[0]).toMatchObject({ state: "empty", selectedIds: [] });
    await p.ok(["not-on-canvas", seed.textId]);
    const tab = (await read(t)).tabs[0]!;
    expect(tab).toMatchObject({ state: "live", selectedIds: [seed.textId], missing: 1 });
    expect(tab.frameChildren).toEqual([{ id: seed.textId, frameId: seed.frameId }]);
    expect(JSON.stringify(tab)).not.toContain("not-on-canvas");
  }, 30000);

  it("moves the cursor on a selection change, deselect, note change and delete-only edit; a heartbeat does not", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    const c1 = (await p.ok([seed.item])).cursor;
    const c2 = (await p.ok([seed.item])).cursor; // heartbeat
    expect(c2).toBe(c1);
    expect((await read(t, { since: c1 })).tabs[0]).toMatchObject({ unchanged: true });
    const c3 = (await p.ok([seed.item, seed.layerId])).cursor;
    expect(c3).not.toBe(c2);
    const c4 = (await p.ok([])).cursor;
    expect(c4).not.toBe(c3);
    // A note change: the revision moves, and a read against the old browser revision is stale, without notes.
    await p.ok([seed.layerId]);
    const rev = revisionOf(await replica(A));
    await withFixtureDoc(sync.hocuspocus, A, (doc) => setReference(doc, seed.layerId, { referenceNote: "Cooler palette" }, LOCAL));
    expect(revisionOf(await replica(A))).not.toBe(rev);
    const stale = (await read(t)).tabs[0]!;
    expect(stale).toMatchObject({ state: "stale", reason: "revision_mismatch" });
    expect(stale.references).toBeUndefined();
    const c5 = (await p.ok([seed.layerId])).cursor;
    expect((await read(t)).tabs[0]!.references).toEqual([{ id: seed.layerId, referenceRole: "colour", referenceNote: "Cooler palette" }]);
    // A delete-only edit moves the revision (a state vector alone would not).
    const temp = await withFixtureDoc(sync.hocuspocus, A, (doc) => placeItem(doc, { itemId: "u_" + "d".repeat(32), itemKind: "image", x: 9000, y: 9000 }, LOCAL));
    const c6 = (await p.ok([seed.layerId])).cursor;
    expect(c6).not.toBe(c5);
    const beforeDelete = revisionOf(await replica(A));
    await withFixtureDoc(sync.hocuspocus, A, (doc) => remove(doc, [temp], LOCAL));
    expect(revisionOf(await replica(A))).not.toBe(beforeDelete);
    expect((await read(t)).tabs[0]).toMatchObject({ state: "stale", reason: "revision_mismatch" });
    expect((await p.ok([seed.layerId])).cursor).not.toBe(c6);
  }, 60000);
});

describe("live canvas: response shape and budget", () => {
  const keys = (o: object) => Object.keys(o).sort();
  it("answers with exactly the contract's keys for live, empty, revision-mismatch and no-heartbeat tabs", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const live = new Publisher(cookie, A), empty = new Publisher(cookie, A), moved = new Publisher(cookie, A);
    await live.ok([seed.item, seed.textId], { focused: true, visible: false });
    await empty.ok([]);
    const revision = "b".repeat(64);
    expect((await POST(req({ action: "publishLiveCanvas", canvasId: A, tabId: moved.tabId, seq: 1, revision, selectedIds: [seed.item], overflow: 2, focused: false }, { cookie }))).status).toBe(200);
    const r = await read(t);
    expect(keys(r).filter((k) => k !== "raw")).toEqual(["activeTabId", "actor", "canvasId", "cursor", "goal", "goalState", "notVisible", "tabs", "task", "taskState"]);
    const by = Object.fromEntries(r.tabs.map((x) => [x.tabId, x]));
    expect(keys(by[live.tabId]!)).toEqual(["active", "ageMs", "cursor", "focused", "frameChildren", "overflow", "references", "revision", "selectedIds", "state", "tabId", "visible"]);
    expect(keys(by[empty.tabId]!)).toEqual(["active", "ageMs", "cursor", "overflow", "revision", "selectedIds", "state", "tabId"]);
    expect(by[moved.tabId]).toMatchObject({ state: "stale", reason: "revision_mismatch", revision, overflow: 2, focused: false });
    expect(keys(by[moved.tabId]!)).toEqual(["active", "ageMs", "cursor", "focused", "overflow", "reason", "revision", "state", "tabId"]);
    // With a viewport: live and empty tabs add the rectangle and the nodes in view; a mismatch adds only the rectangle.
    const seeing = new Publisher(cookie, A);
    await seeing.ok([seed.item], { viewport: { x: -1000, y: -1000, width: 2000, height: 2000, zoom: 1 } });
    const blind = new Publisher(cookie, A);
    expect((await POST(req({ action: "publishLiveCanvas", canvasId: A, tabId: blind.tabId, seq: 1, revision, selectedIds: [], overflow: 0, viewport: { x: 0, y: 0, width: 10, height: 10, zoom: 1 } }, { cookie }))).status).toBe(200);
    const v = Object.fromEntries((await read(t)).tabs.map((x) => [x.tabId, x]));
    expect(keys(v[seeing.tabId]!)).toEqual(["active", "ageMs", "cursor", "inView", "overflow", "references", "revision", "selectedIds", "state", "tabId", "viewport"]);
    expect(keys(v[blind.tabId]!)).toEqual(["active", "ageMs", "cursor", "overflow", "reason", "revision", "state", "tabId", "viewport"]);
    const none = await read(await pair(session(), { type: "canvas", canvasId: A }));
    expect(keys(none).filter((k) => k !== "raw")).toEqual(["activeTabId", "actor", "canvasId", "cursor", "goal", "goalState", "notVisible", "reason", "state", "tabs", "task", "taskState"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16_000 });
    const old = (await read(t, { tabId: live.tabId })).tabs[0]!;
    expect(old).toMatchObject({ state: "stale", reason: "no_heartbeat", revision: revisionOf(await replica(A)), overflow: 0 });
    expect(keys(old)).toEqual(["active", "ageMs", "cursor", "overflow", "reason", "revision", "state", "tabId"]);
    vi.useRealTimers();
  }, 30000);

  it("shares one 10,000-byte reference budget across every tab in a read", async () => {
    const ids = await withFixtureDoc(sync.hocuspocus, A, (doc) => Array.from({ length: 40 }, (_, i) => {
      const id = placeItem(doc, { itemId: "u_" + "d".repeat(30) + String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)), itemKind: "image", x: 9000 + i * 300, y: 9000 }, LOCAL);
      setReference(doc, id, { referenceRole: "layout", referenceNote: "Budget note " + i + " " + "q".repeat(400) }, LOCAL);
      return id;
    }));
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const one = new Publisher(cookie, A), two = new Publisher(cookie, A);
    await one.ok(ids); await two.ok(ids);
    const r = await read(t);
    const bytes = r.tabs.flatMap((x) => x.references ?? []).reduce((n, { id: _id, ...f }) => n + Buffer.byteLength(JSON.stringify(f)), 0);
    expect(bytes).toBeLessThanOrEqual(10_000);
    const counted = r.tabs.map((x) => (x.references?.length ?? 0) + Number(x.referencesOmitted ?? 0));
    expect(counted).toEqual([40, 40]);
  }, 30000);
});

describe("live canvas: publish order and freshness", () => {
  it("refuses duplicate and older sequences without extending freshness, and ages out a closed tab", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await p.ok([seed.item]); await p.ok([seed.item]); await p.ok([seed.item]);
    const last = p.seq;
    p.seq = last - 1; // the next publish repeats the last sequence
    expect((await p.publish([seed.other])).status).toBe(409);
    p.seq = last - 2; // an older one
    expect((await p.publish([seed.other])).status).toBe(409);
    p.seq = last;
    expect((await read(t)).tabs[0]).toMatchObject({ state: "live", selectedIds: [seed.item] });
    vi.setSystemTime(Date.now() + 14_000);
    p.seq = last - 1; // a replay right before the threshold must not count as a heartbeat
    expect((await p.publish([seed.item])).status).toBe(409);
    p.seq = last;
    vi.setSystemTime(Date.now() + 2_000);
    const stale = (await read(t)).tabs[0]!;
    expect(stale).toMatchObject({ state: "stale", reason: "no_heartbeat" });
    expect(stale.selectedIds).toBeUndefined();
    // The tab comes back (reconnect): live again.
    await p.ok([seed.item]);
    expect((await read(t)).tabs[0]!.state).toBe("live");
    // The tab closes: stale after 15 s, then unavailable after 60 s.
    vi.setSystemTime(Date.now() + 20_000);
    expect((await read(t)).tabs[0]!.state).toBe("stale");
    vi.setSystemTime(Date.now() + 41_000);
    expect(await read(t)).toMatchObject({ tabs: [], state: "unavailable", reason: "no_live_tab" });
  }, 30000);

  it("forgets every tab on revocation of the last enabled pairing and on registry reset", async () => {
    const cookie = session();
    const t1 = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    await p.ok([seed.item]);
    const list = await (await GET(req(undefined, { cookie }))).json();
    const id = list.connections[0].id as string;
    expect((await POST(req({ action: "revoke", id }, { cookie }))).status).toBe(200);
    expect((await rpc(t1, "tools/call", { name: LIVE, arguments: {} })).status).toBe(401);
    // A new pairing does not inherit the old tab; the next publish must come from the browser.
    const t2 = await pair(cookie, { type: "canvas", canvasId: A });
    expect(await read(t2)).toMatchObject({ tabs: [], state: "unavailable" });
    await p.ok([seed.item]);
    expect((await read(t2)).tabs).toHaveLength(1);
    resetBrokerForTests();
    expect((await rpc(t2, "tools/call", { name: LIVE, arguments: {} })).status).toBe(401);
  }, 30000);

  it("refuses a publish with no owner cookie, no enabled pairing, an unregistered canvas or bad input, and never mints an owner", async () => {
    const cookie = session();
    const p = new Publisher(cookie, A);
    expect((await p.publish([seed.item])).status).toBe(403); // no pairing yet
    await pair(cookie, { type: "canvas", canvasId: A }, false);
    expect((await p.publish([seed.item])).status).toBe(403); // pairing without the capability
    await pair(cookie, { type: "canvas", canvasId: A });
    const anon = new Publisher("", A);
    const res = await anon.publish([seed.item]);
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    await pair(cookie, { type: "canvas", canvasId: "live-unregistered" });
    expect((await POST(req({ action: "publishLiveCanvas", canvasId: "live-unregistered", tabId: randomUUID(), seq: 1, revision: "a".repeat(64), selectedIds: [], overflow: 0 }, { cookie }))).status).toBe(403);
    const base = { action: "publishLiveCanvas", canvasId: A, tabId: randomUUID(), seq: 1, revision: "a".repeat(64), selectedIds: [], overflow: 0 };
    for (const bad of [
      { ...base, extra: 1 },
      { ...base, title: "x" },
      { ...base, selectedIds: Array.from({ length: 201 }, (_, i) => "n" + i) },
      { ...base, selectedIds: ["x".repeat(65)] },
      { ...base, tabId: "not-a-uuid" },
      { ...base, seq: 0 },
      { ...base, revision: "zz" },
    ]) expect((await POST(req(bad, { cookie }))).status, JSON.stringify(Object.keys(bad))).toBe(400);
    // Over the Connect request cap.
    expect((await POST(req({ ...base, selectedIds: [], pad: "x".repeat(20_000) }, { cookie }))).status).toBe(400);
  }, 30000);

  it("is fenced in Google mode and for remote-open callers", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    await p.ok([seed.item]);
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    const remoteHeaders = { cookie, host: "studio.example.test", origin: "https://studio.example.test", "sec-fetch-site": "same-origin" };
    const body = { action: "publishLiveCanvas", canvasId: A, tabId: p.tabId, seq: 99, revision: "a".repeat(64), selectedIds: [], overflow: 0 };
    expect((await POST(req(body, remoteHeaders, "https://studio.example.test/api/agent/connect"))).status).toBe(403);
    const remoteList = await rpc(t, "tools/list", {}, { host: "studio.example.test", origin: "https://studio.example.test" }, "https://studio.example.test/api/agent/connect/mcp");
    expect(remoteList.status !== 200 || !remoteList.data.result!.tools!.some((x) => x.name === LIVE)).toBe(true);
    vi.unstubAllEnvs();
    vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
    vi.stubEnv("STASH_AUTH_MODE", "google");
    // A complete synthetic Google deployment with a signed-in owner session (in its own database), so the route
    // answers past configuration and authentication.
    const ws = "ws://127.0.0.1:" + sync.port;
    for (const [k, v] of Object.entries({
      ...((dir) => ({ STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store") }))(mkdtempSync(join(dirname(process.env.STASH_DB!), "live-google-"))),
      STASH_SYNC_URL: ws, NEXT_PUBLIC_STASH_SYNC_URL: ws, STASH_PUBLIC_ORIGIN: "https://stash.example.test",
      STASH_OWNER_EMAIL: "owner@example.test", STASH_GOOGLE_CLIENT_ID: "client", STASH_GOOGLE_CLIENT_SECRET: "secret",
    })) vi.stubEnv(k, v);
    const { getIdentityStore, signInGoogle } = await import("@stash/data");
    const sessionToken = signInGoogle(getIdentityStore(), "live-owner", "owner@example.test", "owner@example.test", null)!;
    const googleHeaders = { cookie: cookie + "; __Host-stash_session=" + sessionToken, host: "stash.example.test", origin: "https://stash.example.test", "sec-fetch-site": "same-origin", "x-stash-workspace": "personal" };
    const gPost = await POST(req({ ...body, seq: 100 }, googleHeaders, "https://stash.example.test/api/agent/connect"));
    expect(gPost.status, await gPost.clone().text()).toBe(403);
    const g = await rpc(t, "tools/list", {}, { host: "stash.example.test", origin: "https://stash.example.test" }, "https://stash.example.test/api/agent/connect/mcp");
    expect(g.status === 200 && g.data.result!.tools!.some((x) => x.name === LIVE), g.text).toBe(false);
    // Past the route boundary too: the live glue itself refuses Google mode.
    expect(() => publishOwner(req({ ...body, seq: 101 }, { cookie }), { ...body, seq: 101 } as never)).toThrow(expect.objectContaining({ status: 403 }));
    const enabled = { live: true, kind: "mcp" as const, scope: { type: "canvas" as const, canvasId: A }, ownerHash: "a".repeat(64) };
    expect(liveReaderFor(req(), enabled)).toBeUndefined();
    vi.stubEnv("STASH_AUTH_MODE", "open");
    expect(liveReaderFor(req(), enabled)).toBeTypeOf("function"); // the same input is enabled in open mode
  }, 30000);
});

describe("live canvas: other credentials", () => {
  it("revoked, expired, library and companion job credentials cannot call it", async () => {
    const cookie = session();
    const lib = await pair(cookie, { type: "library" }, null);
    expect(await tools(lib)).not.toContain(LIVE);
    // A companion job credential authenticates as MCP; it never gets the live read.
    await pair(cookie, { type: "canvas", canvasId: A }, null, "companion");
    const companionToken = await pair(cookie, { type: "canvas", canvasId: A }, null, "companion");
    const list = await (await GET(req(undefined, { cookie }))).json();
    const companion = list.connections.filter((c: { kind: string }) => c.kind === "companion")[1].id as string;
    expect((await POST(req({ action: "send", id: companion, message: "hello" }, { cookie }))).status).toBe(200);
    const w = (body: unknown) => worker(req(body, { authorization: "Bearer " + companionToken }, ORIGIN + "/api/agent/connect/companion"));
    const job = (await (await w({ action: "poll" })).json()).job;
    const jobToken = (await (await w({ action: "approve", jobId: job.id })).json()).token as string;
    expect(await tools(jobToken)).not.toContain(LIVE);
    expect(text(await call(jobToken, LIVE, {}))).toContain(`Tool ${LIVE} not found`);
    // Expired.
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    expect((await rpc(t, "tools/call", { name: LIVE, arguments: {} })).status).toBe(401);
  }, 30000);

  it("frame review and workspace setup invitations cannot call it", async () => {
    const cookie = session();
    // Review: the renderer is mocked; the invitation reaches only its own two tools.
    frame.renderReviewFrame.mockResolvedValue({ revision: "r1", image: { mimeType: "image/jpeg", width: 2, height: 2, data: "AAAA" } });
    frame.assertReviewCurrent.mockResolvedValue(undefined);
    const preview = await (await POST(req({ action: "reviewPreview", canvasId: A, frameId: seed.frameId }, { cookie }))).json();
    const shared = await (await POST(req({ action: "reviewShare", previewId: preview.preview.previewId, label: "x", recipients: [{ name: "Ada", client: "codex" }, { name: "Bea", client: "claude-code" }] }, { cookie }))).json();
    const reviewToken = shared.invitations[0].token as string;
    expect(await tools(reviewToken)).not.toContain(LIVE);
    expect(text(await call(reviewToken, LIVE, {}))).toMatch(/not found/i);
    // Setup: a minimal synthetic library and one user item.
    const lib = mkdtempSync(join(dirname(process.env.STASH_DB!), "live-library-"));
    mkdirSync(join(lib, "packets"), { recursive: true });
    writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [] }));
    vi.stubEnv("STASH_DATA_HOME", lib);
    const { buildUserItem, ensurePersonalOwner, getIdentityStore, getStore } = await import("@stash/data");
    const { CreateItemInputSchema } = await import("@stash/schema");
    const { CREATE_INPUTS } = await import("@stash/schema/fixtures");
    const store = getStore(ensurePersonalOwner(getIdentityStore()));
    const item = store.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.palette, title: "Palette live" })));
    const plan = { agentName: "Fixture", client: "codex", boardTitle: "B", canvasTitle: "C", picks: [{ itemId: item.id, part: null }] };
    const sp = await (await POST(req({ action: "setupPreview", plan }, { cookie }))).json();
    const approved = await (await POST(req({ action: "setupApprove", requestId: sp.preview.requestId }, { cookie }))).json();
    const setupToken = approved.token as string;
    expect(typeof setupToken).toBe("string");
    expect(await tools(setupToken)).not.toContain(LIVE);
    expect(text(await call(setupToken, LIVE, {}))).toMatch(/not found/i);
  }, 30000);
});

describe("live canvas: edit authority does not change", () => {
  it("a published selection grants no edit on a person's card, text layer, layer note or selected frame", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    await p.ok([seed.card, seed.textId, seed.frameId, seed.item, seed.layerId]);
    expect((await read(t)).tabs[0]!.state).toBe("live");
    expect(await refusal(t, "update_card", { nodeId: seed.card, title: "Hijacked" })).toContain("selection is read-only");
    expect(await refusal(t, "set_text", { nodeId: seed.textId, text: "Hijacked" })).toContain("selection is read-only");
    expect(await refusal(t, "add_text", { frameId: seed.frameId, text: "Added" })).toContain("selection is read-only");
    expect(await refusal(t, "set_reference", { nodeId: seed.item, note: "Hijacked" })).toContain("selection is read-only");
    expect(await refusal(t, "move_nodes", { nodeIds: [seed.item], dx: 10, dy: 10 })).toContain("selection is read-only");
    const sel = await call(t, "get_selection", {});
    expect(text(sel)).not.toContain(seed.card);
    const after = await withFixtureDoc(sync.hocuspocus, A, (doc) => {
      const m = doc.getMap("artboards");
      return { card: (m.get(seed.card) as any).toJSON().title, kids: [...m.values()].filter((n: any) => n.get("parentId") === seed.frameId).length };
    });
    expect(after).toEqual({ card: "Private card title", kids: 2 });
    // Its own card stays editable.
    const own = await call(t, "add_card", { cardKind: "note", title: "Mine" });
    const nodeId = JSON.parse(text(own).slice(text(own).indexOf("{"))).nodeId as string;
    expect(text(await call(t, "update_card", { nodeId, title: "Mine v2" }))).toContain("changed");
  }, 30000);
});

describe("live canvas: done check", () => {
  it("two owners, canvases A and B, three publishers: one MCP session follows only its owner on A and still cannot edit", async () => {
    const one = session(), two = session();
    const t = await pair(one, { type: "canvas", canvasId: A });
    await pair(one, { type: "canvas", canvasId: B });
    await pair(two, { type: "canvas", canvasId: A });
    const mine = new Publisher(one, A), mineOnB = new Publisher(one, B), theirs = new Publisher(two, A);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await mine.ok([seed.item]); await mineOnB.ok(["b-node"]); await theirs.ok([seed.card]);
    const first = await read(t);
    expect(first.tabs).toHaveLength(1);
    expect(first.tabs[0]).toMatchObject({ tabId: mine.tabId, state: "live", selectedIds: [seed.item] });
    expect(first.tabs[0]!.references).toEqual([expect.objectContaining({ id: seed.item, referenceRole: "layout" })]);
    for (const other of [mineOnB.tabId, theirs.tabId, seed.card]) expect(first.raw).not.toContain(other);
    // The same credential, no new pairing: the change shows on the next read.
    await mine.ok([seed.layerId]);
    const changed = await read(t, { since: first.cursor });
    expect(changed.tabs[0]).toMatchObject({ state: "live", selectedIds: [seed.layerId] });
    expect(changed.tabs[0]!.unchanged).toBeUndefined();
    await mine.ok([]);
    expect((await read(t)).tabs[0]).toMatchObject({ state: "empty", selectedIds: [] });
    // Selected again, then the tab closes: stale, then unavailable.
    await mine.ok([seed.card, seed.textId]);
    vi.setSystemTime(Date.now() + 16_000);
    expect((await read(t)).tabs[0]).toMatchObject({ state: "stale", reason: "no_heartbeat" });
    vi.setSystemTime(Date.now() + 45_000);
    expect(await read(t)).toMatchObject({ tabs: [], state: "unavailable", reason: "no_live_tab" });
    vi.useRealTimers();
    // Selected by the owner, still not the agent's to edit.
    expect(await refusal(t, "update_card", { nodeId: seed.card, title: "Hijacked" })).toContain("selection is read-only");
    expect(await refusal(t, "set_text", { nodeId: seed.textId, text: "Hijacked" })).toContain("selection is read-only");
  }, 30000);
});

describe("live canvas: waits", () => {
  const waitCall = (token: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    mcp(new Request(ORIGIN + "/api/agent/connect/mcp", { method: "POST", signal, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: LIVE, arguments: args } }),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } }));
  const liveOf = async (res: Response) => { expect(res.status).toBe(200); const t = text(await res.json() as Rpc); return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1)) as Live; };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("returns as soon as the owner's selection changes, and a heartbeat does not end it", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    const { cursor } = await p.ok([seed.item]);
    const started = Date.now();
    const pending = waitCall(t, { since: cursor, waitMs: 10_000 });
    await pause(150);
    await p.ok([seed.item]); // heartbeat
    await pause(150);
    await p.ok([seed.layerId]);
    const r = await liveOf(await pending);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(r.tabs[0]).toMatchObject({ state: "live", selectedIds: [seed.layerId] });
  }, 30000);

  it("a pending wait blocks neither another pairing's write nor its own connection's other calls", async () => {
    const cookie = session(), other = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const w = await pair(other, { type: "canvas", canvasId: A }, false);
    const p = new Publisher(cookie, A);
    const { cursor } = await p.ok([seed.item]);
    let waited = false;
    const pending = waitCall(t, { since: cursor, waitMs: 3_000 }).then((res) => { waited = true; return res; });
    await pause(100);
    const card = await call(w, "add_card", { cardKind: "note", title: "Other pairing" });
    expect(text(card)).toContain("nodeId");
    // Its own connection reads at once too (the other write moved the revision, so the tab reads stale).
    expect((await read(t)).tabs[0]).toMatchObject({ state: "stale", reason: "revision_mismatch" });
    expect(waited).toBe(false);
    expect((await pending).status).toBe(200); // times out and still reads
  }, 30000);

  it("allows one waiter per connection and bounds waitMs to 15 seconds", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    const { cursor } = await p.ok([seed.item]);
    const first = waitCall(t, { since: cursor, waitMs: 2_000 });
    await pause(50);
    expect((await waitCall(t, { since: cursor, waitMs: 2_000 })).status).toBe(429);
    expect((await first).status).toBe(200);
    expect(await refusal(t, LIVE, { waitMs: 15_001 })).toMatch(/invalid|too big|less than/i);
  }, 30000);

  it("revocation, a cancelled request and expiry release a waiter at once", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    const { cursor } = await p.ok([seed.item]);
    // Cancelled by the client.
    const abort = new AbortController();
    let started = Date.now();
    const cancelled = waitCall(t, { since: cursor, waitMs: 10_000 }, abort.signal);
    await pause(100); abort.abort();
    expect((await cancelled).status).not.toBe(200);
    expect(Date.now() - started).toBeLessThan(3_000);
    // Revoked while waiting.
    started = Date.now();
    const revoked = waitCall(t, { since: cursor, waitMs: 10_000 });
    await pause(100);
    const id = (await (await GET(req(undefined, { cookie }))).json()).connections[0].id as string;
    expect((await POST(req({ action: "revoke", id }, { cookie }))).status).toBe(200);
    expect((await revoked).status).toBe(401);
    expect(Date.now() - started).toBeLessThan(3_000);
    // Expired: a wait never outlives the pairing.
    const t2 = await pair(cookie, { type: "canvas", canvasId: A });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000 - 200);
    // The revocation dropped the tabs and the clock jump would age out older ones; both move the cursor. So the
    // wait starts from a tab published now.
    const { cursor: after } = await p.ok([seed.item]);
    started = performance.now();
    const expired = waitCall(t2, { since: after, waitMs: 10_000 });
    await pause(50);
    vi.setSystemTime(Date.now() + 1_000); // the pairing expires while its wait is pending
    expect((await expired).status).toBe(401);
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 30000);

  it("charges waits to their own allowance, not the 120 tool calls", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    await p.ok([seed.item]);
    // waitMs 1 with no since: returns after the short wait.
    for (let i = 0; i < 125; i++) expect((await waitCall(t, { waitMs: 1 })).status).toBe(200);
    expect((await call(t, "get_selection", {})).result?.isError).not.toBe(true);
  }, 60000);
});

describe("live canvas: viewport, active tab and task", () => {
  type Seen = { id: string; kind: string; x: number; y: number; width: number; height: number };
  const keys = (o: object) => Object.keys(o).sort();
  const vp = (x: number, y: number, width: number, height: number, zoom = 1) => ({ viewport: { x, y, width, height, zoom } });
  const inView = (tab: Tab) => (tab.inView as Seen[] | undefined)?.map((n) => n.id) ?? [];
  const setTask = (cookie: string, id: string, task: string) => POST(req({ action: "setLiveTask", id, task }, { cookie }));
  const idOf = async (cookie: string) => (await (await GET(req(undefined, { cookie }))).json()).connections.at(-1).id as string;

  it("refuses a viewport that is not five bounded, finite numbers", async () => {
    const cookie = session();
    await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    const bad: unknown[] = [
      { x: "0", y: 0, width: 10, height: 10, zoom: 1 }, { x: 0, y: 0, width: 0, height: 10, zoom: 1 },
      { x: 0, y: 0, width: -5, height: 10, zoom: 1 }, { x: 0, y: 0, width: 1e9, height: 10, zoom: 1 },
      { x: 1e12, y: 0, width: 10, height: 10, zoom: 1 }, { x: 0, y: 0, width: 10, height: 10, zoom: 0 },
      { x: 0, y: 0, width: 10, height: 10, zoom: 100 }, { x: 0, y: 0, width: 10, height: 10 },
      { x: 0, y: 0, width: 10, height: 10, zoom: 1, title: "x" }, [0, 0, 10, 10, 1], "0,0,10,10", null,
    ];
    for (const viewport of bad) expect((await p.publish([], { viewport })).status, JSON.stringify(viewport)).toBe(400);
    await p.ok([], vp(-500.25, -400.5, 1000, 800, 0.5));
  }, 30000);

  it("lists only the top-level nodes in view, with kind and geometry, and no titles, bodies or media", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    await p.ok([], vp(-1000, -1000, 2000, 2000));
    let tab = (await read(t)).tabs[0]!;
    expect(tab.viewport).toEqual({ x: -1000, y: -1000, width: 2000, height: 2000, zoom: 1 });
    expect(inView(tab)).toEqual([seed.item]);
    const node = (tab.inView as Seen[])[0]!;
    expect(keys(node)).toEqual(["height", "id", "kind", "width", "x", "y"]);
    expect(node.kind).toBe("item");
    // The frame is in view; its text and picture layers are children, not top-level.
    await p.ok([], vp(1500, -2000, 3000, 4000));
    const r = await read(t);
    tab = r.tabs[0]!;
    expect(inView(tab)).toEqual([seed.frameId]);
    expect((tab.inView as Seen[])[0]!.kind).toBe("frame");
    for (const secret of ["Secret frame name", "Secret headline text", "Secret item title", "Private card", "gen/secret.png"]) expect(r.raw).not.toContain(secret);
    // A person's card is reported as kind "card" (its node type is "canvas-card"), with no title or body.
    await p.ok([], vp(-500, 2500, 1000, 1000));
    const cardRead = await read(t);
    expect(cardRead.tabs[0]!.inView).toEqual([expect.objectContaining({ id: seed.card, kind: "card" })]);
    expect(cardRead.raw).not.toContain("Private card");
    // Nothing in view.
    await p.ok([], vp(-90_000, -90_000, 100, 100));
    tab = (await read(t)).tabs[0]!;
    expect(tab.inView).toEqual([]);
    expect(tab.inViewOverflow).toBeUndefined();
  }, 30000);

  it("caps the nodes in view at 200 and reports the rest", async () => {
    await withFixtureDoc(sync.hocuspocus, B, (doc) => {
      for (let i = 0; i < 205; i++) {
        const tag = String.fromCharCode(97 + Math.floor(i / 676), 97 + (Math.floor(i / 26) % 26), 97 + (i % 26));
        placeItem(doc, { itemId: "u_" + "e".repeat(29) + tag, itemKind: "image", x: -60_000 + (i % 20) * 400, y: -60_000 + Math.floor(i / 20) * 400 }, LOCAL);
      }
    });
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: B });
    const p = new Publisher(cookie, B);
    await p.ok([], vp(-61_000, -61_000, 12_000, 12_000, 0.05));
    const tab = (await read(t)).tabs[0]!;
    expect((tab.inView as Seen[]).length).toBe(200);
    expect(tab.inViewOverflow).toBe(5);
  }, 30000);

  it("hides the nodes in view when the peer doc is not the browser's revision", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const p = new Publisher(cookie, A);
    const res = await POST(req({ action: "publishLiveCanvas", canvasId: A, tabId: p.tabId, seq: 1, revision: "c".repeat(64), selectedIds: [], overflow: 0, ...vp(-1000, -1000, 2000, 2000) }, { cookie }));
    expect(res.status).toBe(200);
    const tab = (await read(t)).tabs[0]!;
    expect(tab).toMatchObject({ state: "stale", reason: "revision_mismatch" });
    expect(tab.inView).toBeUndefined();
    expect(tab.inViewOverflow).toBeUndefined();
  }, 30000);

  it("keeps two tabs' viewports apart, and activeTabId follows the most recent focus and goes null", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const x = new Publisher(cookie, A), y = new Publisher(cookie, A);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await x.ok([], { ...vp(-1000, -1000, 2000, 2000), focused: true, visible: true });
    vi.setSystemTime(Date.now() + 1_000);
    await y.ok([], { ...vp(1500, -2000, 3000, 4000), focused: true, visible: true });
    let r = await read(t);
    const by = (l: Live) => Object.fromEntries(l.tabs.map((tab) => [tab.tabId, tab]));
    expect(inView(by(r)[x.tabId]!)).toEqual([seed.item]);
    expect(inView(by(r)[y.tabId]!)).toEqual([seed.frameId]);
    expect(r.activeTabId).toBe(y.tabId);
    expect([by(r)[x.tabId]!.active, by(r)[y.tabId]!.active]).toEqual([false, true]);
    // A heartbeat from a tab that was already focused does not take focus back.
    vi.setSystemTime(Date.now() + 1_000);
    await x.ok([], { ...vp(-1000, -1000, 2000, 2000), focused: true, visible: true });
    expect((await read(t)).activeTabId).toBe(y.tabId);
    // Y loses focus; X focused again later wins.
    vi.setSystemTime(Date.now() + 1_000);
    await y.ok([], { ...vp(1500, -2000, 3000, 4000), focused: false, visible: true });
    r = await read(t);
    expect(r.activeTabId).toBe(x.tabId);
    // A hidden tab is not active: none is focused and visible.
    await x.ok([], { ...vp(-1000, -1000, 2000, 2000), focused: true, visible: false });
    r = await read(t);
    expect(r.activeTabId).toBeNull();
    expect(r.tabs.every((tab) => tab.active === false)).toBe(true);
    // A tab id read still reports the active tab of the whole canvas.
    await y.ok([], { ...vp(1500, -2000, 3000, 4000), focused: true, visible: true });
    expect((await read(t, { tabId: x.tabId })).activeTabId).toBe(y.tabId);
    // A stale tab is never active.
    vi.setSystemTime(Date.now() + 16_000);
    expect((await read(t)).activeTabId).toBeNull();
    vi.useRealTimers();
  }, 30000);

  it("keeps three cases apart: a focused tab with nothing selected, a background tab read by id, and no focused tab", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const bg = new Publisher(cookie, A), fg = new Publisher(cookie, A);
    const bgView = vp(-1000, -1000, 2000, 2000), fgView = vp(1500, -2000, 3000, 4000, 0.5);
    await bg.ok([seed.item], { ...bgView, focused: false, visible: true });
    await fg.ok([], { ...fgView, focused: true, visible: true });
    // (b) A focused tab with zero selected: it is the active tab, `empty`, and still has its viewport and nodes in view.
    let r = await read(t);
    expect(r.activeTabId).toBe(fg.tabId);
    const focusedEmpty = r.tabs.find((tab) => tab.tabId === fg.tabId)!;
    expect(focusedEmpty).toMatchObject({ state: "empty", selectedIds: [], active: true, focused: true, viewport: fgView.viewport });
    expect(inView(focusedEmpty)).toEqual([seed.frameId]);
    // (c) A background tab asked for by id: that tab's own selection and viewport, marked not active and not focused;
    // activeTabId still names the other tab, and the active tab is not returned in its place.
    r = await read(t, { tabId: bg.tabId });
    expect(r.tabs.map((tab) => tab.tabId)).toEqual([bg.tabId]);
    expect(r.tabs[0]).toMatchObject({ state: "live", selectedIds: [seed.item], active: false, focused: false, viewport: bgView.viewport });
    expect(inView(r.tabs[0]!)).toEqual([seed.item]);
    expect(r.activeTabId).toBe(fg.tabId);
    // (a) No focused canvas tab: activeTabId is null while both tabs are still listed, each with its own state.
    await fg.ok([], { ...fgView, focused: false, visible: true });
    r = await read(t);
    expect(r.activeTabId).toBeNull();
    expect(r.tabs).toHaveLength(2);
    expect(r.tabs.every((tab) => tab.active === false && tab.focused === false)).toBe(true);
    expect(r.tabs.find((tab) => tab.tabId === fg.tabId)).toMatchObject({ state: "empty", viewport: fgView.viewport });
  }, 30000);

  // Review of 0f8efc2f..7a50b825, WARN 2: a tab whose revision is not the peer doc's is never the active tab.
  it("a focused tab on another revision is not active, also on a tab id read", async () => {
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const x = new Publisher(cookie, A);
    await x.ok([seed.item], { focused: true, visible: true });
    const odd = randomUUID();
    const res = await POST(req({ action: "publishLiveCanvas", canvasId: A, tabId: odd, seq: 1, revision: "c".repeat(64), selectedIds: [], overflow: 0, focused: true, visible: true }, { cookie }));
    expect(res.status).toBe(200);
    let r = await read(t);
    expect(r.activeTabId).toBe(x.tabId);
    expect(r.tabs.find((tab) => tab.tabId === odd)).toMatchObject({ state: "stale", reason: "revision_mismatch", active: false });
    r = await read(t, { tabId: odd });
    expect(r.activeTabId).toBe(x.tabId);
    expect(r.tabs[0]).toMatchObject({ tabId: odd, active: false });
    // With the matching tab unfocused, nothing is active: the mismatched tab does not take over.
    await x.ok([seed.item], { focused: false, visible: true });
    r = await read(t);
    expect(r.activeTabId).toBeNull();
    expect(r.tabs.every((tab) => tab.active === false)).toBe(true);
  }, 30000);

  it("returns the owner's task as untrusted text, and none_supplied without one", async () => {
    const cookie = session();
    const res = await POST(req({ action: "create", name: "Task agent", kind: "mcp", scope: { type: "canvas", canvasId: A }, live: true, task: "Find a layout for the hero." }, { cookie }));
    expect(res.status).toBe(200);
    const created = await res.json();
    expect(created.connection.task).toBe("Find a layout for the hero.");
    let r = await read(created.token);
    expect(r.task).toBe(UNTRUSTED_PREFIX + "\n" + JSON.stringify("Find a layout for the hero."));
    expect(r.taskState).toBe("supplied");
    // Edited, then cleared.
    expect((await setTask(cookie, created.connection.id, "Pick the warmer palette.")).status).toBe(200);
    r = await read(created.token);
    expect(r.task).toBe(UNTRUSTED_PREFIX + "\n" + JSON.stringify("Pick the warmer palette."));
    expect((await setTask(cookie, created.connection.id, "")).status).toBe(200);
    r = await read(created.token);
    expect(r).toMatchObject({ task: null, taskState: "none_supplied" });
    // A pairing made without one.
    const plain = await pair(cookie, { type: "canvas", canvasId: A });
    expect(await read(plain)).toMatchObject({ task: null, taskState: "none_supplied" });
  }, 30000);

  it("refuses an oversized task, a task on a pairing without live, and another owner's edit", async () => {
    const cookie = session(), other = session();
    const create = (body: Record<string, unknown>) => POST(req({ action: "create", name: "x", kind: "mcp", scope: { type: "canvas", canvasId: A }, ...body }, { cookie }));
    expect((await create({ live: true, task: "t".repeat(2001) })).status).toBe(400);
    expect((await create({ live: true, task: "t".repeat(2000) })).status).toBe(200);
    expect((await create({ task: "No live" })).status).toBe(400);
    expect((await create({ live: false, task: "No live" })).status).toBe(400);
    const id = await idOf(cookie);
    expect((await setTask(cookie, id, "t".repeat(2001))).status).toBe(400);
    expect((await setTask(other, id, "Hijack")).status).toBe(404);
    await pair(cookie, { type: "canvas", canvasId: A }, null);
    expect((await setTask(cookie, await idOf(cookie), "No live")).status).toBe(400);
  }, 30000);

  it("a task edit ends a pending wait with a new cursor, with or without open tabs", async () => {
    const waitCall = (token: string, args: Record<string, unknown>) =>
      mcp(new Request(ORIGIN + "/api/agent/connect/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: LIVE, arguments: args } }),
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } }));
    const cookie = session();
    const t = await pair(cookie, { type: "canvas", canvasId: A });
    const id = await idOf(cookie);
    for (const withTab of [false, true]) {
      if (withTab) await new Publisher(cookie, A).ok([seed.item]);
      const before = await read(t);
      const started = Date.now();
      const pending = waitCall(t, { since: before.cursor, waitMs: 10_000 });
      await new Promise((r) => setTimeout(r, 100));
      expect((await setTask(cookie, id, "Task " + withTab)).status).toBe(200);
      const res = await pending;
      expect(res.status).toBe(200);
      const after = JSON.parse(text(await res.json() as Rpc).slice(UNTRUSTED_PREFIX.length + 1)) as Live;
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(after.cursor).not.toBe(before.cursor);
      expect(after.task).toContain("Task " + withTab);
    }
  }, 30000);

  it("says what it cannot see, and the viewport and task grant no edit and reach no selection", async () => {
    const cookie = session();
    const res = await POST(req({ action: "create", name: "Task agent", kind: "mcp", scope: { type: "canvas", canvasId: A }, live: true, task: "Move the private card next to the item." }, { cookie }));
    const t = (await res.json()).token as string;
    const p = new Publisher(cookie, A);
    await p.ok([], { ...vp(-1000, -1000, 2000, 5000), focused: true, visible: true });
    const r = await read(t);
    expect(r.notVisible).toEqual(["pixels", "titles and text bodies", "other tabs' owners", "other canvases", "chat"]);
    expect(inView(r.tabs[0]!)).toContain(seed.card);
    expect(await refusal(t, "update_card", { nodeId: seed.card, title: "Hijacked" })).toContain("selection is read-only");
    expect(await refusal(t, "move_nodes", { nodeIds: [seed.card, seed.item], dx: 10, dy: 10 })).toContain("selection is read-only");
    const sel = text(await call(t, "get_selection", {}));
    for (const leak of [seed.card, seed.item, "Move the private card"]) expect(sel).not.toContain(leak);
    const canvas = text(await call(t, "get_canvas", {}));
    expect(canvas).not.toContain("Move the private card");
  }, 30000);
});
