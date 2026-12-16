// @vitest-environment node
// Read-only observer pairings (Slice B, 2026-12-12): real Connect routes, a test sync server and the real observe peer.
// The sync grant endpoint is stubbed. Synthetic ids and text only.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeSnapshot, encodeStateAsUpdate, snapshot } from "yjs";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { authenticate, CONNECT_TOOLS, ConnectError, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { assertObserverRequest } from "../../../src/agent-server/connect/live-owner";
import { findObserver, observerRequest, observerStateForTests, sharedPeerForTests } from "../../../src/agent-server/connect/observer";
import { startTestSync, fixtureGrant, withFixtureDoc } from "../../../../sync/test/fixture";
import { loadDocState, updateCount } from "../../../../sync/src/store";
import { canvasDocName, LOCAL, ops, placeItem, setReference } from "@stash/doc";
import { UNTRUSTED_PREFIX } from "@stash/agent/tools";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";

const frame = vi.hoisted(() => ({ renderReviewFrame: vi.fn(), assertReviewCurrent: vi.fn() }));
vi.mock("@/agent-server/connect/review-frame", () => frame);

// Counts every entry into the ordinary Connect MCP server (buildServer, edit context, frame grants, jobs).
const remote = vi.hoisted(() => ({ ordinary: 0 }));
vi.mock("@stash/agent/remote", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/agent/remote")>();
  return { ...real, remoteMcp: (...a: Parameters<typeof real.remoteMcp>) => { remote.ordinary++; return real.remoteMcp(...a); } };
});

const LIVE = "get_live_canvas";
const ORIGIN = "http://127.0.0.1:5911";
const url = ORIGIN + "/api/agent/connect";
const A = "observer-a", B = "observer-b", BLANK = "observer-blank", HELD = "observer-held", BUDGET = "observer-budget";
type Rpc = { result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] }; error?: { code: number; message: string } };
type Tab = { tabId: string; state: string; reason?: string; selectedIds?: string[]; references?: Record<string, unknown>[]; referencesOmitted?: number; active?: boolean; [k: string]: unknown };
type Live = { canvasId: string; actor: string; access?: string; cursor: string; state?: string; reason?: string; tabs: Tab[]; activeTabId: string | null; task: string | null; taskState: string; goal: string | null; goalState: string; notVisible: string[] };

function req(body?: unknown, headers: Record<string, string> = {}, target = url, signal?: AbortSignal) {
  return new Request(target, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), signal, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });
}
const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;
async function create(cookie: string, body: Record<string, unknown>) { return POST(req({ action: "create", name: "Agent", ...body }, cookie ? { cookie } : {})); }
async function observer(cookie: string, canvasId: string): Promise<{ token: string; id: string }> {
  const res = await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId } });
  expect(res.status, await res.clone().text()).toBe(200);
  const d = await res.json(); return { token: d.token, id: d.connection.id };
}
async function livePair(cookie: string, canvasId: string, task?: string): Promise<{ token: string; id: string }> {
  const res = await create(cookie, { kind: "mcp", scope: { type: "canvas", canvasId }, live: true, ...(task ? { task } : {}) });
  expect(res.status, await res.clone().text()).toBe(200);
  const d = await res.json(); return { token: d.token, id: d.connection.id };
}
const setGoal = (cookie: string, canvasId: string, goal: string, headers: Record<string, string> = {}, target = url) =>
  POST(req({ action: "setLiveGoal", canvasId, goal }, { cookie, ...headers }, target));
const revoke = (cookie: string, id: string) => POST(req({ action: "revoke", id }, { cookie }));
const listOf = async (cookie: string) => (await (await GET(req(undefined, { cookie }))).json()).connections as Record<string, unknown>[];
function mcpReq(token: string, method: string, params: unknown, signal?: AbortSignal, headers: Record<string, string> = {}, target = ORIGIN + "/api/agent/connect/mcp") {
  return mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token, ...headers }, target, signal));
}
const liveCall = (token: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => mcpReq(token, "tools/call", { name: LIVE, arguments: args }, signal);
const text = (d: Rpc) => d.result?.content?.[0]?.text ?? d.error?.message ?? "";
async function parsed(res: Response): Promise<Live> {
  expect(res.status, res.status === 200 ? "" : await res.clone().text()).toBe(200);
  const d = await res.json() as Rpc, t = text(d);
  expect(d.result?.isError, t).not.toBe(true);
  expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
  return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1)) as Live;
}
const read = async (token: string, args: Record<string, unknown> = {}) => parsed(await liveCall(token, args));
/** No live payload: refused at HTTP, or an MCP error with no cursor or tabs in it. */
async function noPayload(res: Response) {
  if (res.status !== 200) return;
  const d = await res.json() as Rpc, t = text(d);
  expect(d.result?.isError ?? !!d.error, t).toBe(true);
  expect(t).not.toContain("cursor");
  expect(t).not.toContain("paired_browser");
}
const toolsOf = async (token: string) => ((await (await mcpReq(token, "tools/list", {})).json()) as Rpc).result!.tools!.map((t) => t.name);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what); await pause(10); }
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
async function replica(canvasId: string): Promise<Doc> {
  const u = await withFixtureDoc(sync.hocuspocus, canvasId, (doc) => encodeStateAsUpdate(doc));
  const d = new Doc(); applyUpdate(d, u); return d;
}
const revisionOf = (d: Doc) => createHash("sha256").update(encodeSnapshot(snapshot(d))).digest("hex");
/** Stored revision of a canvas doc (materialized from the log), its node map and its row count. */
function stored(canvasId: string) {
  const name = canvasDocName(PERSONAL_WORKSPACE_ID, canvasId), state = loadDocState(sync.db, name), d = new Doc();
  if (state) applyUpdate(d, state);
  const out = { revision: revisionOf(d), nodes: JSON.stringify({ nodes: ops.listItemNodes(d), meta: d.getMap("meta").toJSON() }), count: updateCount(sync.db, name) };
  d.destroy(); return out;
}

