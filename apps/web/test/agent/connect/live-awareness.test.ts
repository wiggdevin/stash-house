// @vitest-environment node
// Live canvas awareness pattern (Stream D, 2026-12-13): drives the real observer MCP route, sync server, and observe
// peer with a scripted client that keeps the cursor and long-polls with since+waitMs instead of busy polling.
// Synthetic ids and text only.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeSnapshot, encodeStateAsUpdate, snapshot } from "yjs";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { observerStateForTests } from "../../../src/agent-server/connect/observer";
import { startTestSync, fixtureGrant, withFixtureDoc } from "../../../../sync/test/fixture";
import { LOCAL, placeItem, setReference } from "@stash/doc";
import { UNTRUSTED_PREFIX } from "@stash/agent/tools";

const frame = vi.hoisted(() => ({ renderReviewFrame: vi.fn(), assertReviewCurrent: vi.fn() }));
vi.mock("@/agent-server/connect/review-frame", () => frame);

const LIVE = "get_live_canvas";
const PIXELS = "view_live_selection";
const ORIGIN = "http://127.0.0.1:5911";
const CONNECT_URL = ORIGIN + "/api/agent/connect";
const MCP_URL = ORIGIN + "/api/agent/connect/mcp";
const CANVAS = "awareness-canvas";
const INIT_PARAMS = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "scripted-awareness", version: "1" } };

type Rpc = {
  result?: {
    instructions?: string;
    tools?: { name: string; description?: string }[];
    isError?: boolean;
    content?: { type?: string; text?: string }[];
  };
  error?: { code: number; message: string };
};

type Tab = {
  tabId: string;
  cursor: string;
  revision: string;
  state: string;
  unchanged?: boolean;
  selectedIds?: string[];
  active?: boolean;
  [k: string]: unknown;
};

type Live = {
  canvasId: string;
  actor: string;
  access?: string;
  cursor: string;
  activeTabId: string | null;
  goal: string | null;
  goalState: string;
  tabs: Tab[];
  state?: string;
  reason?: string;
};

function req(body?: unknown, headers: Record<string, string> = {}, target = CONNECT_URL, signal?: AbortSignal) {
  return new Request(target, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    signal,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  });
}

const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;

async function createPairing(cookie: string, body: Record<string, unknown>): Promise<{ token: string; id: string }> {
  const res = await POST(req({ action: "create", name: "Awareness agent", ...body }, { cookie }));
  expect(res.status, await res.clone().text()).toBe(200);
  const d = await res.json();
  return { token: d.token, id: d.connection.id };
}

const setGoal = (cookie: string, canvasId: string, goal: string) =>
  POST(req({ action: "setLiveGoal", canvasId, goal }, { cookie }));

function mcpReq(token: string, method: string, params: unknown, signal?: AbortSignal) {
  return mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token }, MCP_URL, signal));
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what);
    await pause(10);
  }
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
let seed: { first: string; second: string; third: string };

async function replica(canvasId: string): Promise<Doc> {
  const u = await withFixtureDoc(sync.hocuspocus, canvasId, (doc) => encodeStateAsUpdate(doc));
  const d = new Doc();
  applyUpdate(d, u);
  return d;
}
const revisionOf = (d: Doc) => createHash("sha256").update(encodeSnapshot(snapshot(d))).digest("hex");

class Publisher {
  readonly tabId = randomUUID();
  seq = 0;
  constructor(readonly cookie: string, readonly canvasId: string) {}
  async ok(selectedIds: string[], extra: Record<string, unknown> = {}) {
    const revision = (extra.revision as string | undefined) ?? revisionOf(await replica(this.canvasId));
    const res = await POST(req(
      { action: "publishLiveCanvas", canvasId: this.canvasId, tabId: this.tabId, seq: ++this.seq, revision, selectedIds, overflow: 0, ...extra },
      { cookie: this.cookie },
    ));
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json() as Promise<{ accepted: true; cursor: string }>;
  }
}

/** Scripted MCP client that follows the cursor + since + waitMs loop against the real route. */
class ScriptedObserverClient {
  cursor: string | undefined;
  constructor(readonly token: string) {}

  async initialize(): Promise<string> {
    const res = await mcpReq(this.token, "initialize", INIT_PARAMS);
    expect(res.status).toBe(200);
    return ((await res.json()) as Rpc).result!.instructions!;
  }

  async toolDescription(name = LIVE): Promise<string> {
    const res = await mcpReq(this.token, "tools/list", {});
    expect(res.status).toBe(200);
    return ((await res.json()) as Rpc).result!.tools!.find((t) => t.name === name)!.description!;
  }