class Publisher {
  readonly tabId = randomUUID();
  seq = 0;
  constructor(readonly cookie: string, readonly canvasId: string) {}
  async ok(selectedIds: string[], extra: Record<string, unknown> = {}) {
    const revision = (extra.revision as string | undefined) ?? revisionOf(await replica(this.canvasId));
    const res = await POST(req({ action: "publishLiveCanvas", canvasId: this.canvasId, tabId: this.tabId, seq: ++this.seq, revision, selectedIds, overflow: 0, ...extra }, { cookie: this.cookie }));
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json() as Promise<{ accepted: true; cursor: string }>;
  }
}

let seed: { item: string; other: string };
/** Grant fetches for canvases in `held` wait until released: a document load still in flight. */
const held = new Map<string, { started: boolean; release: () => void; gate: Promise<void> }>();
/** Grant fetches per canvas: one per observe peer open. */
const fetches = new Map<string, number>();
/** Canvases whose next grant fetch fails once. */
const failOnce = new Set<string>();
function hold(canvasId: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = { started: false, release, gate };
  held.set(canvasId, h); return h;
}

beforeAll(async () => {
  sync = await startTestSync({ dbPath: process.env.STASH_CANVAS_DB!, resolveItem: (id) => /^u_[a-z]{32}$/.test(id) ? { id, kind: "image" } : null });
  for (const id of [A, B, BLANK, HELD, BUDGET]) fixtureGrant(id);
  vi.stubGlobal("fetch", vi.fn(async (u: string, init?: RequestInit) => {
    const id = decodeURIComponent(String(u).match(/canvases\/([^/]+)\/sync-grant/)![1]!);
    fetches.set(id, (fetches.get(id) ?? 0) + 1);
    const h = held.get(id);
    if (h) {
      h.started = true;
      // A held fetch ends early only when its own signal aborts (the grant fetch bound).
      await new Promise<void>((resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) return reject(sig.reason);
        sig?.addEventListener("abort", () => reject(sig.reason), { once: true });
        void h.gate.then(resolve);
      });
    }
    if (failOnce.delete(id)) return Response.json({ error: "synthetic failure" }, { status: 503 });
    // A fresh grant per open: grants last 5 minutes and this file runs longer.
    const grant = fixtureGrant(id);
    return Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt });
  }));
  seed = await withFixtureDoc(sync.hocuspocus, A, (doc) => {
    const item = placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 0 }, LOCAL);
    setReference(doc, item, { referenceRole: "layout", referenceNote: "Use the grid." }, LOCAL);
    const other = placeItem(doc, { itemId: "u_" + "c".repeat(32), itemKind: "image", x: 0, y: -3000 }, LOCAL);
    return { item, other };
  });
  await withFixtureDoc(sync.hocuspocus, B, () => undefined);
  await withFixtureDoc(sync.hocuspocus, HELD, () => undefined);
}, 30000);
afterAll(async () => { vi.unstubAllGlobals(); await sync?.stop(); });
beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests(); held.clear(); remote.ordinary = 0;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("observer: creation and eligibility (case 1)", () => {
  it("refuses ineligible requests and leaves no pairing and no goal", async () => {
    const cookie = session();
    expect((await create(cookie, { kind: "observer", scope: { type: "library" } })).status).toBe(400);
    expect((await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId: A }, live: true })).status).toBe(400);
    expect((await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId: A }, task: "x" })).status).toBe(400);
    expect((await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId: "observer-unregistered" } })).status).toBe(403);
    // A remote-open caller.
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    const remoteHeaders = { cookie, host: "studio.example.test", origin: "https://studio.example.test", "sec-fetch-site": "same-origin" };
    const remoteCreate = await POST(req({ action: "create", name: "x", kind: "observer", scope: { type: "canvas", canvasId: A } }, remoteHeaders, "https://studio.example.test/api/agent/connect"));
    expect(remoteCreate.status).not.toBe(200);
    expect((await setGoal(cookie, A, "Remote goal", remoteHeaders, "https://studio.example.test/api/agent/connect")).status).not.toBe(200);
    vi.unstubAllEnvs();
    vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open");
    vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
    // Past the route: Google mode and a non-loopback request are refused by the glue itself.
    vi.stubEnv("STASH_AUTH_MODE", "google");
    expect(() => assertObserverRequest(req(), A)).toThrow(expect.objectContaining({ status: 403 }));
    vi.stubEnv("STASH_AUTH_MODE", "open");
    expect(() => assertObserverRequest(req(undefined, {}, "https://studio.example.test/api/agent/connect"), A)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => assertObserverRequest(req(), "observer-unregistered")).toThrow(expect.objectContaining({ status: 403 }));
    // A goal needs an eligible pairing on that canvas: none, then an ordinary (not live) pairing.
    expect((await setGoal(cookie, A, "No pairing")).status).toBe(403);
    expect((await create(cookie, { kind: "mcp", scope: { type: "canvas", canvasId: A } })).status).toBe(200);
    expect((await setGoal(cookie, A, "Plain pairing")).status).toBe(403);
    expect((await listOf(cookie)).filter((c) => c.kind === "observer")).toEqual([]);
    const o = await observer(cookie, A);
    expect(await read(o.token)).toMatchObject({ goal: null, goalState: "none_supplied" });
  }, 30000);

  it("a first observer pairing without a cookie succeeds and sets the owner cookie; observers count toward 8 per owner", async () => {
    const res = await create("", { kind: "observer", scope: { type: "canvas", canvasId: A } });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    expect(cookie).toMatch(/^stash_v2_agent_owner=/);
    // A later create renews the same cookie.
    const again = await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId: A } });
    expect(again.headers.get("set-cookie")?.split(";")[0]).toBe(cookie);
    for (let i = 2; i < 8; i++) expect((await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId: A } })).status).toBe(200);
    expect((await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId: A } })).status).toBe(429);
    expect((await create(cookie, { kind: "mcp", scope: { type: "canvas", canvasId: A } })).status).toBe(429);
    const listed = await listOf(cookie);
    expect(listed).toHaveLength(8);
    expect(Object.keys(listed[0]!).sort()).toEqual(["expires", "goal", "id", "kind", "lastSeen", "name", "scope"]);
    expect((listed[0]!.expires as number) - Date.now()).toBeGreaterThan(24 * 60 * 60_000 - 60_000);
  }, 30000);
});

describe("observer: one tool and no edit context (cases 2 and 4)", () => {
  it("lists exactly get_live_canvas; every Connect tool fails and the doc does not change", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    expect(await toolsOf(o.token)).toEqual([LIVE]);
    const before = stored(A);
    for (const name of [...CONNECT_TOOLS, "get_live_canvas_extra"]) {
      const d = await (await mcpReq(o.token, "tools/call", { name, arguments: { nodeIds: [seed.item], dx: 5, dy: 5, itemId: "u_" + "a".repeat(32), itemKind: "image", x: 1, y: 1, cardKind: "note", title: "x" } })).json() as Rpc;
      expect(d.result?.isError ?? !!d.error, name).toBe(true);
      expect(text(d), name).toContain("not found");
    }
    expect(stored(A)).toEqual(before);
    expect(remote.ordinary).toBe(0);
  }, 60000);

  it("never enters the ordinary Connect server, and has no task, history, job, send, cancel or task edit", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    await new Publisher(cookie, A).ok([seed.item]);
    const r = await read(o.token);
    expect(r).toMatchObject({ access: "observe", task: null, taskState: "none_supplied" });
    expect(remote.ordinary).toBe(0);
    for (const body of [{ action: "send", id: o.id, message: "hello" }, { action: "cancel", id: o.id }, { action: "setLiveTask", id: o.id, task: "x" }]) {
      const res = await POST(req(body, { cookie }));
      expect(res.status, body.action).toBe(400);
    }
    const row = (await listOf(cookie)).find((c) => c.id === o.id)!;
    for (const k of ["task", "history", "job", "live"]) expect(row, k).not.toHaveProperty(k);
  }, 30000);
});

describe("observer: document immutability (case 3)", () => {
  it("reads an initialized canvas without changing its stored revision, nodes or row count", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    await new Publisher(cookie, A).ok([seed.item]);
    await until(() => !sync.hocuspocus.documents.has(canvasDocName(PERSONAL_WORKSPACE_ID, A)), "canvas A unloaded");
    const before = stored(A);
    for (let i = 0; i < 3; i++) expect((await read(o.token)).tabs[0]).toMatchObject({ state: "live" });
    await until(() => !sync.hocuspocus.documents.has(canvasDocName(PERSONAL_WORKSPACE_ID, A)), "canvas A unloaded again");
    expect(stored(A)).toEqual(before);
  }, 30000);

  it("on a blank canvas the observer read fails and persists nothing; a browser then initializes it normally", async () => {
    const cookie = session();
    const o = await observer(cookie, BLANK);
    await noPayload(await liveCall(o.token));
    expect(updateCount(sync.db, canvasDocName(PERSONAL_WORKSPACE_ID, BLANK))).toBe(0);
    const meta = await withFixtureDoc(sync.hocuspocus, BLANK, (doc) => doc.getMap("meta").get("schemaVersion"));
    expect(meta).toBe(1);
    expect(updateCount(sync.db, canvasDocName(PERSONAL_WORKSPACE_ID, BLANK))).toBeGreaterThan(0);
    expect(await read(o.token)).toMatchObject({ canvasId: BLANK, access: "observe" });
  }, 30000);
});