  private async parseLive(res: Response): Promise<Live> {
    expect(res.status, res.status === 200 ? "" : await res.clone().text()).toBe(200);
    const rpc = (await res.json()) as Rpc;
    const text = rpc.result?.content?.[0]?.text ?? rpc.error?.message ?? "";
    expect(rpc.result?.isError, text).not.toBe(true);
    expect(text.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
    const live = JSON.parse(text.slice(UNTRUSTED_PREFIX.length + 1)) as Live;
    this.cursor = live.cursor;
    return live;
  }

  async read(args: Record<string, unknown> = {}): Promise<Live> {
    return this.parseLive(await mcpReq(this.token, "tools/call", { name: LIVE, arguments: args }));
  }

  async waitForNext(waitMs: number): Promise<{ live: Live; elapsedMs: number }> {
    const t0 = Date.now();
    const live = await this.read({ since: this.cursor, waitMs });
    return { live, elapsedMs: Date.now() - t0 };
  }

  async viewSelection(args: { tabId: string; revision: string; cursor: string }): Promise<Rpc> {
    const res = await mcpReq(this.token, "tools/call", { name: PIXELS, arguments: args });
    expect(res.status).toBe(200);
    return (await res.json()) as Rpc;
  }
}

beforeAll(async () => {
  sync = await startTestSync({
    dbPath: process.env.STASH_CANVAS_DB!,
    resolveItem: (id) => (/^u_[a-z]{32}$/.test(id) ? { id, kind: "image" } : null),
  });
  fixtureGrant(CANVAS);
  vi.stubGlobal("fetch", vi.fn(async (u: string) => {
    const id = decodeURIComponent(String(u).match(/canvases\/([^/]+)\/sync-grant/)![1]!);
    const grant = fixtureGrant(id);
    return Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt });
  }));
  seed = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
    const first = placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 0 }, LOCAL);
    setReference(doc, first, { referenceRole: "layout", referenceNote: "Primary layout reference." }, LOCAL);
    const second = placeItem(doc, { itemId: "u_" + "b".repeat(32), itemKind: "image", x: 400, y: 0 }, LOCAL);
    const third = placeItem(doc, { itemId: "u_" + "c".repeat(32), itemKind: "image", x: 800, y: 0 }, LOCAL);
    return { first, second, third };
  });
}, 30000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await sync?.stop();
});

beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_WEB_PORT", "5911");
  vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("live canvas awareness over the real observer MCP route", () => {
  it("delivers cursor, long-poll wait, unchanged timeout, and re-read guidance over initialize and tools/list", async () => {
    const cookie = session();
    const plain = new ScriptedObserverClient((await createPairing(cookie, { kind: "observer", scope: { type: "canvas", canvasId: CANVAS } })).token);
    const pixels = new ScriptedObserverClient((await createPairing(cookie, { kind: "observer", scope: { type: "canvas", canvasId: CANVAS }, pixels: true })).token);
    const motion = new ScriptedObserverClient((await createPairing(cookie, { kind: "observer", scope: { type: "canvas", canvasId: CANVAS }, pixels: true, motion: true })).token);
    const live = new ScriptedObserverClient((await createPairing(cookie, { kind: "mcp", scope: { type: "canvas", canvasId: CANVAS }, live: true })).token);

    for (const [label, text] of [
      ["plain initialize", await plain.initialize()],
      ["plain tool", await plain.toolDescription()],
      ["pixels initialize", await pixels.initialize()],
      ["motion initialize", await motion.initialize()],
      ["live mcp tool", await live.toolDescription()],
    ] as const) {
      expect(text, `${label}: cursor`).toMatch(/keep\b[^.]*\bcursor\b/i);
      expect(text, `${label}: since`).toContain("since");
      expect(text, `${label}: waitMs`).toContain("waitMs");
      expect(text, `${label}: unchanged`).toContain("unchanged");
      expect(text, `${label}: timeout`).toMatch(/time[ds][- ]?out|timeout/i);
    }

    expect(await pixels.initialize()).toMatch(/re-?read get_live_canvas after any change/i);
    expect(await motion.initialize()).toMatch(/re-?read get_live_canvas after any change/i);
  }, 30000);

  it("proves the loop: read -> wait(since,waitMs) -> selection change wakes early -> wait again with no change times out marked unchanged", async () => {
    const cookie = session();
    const o = await createPairing(cookie, { kind: "observer", scope: { type: "canvas", canvasId: CANVAS } });
    const client = new ScriptedObserverClient(o.token);
    const tab = new Publisher(cookie, CANVAS);

    // 1. Initial read establishes the cursor and current selection.
    await tab.ok([seed.first], { focused: true, visible: true });
    const firstRead = await client.read();
    expect(firstRead.access).toBe("observe");
    expect(firstRead.activeTabId).toBe(tab.tabId);
    expect(firstRead.tabs).toHaveLength(1);
    expect(firstRead.tabs[0]).toMatchObject({ tabId: tab.tabId, state: "live", selectedIds: [seed.first], active: true });
    expect(firstRead.tabs[0]!.unchanged).toBeUndefined();
    const c1 = firstRead.cursor;
    const tabCursor1 = firstRead.tabs[0]!.cursor;

    // 2. Wait with since=c1 and waitMs=15000; owner changes selection shortly after -> returns early with changed tab + new cursor.
    const waitChanged = client.waitForNext(15_000);
    await until(() => observerStateForTests().pending === 1, "first long-poll wait pending");
    await pause(80);
    await tab.ok([seed.second], { focused: true, visible: true });
    const changed = await waitChanged;

    expect(changed.elapsedMs).toBeLessThan(8_000);
    expect(changed.live.cursor).not.toBe(c1);
    expect(changed.live.tabs).toHaveLength(1);
    expect(changed.live.tabs[0]).toMatchObject({ tabId: tab.tabId, state: "live", selectedIds: [seed.second], active: true });
    expect(changed.live.tabs[0]!.unchanged).toBeUndefined();
    expect(changed.live.tabs[0]!.cursor).not.toBe(tabCursor1);
    const c2 = changed.live.cursor;

    // 3. Wait again with since=c2 and waitMs=1500; owner sends only a heartbeat (no selection/view change) -> returns after ~waitMs marked unchanged.
    const waitIdle = client.waitForNext(1_500);
    await until(() => observerStateForTests().pending === 1, "second long-poll wait pending");
    await pause(80);
    await tab.ok([seed.second], { focused: true, visible: true }); // heartbeat only
    const idle = await waitIdle;

    expect(idle.elapsedMs).toBeGreaterThanOrEqual(1_400);
    expect(idle.elapsedMs).toBeLessThan(8_000);
    expect(idle.live.cursor).toBe(c2);
    expect(idle.live.tabs).toHaveLength(1);
    expect(idle.live.tabs[0]).toMatchObject({ tabId: tab.tabId, state: "live", selectedIds: [seed.second], unchanged: true });
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 30000);

  it("collapses intermediate selection changes between calls into the latest state and returns immediately on next wait", async () => {
    const cookie = session();
    const o = await createPairing(cookie, { kind: "observer", scope: { type: "canvas", canvasId: CANVAS } });
    const client = new ScriptedObserverClient(o.token);
    const tab = new Publisher(cookie, CANVAS);

    await tab.ok([seed.first], { focused: true, visible: true });
    const initial = await client.read();

    // Owner makes two selection changes while the client is not waiting.
    await tab.ok([seed.second], { focused: true, visible: true });
    await tab.ok([seed.third], { focused: true, visible: true });

    // Next wait with the old cursor returns immediately with only the latest state (second was collapsed).
    const next = await client.waitForNext(15_000);
    expect(next.elapsedMs).toBeLessThan(8_000);
    expect(next.live.cursor).not.toBe(initial.cursor);
    expect(next.live.tabs[0]!.selectedIds).toEqual([seed.third]);
    expect(next.live.tabs[0]!.unchanged).toBeUndefined();
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 30000);

  it("wakes a wait early on a goal edit with a new top-level cursor while unchanged tabs keep unchanged: true", async () => {
    const cookie = session();
    const o = await createPairing(cookie, { kind: "observer", scope: { type: "canvas", canvasId: CANVAS } });
    const client = new ScriptedObserverClient(o.token);
    const tab = new Publisher(cookie, CANVAS);

    await tab.ok([seed.first], { focused: true, visible: true });
    const initial = await client.read();

    const waiting = client.waitForNext(15_000);
    await until(() => observerStateForTests().pending === 1, "goal wait pending");
    await pause(60);
    expect((await setGoal(cookie, CANVAS, "Check spacing on hero")).status).toBe(200);
    const woke = await waiting;

    expect(woke.elapsedMs).toBeLessThan(8_000);
    expect(woke.live.cursor).not.toBe(initial.cursor);
    expect(woke.live.goal).toContain("Check spacing on hero");
    // The tab itself did not change selection or view, so it carries unchanged: true even though top-level cursor moved.
    expect(woke.live.tabs[0]!.unchanged).toBe(true);
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 30000);

  it("refuses view_live_selection with stale_selection when called with a pre-change cursor, confirming the re-read rule", async () => {
    const cookie = session();
    const o = await createPairing(cookie, { kind: "observer", scope: { type: "canvas", canvasId: CANVAS }, pixels: true });
    const client = new ScriptedObserverClient(o.token);
    const tab = new Publisher(cookie, CANVAS);

    await tab.ok([seed.first], { focused: true, visible: true });
    const before = await client.read();
    const staleArgs = { tabId: tab.tabId, revision: before.tabs[0]!.revision, cursor: before.tabs[0]!.cursor };

    // Owner changes selection; caller forgets to re-read get_live_canvas before calling view_live_selection.
    await tab.ok([seed.second], { focused: true, visible: true });
    const refused = await client.viewSelection(staleArgs);
    expect(refused.result?.isError).toBe(true);
    const payload = JSON.parse(refused.result!.content![0]!.text!) as { refusal: string; message: string };
    expect(payload.refusal).toBe("stale_selection");
    expect(payload.message).toContain("get_live_canvas");
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 30000);
});