describe("observer: goal, task and access (case 5)", () => {
  it("live and observer pairings both read the goal; only live reads the task and keeps its write tools", async () => {
    const cookie = session();
    const l = await livePair(cookie, A, "Owner task text");
    const o = await observer(cookie, A);
    expect((await setGoal(cookie, A, "Shared goal text")).status).toBe(200);
    await new Publisher(cookie, A).ok([seed.item]);
    const lr = await read(l.token), or = await read(o.token);
    const goal = UNTRUSTED_PREFIX + "\n" + JSON.stringify("Shared goal text");
    expect(lr).toMatchObject({ goal, goalState: "supplied", task: UNTRUSTED_PREFIX + "\n" + JSON.stringify("Owner task text"), taskState: "supplied" });
    expect(lr).not.toHaveProperty("access");
    expect(or).toMatchObject({ access: "observe", goal, goalState: "supplied", task: null, taskState: "none_supplied" });
    expect(Object.keys(or).sort()).toEqual(["access", "activeTabId", "actor", "canvasId", "cursor", "goal", "goalState", "notVisible", "tabs", "task", "taskState"]);
    expect(or.tabs.map((t) => t.tabId)).toEqual(lr.tabs.map((t) => t.tabId));
    const lt = await toolsOf(l.token);
    for (const t of CONNECT_TOOLS) expect(lt).toContain(t);
    expect(lt).toContain(LIVE);
    expect(await toolsOf(o.token)).toEqual([LIVE]);
    // The list shows which pairings receive the goal.
    for (const c of await listOf(cookie)) expect(c.goal).toBe("Shared goal text");
    // Blank clears it.
    expect((await setGoal(cookie, A, "   ")).status).toBe(200);
    expect(await read(o.token)).toMatchObject({ goal: null, goalState: "none_supplied" });
  }, 30000);
});

describe("observer: independent revocation (case 6)", () => {
  it("revoking one of several eligible pairings keeps tabs and goal; the last one clears both", async () => {
    for (const order of [["observer", "live"], ["live", "observer"]] as const) {
      resetBrokerForTests();
      const cookie = session();
      const pairs = { live: await livePair(cookie, A), observer: await observer(cookie, A) };
      const p = new Publisher(cookie, A);
      await p.ok([seed.item]);
      expect((await setGoal(cookie, A, "Goal " + order[0])).status).toBe(200);
      expect((await revoke(cookie, pairs[order[0]].id)).status).toBe(200);
      const survivor = await read(pairs[order[1]].token);
      expect(survivor.tabs).toHaveLength(1);
      expect(survivor.goal).toContain("Goal " + order[0]);
      expect((await revoke(cookie, pairs[order[1]].id)).status).toBe(200);
      // Publishing is refused, and a new pairing inherits neither tabs nor goal.
      const res = await POST(req({ action: "publishLiveCanvas", canvasId: A, tabId: p.tabId, seq: ++p.seq, revision: revisionOf(await replica(A)), selectedIds: [], overflow: 0 }, { cookie }));
      expect(res.status).toBe(403);
      const fresh = await observer(cookie, A);
      expect(await read(fresh.token)).toMatchObject({ tabs: [], state: "unavailable", goal: null, goalState: "none_supplied" });
    }
  }, 60000);

  it("expiry of the last eligible pairing clears the goal; the goal survives the 60 s tab drop", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    await new Publisher(cookie, A).ok([seed.item]);
    expect((await setGoal(cookie, A, "Lasting goal")).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await read(o.token)).toMatchObject({ tabs: [], state: "unavailable", goalState: "supplied" });
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    expect((await liveCall(o.token)).status).toBe(401);
    vi.useRealTimers();
    const next = await observer(session(), A);
    expect(await read(next.token)).toMatchObject({ goal: null });
    const same = await observer(cookie, A);
    expect(await read(same.token)).toMatchObject({ goal: null, goalState: "none_supplied" });
  }, 30000);
});

describe("observer: concurrent waits (case 7)", () => {
  it("twelve waits all wake on a change, an ordinary write is not delayed, and every slot is freed", async () => {
    const cookie = session(), writer = session();
    const o1 = await observer(cookie, A), o2 = await observer(cookie, A);
    const w = await livePair(writer, A);
    const p = new Publisher(cookie, A);
    const { cursor } = await p.ok([seed.item]);
    const waits = Array.from({ length: 12 }, (_, i) => liveCall(i % 2 ? o1.token : o2.token, { since: cursor, waitMs: 10_000 }));
    await until(() => observerStateForTests().pending === 12, "twelve pending waits");
    const t0 = Date.now();
    const card = await (await mcpReq(w.token, "tools/call", { name: "add_card", arguments: { cardKind: "note", title: "Ordinary write" } })).json() as Rpc;
    expect(text(card)).toContain("nodeId");
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(observerStateForTests().pending).toBe(12);
    await p.ok([seed.other]);
    const results = await Promise.all(waits.map(async (r) => parsed(await r)));
    for (const r of results) expect(r.cursor).not.toBe(cursor);
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 60000);

  it("refuses a 33rd pending wait on one pairing; a goal edit ends the 32", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    const first = await read(o.token);
    const waits = Array.from({ length: 32 }, () => liveCall(o.token, { since: first.cursor, waitMs: 10_000 }));
    await until(() => observerStateForTests().pending === 32, "32 pending waits");
    const extra = await liveCall(o.token, { since: first.cursor, waitMs: 10_000 });
    expect(extra.status).toBe(429);
    expect((await setGoal(cookie, A, "Wake up")).status).toBe(200);
    for (const r of await Promise.all(waits)) expect((await parsed(r)).goal).toContain("Wake up");
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 60000);
});

describe("observer: authorization during waits and document load (case 8)", () => {
  it("revocation, expiry and abort during a wait return no live payload", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    const { cursor } = await read(o.token);
    const revoked = liveCall(o.token, { since: cursor, waitMs: 10_000 });
    await until(() => observerStateForTests().pending === 1, "pending");
    expect((await revoke(cookie, o.id)).status).toBe(200);
    await noPayload(await revoked);
    const ab = new AbortController(), o2 = await observer(cookie, A);
    const aborted = liveCall(o2.token, { since: cursor, waitMs: 10_000 }, ab.signal);
    await until(() => observerStateForTests().pending === 1, "pending");
    ab.abort();
    await noPayload(await aborted.catch(() => new Response(null, { status: 499 })));
    const o3 = await observer(cookie, A);
    const c3 = (await read(o3.token)).cursor;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000 - 300);
    const expired = liveCall(o3.token, { since: c3, waitMs: 10_000 });
    await until(() => observerStateForTests().pending === 1, "pending");
    vi.setSystemTime(Date.now() + 1_000);
    await noPayload(await expired);
    vi.useRealTimers();
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 60000);

  it("revocation, expiry and abort during the document load return no live payload", async () => {
    const cookie = session();
    for (const how of ["revoke", "expire", "abort"] as const) {
      const o = await observer(cookie, HELD);
      const h = hold(HELD), ab = new AbortController();
      if (how === "expire") { vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }); vi.setSystemTime(Date.now() + 24 * 60 * 60_000 - 300); }
      const pending = liveCall(o.token, {}, ab.signal).catch(() => new Response(null, { status: 499 }));
      await until(() => h.started, "grant fetch started");
      if (how === "revoke") expect((await revoke(cookie, o.id)).status).toBe(200);
      if (how === "expire") vi.setSystemTime(Date.now() + 1_000);
      if (how === "abort") ab.abort();
      h.release();
      await noPayload(await pending);
      vi.useRealTimers(); held.clear();
      await until(() => observerStateForTests().peers === 0 && observerStateForTests().permits === 0, "slots freed after " + how);
    }
  }, 60000);
});

describe("observer: boundaries (case 9)", () => {
  it("allows 600 reads per rolling minute, refuses the 601st with Retry-After, and the refusal does not extend freshness", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    // An invalid tab id is still a get_live_canvas read for the limit, and opens no document.
    for (let i = 0; i < 600; i++) expect((await liveCall(o.token, { tabId: "x" })).status, String(i)).toBe(200);
    const seen = (await listOf(cookie)).find((c) => c.id === o.id)!.lastSeen;
    vi.setSystemTime(Date.now() + 1_000);
    const refused = await liveCall(o.token, { tabId: "x" });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect((await listOf(cookie)).find((c) => c.id === o.id)!.lastSeen).toBe(seen);
    // tools/list is not a read: still allowed under the request limit.
    expect((await mcpReq(o.token, "tools/list", {})).status).toBe(200);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await liveCall(o.token, { tabId: "x" })).status).toBe(200);
  }, 120000);

  it("allows 1,200 requests per rolling minute and refuses the 1,201st with Retry-After", async () => {
    const o = await observer(session(), A);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (let i = 0; i < 1200; i++) expect((await mcpReq(o.token, "tools/list", {})).status, String(i)).toBe(200);
    const refused = await mcpReq(o.token, "tools/list", {});
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    vi.setSystemTime(Date.now() + 60_001);
    expect((await mcpReq(o.token, "tools/list", {})).status).toBe(200);
  }, 120000);

  it("bounds the goal to 2,000 characters and waitMs to 15 seconds", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    expect((await setGoal(cookie, A, "g".repeat(2001))).status).toBe(400);
    expect((await setGoal(cookie, A, "g".repeat(2000))).status).toBe(200);
    expect((await read(o.token)).goal).toBe(UNTRUSTED_PREFIX + "\n" + JSON.stringify("g".repeat(2000)));
    const d = await (await liveCall(o.token, { waitMs: 15_001 })).json() as Rpc;
    expect(d.result?.isError ?? !!d.error).toBe(true);
  }, 30000);

  it("keeps the 10,000-byte reference budget for an observer read", async () => {
    const ids = await withFixtureDoc(sync.hocuspocus, BUDGET, (doc) => Array.from({ length: 40 }, (_, i) => {
      const id = placeItem(doc, { itemId: "u_" + "d".repeat(30) + String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)), itemKind: "image", x: i * 300, y: 0 }, LOCAL);
      setReference(doc, id, { referenceRole: "layout", referenceNote: "Budget note " + i + " " + "q".repeat(400) }, LOCAL);
      return id;
    }));
    const cookie = session();
    const o = await observer(cookie, BUDGET);
    await new Publisher(cookie, BUDGET).ok(ids);
    await new Publisher(cookie, BUDGET).ok(ids);
    const r = await read(o.token);
    const bytes = r.tabs.flatMap((x) => x.references ?? []).reduce((n, { id: _id, ...f }) => n + Buffer.byteLength(JSON.stringify(f)), 0);
    expect(bytes).toBeLessThanOrEqual(10_000);
    expect(r.tabs.map((x) => (x.references?.length ?? 0) + Number(x.referencesOmitted ?? 0))).toEqual([40, 40]);
  }, 30000);

  it("an ordinary live pairing keeps its 240-wait allowance exactly: 239 and 240 pass, 241 is refused", async () => {
    const cookie = session();
    const l = await livePair(cookie, A);
    await new Publisher(cookie, A).ok([seed.item]);
    for (let i = 1; i <= 240; i++) expect((await liveCall(l.token, { waitMs: 1 })).status, String(i)).toBe(200);
    expect((await liveCall(l.token, { waitMs: 1 })).status).toBe(429);
  }, 180000);
});

describe("observer: isolation across owners, canvases and revisions (case 10)", () => {
  it("each observer reads only its owner's tabs and goal on its canvas; a tab on another revision is stale and not active", async () => {
    const one = session(), two = session();
    const o1A = await observer(one, A), o2A = await observer(two, A), o1B = await observer(one, B);
    const p1A = new Publisher(one, A), p2A = new Publisher(two, A), p1B = new Publisher(one, B);
    await p1A.ok([seed.item], { focused: true, visible: true });
    await p2A.ok([seed.other]);
    await p1B.ok([]);
    expect((await setGoal(one, A, "Goal one A")).status).toBe(200);
    expect((await setGoal(two, A, "Goal two A")).status).toBe(200);
    const r1A = await read(o1A.token), r2A = await read(o2A.token), r1B = await read(o1B.token);
    expect(r1A.tabs.map((t) => t.tabId)).toEqual([p1A.tabId]);
    expect(r2A.tabs.map((t) => t.tabId)).toEqual([p2A.tabId]);
    expect(r1B.tabs.map((t) => t.tabId)).toEqual([p1B.tabId]);
    expect(r1A.goal).toContain("Goal one A");
    expect(r2A.goal).toContain("Goal two A");
    expect(r1B).toMatchObject({ canvasId: B, goal: null, goalState: "none_supplied" });
    expect(r1A.activeTabId).toBe(p1A.tabId);
    for (const leak of [p2A.tabId, p1B.tabId, "Goal two A"]) expect(JSON.stringify(r1A)).not.toContain(leak);
    // The same tab on another revision.
    await p1A.ok([seed.item], { focused: true, visible: true, revision: "b".repeat(64) });
    const moved = await read(o1A.token);
    expect(moved.tabs[0]).toMatchObject({ state: "stale", reason: "revision_mismatch", active: false });
    expect(moved.activeTabId).toBeNull();
  }, 30000);
});

describe("observer: token exclusivity (case 11)", () => {
  it("an observer token is unknown to the companion route and to MCP and companion authentication; others never reach the observer server", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    const l = await livePair(cookie, A);
    const unknown = "u".repeat(43);
    const poll = (token: string) => worker(req({ action: "poll" }, { authorization: "Bearer " + token }, ORIGIN + "/api/agent/connect/companion"));
    const [byObserver, byUnknown] = [await poll(o.token), await poll(unknown)];
    expect(byObserver.status).toBe(401);
    expect(await byObserver.text()).toBe(await byUnknown.text());
    const bearer = (token: string) => req(undefined, { authorization: "Bearer " + token });
    for (const kind of ["mcp", "companion"] as const) {
      expect(() => authenticate(bearer(o.token), kind)).toThrow(ConnectError);
      expect(() => authenticate(bearer(o.token), kind)).toThrow("Connection is expired or revoked");
    }
    expect(() => authenticate(bearer(l.token), "observer")).toThrow("Connection is expired or revoked");
    expect(authenticate(bearer(o.token), "observer").id).toBe(o.id);
    expect(await toolsOf(o.token)).toEqual([LIVE]);
    expect((await toolsOf(l.token)).length).toBeGreaterThan(1);
    // A companion credential is not an observer either.
    const comp = await create(cookie, { kind: "companion", scope: { type: "canvas", canvasId: A } });
    const compToken = (await comp.json()).token as string;
    expect(() => authenticate(bearer(compToken), "observer")).toThrow("Connection is expired or revoked");
  }, 30000);
});

describe("observer: shared peer, read fence and publish (cases 7, 8 and 11)", () => {
  it("concurrent reads of one canvas share one in-flight peer open and hold at most 4 document permits", async () => {
    const cookie = session();
    const o = await observer(cookie, HELD);
    fetches.set(HELD, 0);
    const h = hold(HELD);
    const reads = Array.from({ length: 8 }, () => liveCall(o.token));
    await until(() => h.started && observerStateForTests().permits === 4, "four permits held");
    await pause(100);
    expect(fetches.get(HELD)).toBe(1);
    expect(observerStateForTests()).toMatchObject({ permits: 4, peers: 1 });
    h.release();
    for (const r of await Promise.all(reads)) expect((await parsed(r)).access).toBe("observe");
    expect(fetches.get(HELD)!).toBeLessThanOrEqual(2);
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 30000);

  it("an observer read is fenced in Google mode, with BYOA off and for remote-open callers", async () => {
    const o = await observer(session(), A);
    expect((await read(o.token)).access).toBe("observe");
    // The observer's own authorize, past the route guard: the same connection, refused per request.
    const c = findObserver(req(undefined, { authorization: "Bearer " + o.token }, ORIGIN + "/api/agent/connect/mcp"))!;
    expect(c).not.toBeNull();
    const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: LIVE, arguments: {} } };
    const endpoints = () => ({ api: ORIGIN, sync: `ws://127.0.0.1:${sync.port}` });
    const direct = (target: string, headers: Record<string, string> = {}) =>
      observerRequest(req(rpc, { authorization: "Bearer " + o.token, ...headers }, target), rpc, c, endpoints);
    const statuses: Record<string, number> = {};
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    const remote = await mcpReq(o.token, "tools/call", { name: LIVE, arguments: {} }, undefined, { host: "studio.example.test", origin: "https://studio.example.test" }, "https://studio.example.test/api/agent/connect/mcp");
    statuses.remote = remote.status;
    await noPayload(remote);
    await expect(direct("https://studio.example.test/api/agent/connect/mcp", { host: "studio.example.test" })).rejects.toMatchObject({ status: 403 });
    vi.unstubAllEnvs();
    vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
    // A complete synthetic Google configuration, so the observer fence (not a config error) refuses the read.
    vi.stubEnv("STASH_AUTH_MODE", "google"); vi.stubEnv("STASH_SYNC_URL", `ws://127.0.0.1:${sync.port}`);
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", "wss://sync.example.test"); vi.stubEnv("STASH_PUBLIC_ORIGIN", "https://studio.example.test");
    vi.stubEnv("STASH_OWNER_EMAIL", "owner@example.test"); vi.stubEnv("STASH_GOOGLE_CLIENT_ID", "synthetic-id"); vi.stubEnv("STASH_GOOGLE_CLIENT_SECRET", "synthetic-secret");
    const google = await liveCall(o.token);
    statuses.google = google.status;
    await noPayload(google);
    await expect(direct(ORIGIN + "/api/agent/connect/mcp")).rejects.toMatchObject({ status: 403 });
    vi.unstubAllEnvs();
    vi.stubEnv("STASH_ENABLE_BYOA", "0"); vi.stubEnv("STASH_AUTH_MODE", "open");
    vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
    const off = await liveCall(o.token);
    statuses.off = off.status;
    await noPayload(off);
    await expect(direct(ORIGIN + "/api/agent/connect/mcp")).rejects.toMatchObject({ status: 403 });
    // The route refuses first: 403 for remote-open and Google mode, 404 with BYOA off. No 500 from a config error.
    expect(statuses).toEqual({ remote: 403, google: 403, off: 404 });
  }, 30000);

  it("a failed peer open leaves no peer and the next read opens a fresh one", async () => {
    const o = await observer(session(), B);
    fetches.set(B, 0);
    failOnce.add(B);
    const failed = await (await liveCall(o.token)).json() as Rpc;
    expect(failed.result?.isError).toBe(true);
    expect(text(failed)).not.toContain("cursor");
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
    expect((await read(o.token)).access).toBe("observe");
    expect(fetches.get(B)).toBe(2);
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 30000);

  it("an observer bearer cannot publish a selection", async () => {
    const cookie = session();
    const o = await observer(cookie, A);
    const body = { action: "publishLiveCanvas", canvasId: A, tabId: randomUUID(), seq: 1, revision: revisionOf(await replica(A)), selectedIds: [], overflow: 0 };
    expect((await POST(req(body, { authorization: "Bearer " + o.token }))).status).toBe(403);
    expect((await read(o.token)).tabs).toEqual([]);
  }, 30000);
});

describe("observer review batch (Astra 6.3 on 72e973b6..63ca3929)", () => {
  it("BLOCK 1: a live read held in its load after revoke or expiry carries no goal, tabs or task; the observer gets the new goal", async () => {
    for (const how of ["revoke", "expire"] as const) {
      resetBrokerForTests();
      const cookie = session();
      if (how === "expire") vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const l = await livePair(cookie, HELD, "Owner task text");
      // The observer is made later, so it outlives the live pairing's expiry.
      if (how === "expire") vi.setSystemTime(Date.now() + 60 * 60_000);
      const o = await observer(cookie, HELD);
      expect((await setGoal(cookie, HELD, "Goal before")).status).toBe(200);
      if (how === "expire") vi.setSystemTime(Date.now() + 23 * 60 * 60_000 - 2_000);
      const pub = new Publisher(cookie, HELD);
      await pub.ok([]);
      const h = hold(HELD);
      const pending = liveCall(l.token);
      await until(() => h.started, "live document load started");
      if (how === "revoke") expect((await revoke(cookie, l.id)).status).toBe(200);
      else vi.setSystemTime(Date.now() + 3_000);
      expect((await setGoal(cookie, HELD, "Goal after " + how)).status).toBe(200);
      h.release(); held.clear();
      const res = await pending;
      const body = await res.clone().text();
      for (const leak of ["Goal after", "Goal before", "Owner task text", pub.tabId]) expect(body, how).not.toContain(leak);
      await noPayload(res);
      const or = await read(o.token);
      expect(or.goal, how).toContain("Goal after " + how);
      vi.useRealTimers();
    }
  }, 60000);

  it("WARN 1: four reads held on a grant fetch that never completes free their permits at abort; a fifth is admitted", async () => {
    const o = await observer(session(), HELD);
    const h = hold(HELD);
    const aborts = Array.from({ length: 4 }, () => new AbortController());
    const reads = aborts.map((a) => liveCall(o.token, {}, a.signal).catch(() => new Response(null, { status: 499 })));
    await until(() => h.started && observerStateForTests().permits === 4, "four permits held");
    for (const a of aborts) a.abort();
    await until(() => observerStateForTests().permits === 0 && observerStateForTests().peers === 0, "permits and peer freed at abort", 2000);
    for (const r of await Promise.all(reads)) await noPayload(r);
    const fifth = liveCall(o.token);
    await until(() => observerStateForTests().permits === 1, "fifth read admitted", 2000);
    h.release(); held.clear();
    expect((await parsed(await fifth)).access).toBe("observe");
    await until(() => observerStateForTests().permits === 0 && observerStateForTests().peers === 0, "all freed");
    // The abandoned shared open settles with no holders and is closed: no observe connection stays on the canvas.
    const name = canvasDocName(PERSONAL_WORKSPACE_ID, HELD);
    await until(() => (sync.hocuspocus.documents.get(name)?.getConnectionsCount() ?? 0) === 0, "abandoned open closed after it settles");
  }, 30000);

  it("WARN 1: a grant fetch that never answers is bounded; the read fails and frees its permit", async () => {
    const o = await observer(session(), HELD);
    hold(HELD);
    const t0 = Date.now();
    const res = await liveCall(o.token);
    // The 5 s grant bound, measured on real timers (AbortSignal.timeout does not follow vitest's fake timers).
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(5_000);
    expect(elapsed).toBeLessThan(6_000);
    await noPayload(res);
    held.clear();
    await until(() => observerStateForTests().permits === 0 && observerStateForTests().peers === 0, "freed after the bound");
  }, 30000);

  it("WARN 3: a holder whose ready() fails evicts the shared peer; a third read opens a fresh one; the survivor releases the old one", async () => {
    const opens: { closed: number }[] = [];
    let readies = 0;
    const open = async () => {
      const rec = { closed: 0 }, n = opens.push(rec);
      return { doc: new Doc(), ready: async () => { if (n === 1 && ++readies === 2) throw new Error("connection lost"); }, close: () => { rec.closed++; } };
    };
    const signal = new AbortController().signal;
    const first = await sharedPeerForTests("observer-unit", open, signal);
    await expect(sharedPeerForTests("observer-unit", open, signal)).rejects.toThrow("connection lost");
    const third = await sharedPeerForTests("observer-unit", open, signal);
    expect(opens).toHaveLength(2);
    expect(third.doc).not.toBe(first.doc);
    first.release(); await pause(0);
    expect(opens.map((r) => r.closed)).toEqual([1, 0]);
    third.release(); await pause(0);
    expect(opens.map((r) => r.closed)).toEqual([1, 1]);
    expect(observerStateForTests().peers).toBe(0);
  });

  it("b: with 64 pairings in total an observer create is 429; an explicit live: false on an observer is 400", async () => {
    const first = session();
    expect((await create(first, { kind: "observer", scope: { type: "canvas", canvasId: A }, live: false })).status).toBe(400);
    for (let owner = 0; owner < 8; owner++) {
      const cookie = owner ? session() : first;
      for (let i = 0; i < 8; i++) expect((await create(cookie, { kind: "mcp", scope: { type: "canvas", canvasId: A } })).status).toBe(200);
    }
    const res = await create(session(), { kind: "observer", scope: { type: "canvas", canvasId: A } });
    expect(res.status).toBe(429);
  }, 60000);

  it("c: two owners read one canvas through one shared open; one pairing ends during the open: only the survivor gets a payload, with only its own state", async () => {
    const one = session(), two = session();
    const o1 = await observer(one, HELD), o2 = await observer(two, HELD);
    const p1 = new Publisher(one, HELD), p2 = new Publisher(two, HELD);
    await p1.ok([]); await p2.ok([]);
    expect((await setGoal(one, HELD, "Goal one")).status).toBe(200);
    expect((await setGoal(two, HELD, "Goal two")).status).toBe(200);
    fetches.set(HELD, 0);
    const h = hold(HELD);
    const r1 = liveCall(o1.token), r2 = liveCall(o2.token);
    await until(() => h.started && observerStateForTests().permits === 2, "both reads in the shared open");
    expect(fetches.get(HELD)).toBe(1);
    expect((await revoke(one, o1.id)).status).toBe(200);
    h.release(); held.clear();
    const gone = await r1;
    const goneText = await gone.clone().text();
    for (const leak of ["Goal one", "Goal two", p1.tabId, p2.tabId]) expect(goneText).not.toContain(leak);
    await noPayload(gone);
    const kept = await parsed(await r2);
    expect(kept.tabs.map((t) => t.tabId)).toEqual([p2.tabId]);
    expect(kept.goal).toContain("Goal two");
    expect(JSON.stringify(kept)).not.toContain("Goal one");
    expect(JSON.stringify(kept)).not.toContain(p1.tabId);
  }, 30000);

  it("d: admissions spread across a minute; only the oldest expire, and exactly that capacity returns", async () => {
    const o = await observer(session(), A);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const list = () => mcpReq(o.token, "tools/list", {});
    for (const offset of [0, 20_000, 20_000]) {
      vi.setSystemTime(Date.now() + offset);
      for (let i = 0; i < 400; i++) expect((await list()).status).toBe(200);
    }
    expect((await list()).status).toBe(429);
    // 60 s after the first batch: only its 400 have left the window.
    vi.setSystemTime(Date.now() + 20_001);
    for (let i = 0; i < 400; i++) expect((await list()).status, String(i)).toBe(200);
    const refused = await list();
    expect(refused.status).toBe(429);
    // The oldest left in the window is the second batch, 40 s ago: retry in about 20 s.
    expect(Number(refused.headers.get("retry-after"))).toBe(20);
  }, 120000);

  it("e: with no tabs, a goal edit moves the cursor and ends a pending wait well before its deadline", async () => {
    const cookie = session();
    const o = await observer(cookie, B);
    const before = await read(o.token);
    expect(before.tabs).toEqual([]);
    const t0 = Date.now();
    const waiting = liveCall(o.token, { waitMs: 10_000, since: before.cursor });
    await until(() => observerStateForTests().pending === 1, "wait pending");
    await pause(100);
    expect((await setGoal(cookie, B, "Wake goal")).status).toBe(200);
    const after = await parsed(await waiting);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(5_000);
    expect(after.cursor).not.toBe(before.cursor);
    expect(after.goal).toContain("Wake goal");
  }, 30000);
});
