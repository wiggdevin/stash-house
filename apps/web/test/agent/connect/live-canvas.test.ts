// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Doc } from "yjs";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp } from "../../../src/app/api/agent/connect/mcp/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { authenticate, CONNECT_TOOLS, ConnectError, existingOwner, manage, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { assertObserverRequest, liveReaderFor, publishOwner } from "../../../src/agent-server/connect/live-owner";
import { dropLiveOwnerCanvas, LIVE_LIMITS, LiveSequenceError, publishLive, readLive, resetLiveForTests, touchLive, waitLive } from "../../../src/agent-server/connect/live-state";
import { findObserver, observerRequest, observerStateForTests, sharedPeerForTests } from "../../../src/agent-server/connect/observer";
import { LIVE_STALE_MS, LIVE_UNAVAILABLE_MS } from "../../../src/contracts/live-canvas";
import { startTestSync, fixtureGrant, withFixtureDoc } from "../../../../sync/test/fixture";
import { loadDocState, updateCount } from "../../../../sync/src/store";
import { addCard, addLayer, addText, canvasDocName, createFrame, LOCAL, placeItem, remove, setReference } from "@stash/doc";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";
import { deferred, LivePublisher, makeConnectApi, pause, replicaOf, revisionOf, storedDoc, textOfRpc, until, UNTRUSTED_PREFIX, type Rpc } from "./_harness";

const frame = vi.hoisted(() => ({ renderReviewFrame: vi.fn(), assertReviewCurrent: vi.fn() }));
vi.mock("@/agent-server/connect/review-frame", () => frame);
const remote = vi.hoisted(() => ({ ordinary: 0 }));
vi.mock("@stash/agent/remote", async (orig) => {
  const real = await orig<typeof import("@stash/agent/remote")>();
  return { ...real, remoteMcp: (...a: Parameters<typeof real.remoteMcp>) => { remote.ordinary++; return real.remoteMcp(...a); } };
});

const LIVE = "get_live_canvas", PIXELS = "view_live_selection", ORIGIN = "http://127.0.0.1:5911";
const A = "live-canvas-a", B = "live-canvas-b", BLANK = "observer-blank", HELD = "observer-held", BUDGET = "observer-budget";
const api = makeConnectApi({ GET, POST, mcp, origin: ORIGIN });
const vp = (x: number, y: number, width: number, height: number, zoom = 1) => ({ viewport: { x, y, width, height, zoom } });
const inView = (tab: any) => ((tab.inView as { id: string }[] | undefined) ?? []).map((n) => n.id);
const setGoal = (cookie: string, canvasId: string, goal: string, headers: Record<string, string> = {}, target = api.url) =>
  POST(api.req({ action: "setLiveGoal", canvasId, goal }, { cookie, ...headers }, target));
const liveCall = (token: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => api.callTool(token, LIVE, args, signal);
async function pair(cookie: string, scope: unknown, live: boolean | null = true, kind: "mcp" | "companion" = "mcp", task?: string) {
  const res = await api.owner(cookie, { action: "create", name: "Live agent", kind, scope, ...(live === null ? {} : { live }), ...(task ? { task } : {}) });
  expect(res.status, await res.clone().text()).toBe(200);
  const d = await res.json();
  return { token: d.token as string, id: d.connection.id as string };
}
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await api.callTool(token, name, args); expect(res.status).toBe(200); return (await res.json()) as Rpc;
}
async function parsed(res: Response) {
  expect(res.status, res.status === 200 ? "" : await res.clone().text()).toBe(200);
  const d = (await res.json()) as Rpc, t = textOfRpc(d);
  expect(d.result?.isError, t).not.toBe(true); expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
  return { ...JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1)), raw: t };
}
async function noPayload(res: Response) {
  if (res.status !== 200) return;
  const d = (await res.json()) as Rpc, t = textOfRpc(d);
  expect(d.result?.isError ?? !!d.error, t).toBe(true); expect(t).not.toContain("cursor"); expect(t).not.toContain("paired_browser");
}
async function refusal(token: string, name: string, args: Record<string, unknown>) {
  const d = await call(token, name, args); expect(d.result?.isError ?? !!d.error, textOfRpc(d)).toBe(true); return textOfRpc(d);
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
let seed: { item: string; frameId: string; textId: string; layerId: string; card: string; other: string; third: string };
const pub = (cookie: string, canvasId: string) => new LivePublisher(api.owner, async (id) => revisionOf(await replicaOf(sync.hocuspocus, withFixtureDoc, id)), cookie, canvasId);
const stored = (canvasId: string) => storedDoc(sync.db, canvasDocName(PERSONAL_WORKSPACE_ID, canvasId), loadDocState, updateCount);

const held = new Map<string, { started: boolean; release: () => void; gate: Promise<void> }>();
const fetches = new Map<string, number>(), failOnce = new Set<string>();
function hold(canvasId: string) { const d = deferred(); const h = { started: false, release: d.resolve, gate: d.promise }; held.set(canvasId, h); return h; }

beforeAll(async () => {
  sync = await startTestSync({ dbPath: process.env.STASH_CANVAS_DB!, resolveItem: (id) => (/^u_[a-z]{32}$/.test(id) ? { id, kind: "image", cover: { media: { root: "store", path: "gen/secret.png" }, width: 100, height: 100 } } : null) });
  for (const id of [A, B, BLANK, HELD, BUDGET]) fixtureGrant(id);
  vi.stubGlobal("fetch", vi.fn(async (u: string, init?: RequestInit) => {
    const id = decodeURIComponent(String(u).match(/canvases\/([^/]+)\/sync-grant/)![1]!);
    fetches.set(id, (fetches.get(id) ?? 0) + 1);
    const h = held.get(id);
    if (h) {
      h.started = true;
      await new Promise<void>((res, rej) => { const s = init?.signal; if (s?.aborted) return rej(s.reason); s?.addEventListener("abort", () => rej(s.reason), { once: true }); void h.gate.then(res); });
    }
    if (failOnce.delete(id)) return Response.json({ error: "synthetic failure" }, { status: 503 });
    const g = fixtureGrant(id); return Response.json({ token: g.token, documentName: g.name, expiresAt: g.expiresAt });
  }));
  seed = await withFixtureDoc(sync.hocuspocus, A, (doc) => {
    const item = placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 0, name: "Secret item title" }, LOCAL);
    setReference(doc, item, { referenceRole: "layout", referenceNote: "Use the grid. " + "n".repeat(400) }, LOCAL);
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0, name: "Secret frame name" }, LOCAL);
    const textId = addText(doc, { frameId, width: 200, height: 40, text: "Secret headline text" }, LOCAL);
    const layerId = addLayer(doc, { frameId, width: 400, height: 300, itemId: "u_" + "b".repeat(32), itemKind: "image", part: null, media: { root: "store", path: "gen/secret.png" }, mediaKind: "image" }, LOCAL);
    setReference(doc, layerId, { referenceRole: "colour", referenceNote: "Warm palette" }, LOCAL);
    const card = addCard(doc, { cardKind: "note", title: "Private card title", body: "Private card body", x: 0, y: 3000 }, LOCAL);
    const other = placeItem(doc, { itemId: "u_" + "c".repeat(32), itemKind: "image", x: 0, y: -3000 }, LOCAL);
    const third = placeItem(doc, { itemId: "u_" + "f".repeat(32), itemKind: "image", x: 400, y: 0 }, LOCAL);
    return { item, frameId, textId, layerId, card, other, third };
  });
  await withFixtureDoc(sync.hocuspocus, B, () => undefined);
  await withFixtureDoc(sync.hocuspocus, HELD, () => undefined);
}, 30000);
afterAll(async () => { vi.unstubAllGlobals(); await sync?.stop(); });
beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
  resetBrokerForTests(); held.clear(); remote.ordinary = 0;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("live-state registry & publishOwner isolation", () => {
  const key = (owner = "o1", canvasId = "c1", workspaceId = "w1") => ({ workspaceId, owner, canvasId });
  const p = (tabId: string, seq: number, selectedIds: string[] = [], revision = "a".repeat(64)) => ({ tabId, seq, revision, selectedIds, overflow: 0 });
  const T0 = 1_000_000;

  it("enforces seq/freshness/cursors/bounds/active-tab election, wakes waiters, and avoids creating personal owner on refused publish", async () => {
    resetLiveForTests();
    const t = randomUUID(), t2 = randomUUID();
    publishLive(key(), p(t, 5, ["n1", "n1", "n2"]), T0);
    for (const other of [key("o2"), key("o1", "c2"), key("o1", "c1", "w2")]) expect(readLive(other, {}, T0).tabs).toEqual([]);
    expect(() => publishLive(key(), p(t, 5, ["n2"]), T0 + 10_000)).toThrow(LiveSequenceError);
    expect(() => publishLive(key(), p(t, 4, ["n2"]), T0 + 10_000)).toThrow(LiveSequenceError);
    expect(readLive(key(), {}, T0 + LIVE_STALE_MS - 1).tabs[0]).toMatchObject({ fresh: true, selectedIds: ["n1", "n2"] });
    expect(readLive(key(), {}, T0 + LIVE_STALE_MS + 1).tabs[0]).toMatchObject({ fresh: false, ageMs: LIVE_STALE_MS + 1 });
    expect(readLive(key(), {}, T0 + LIVE_UNAVAILABLE_MS + 1).tabs).toEqual([]);

    const c1 = publishLive(key(), p(t2, 1, ["n1"]), T0).cursor;
    expect(publishLive(key(), p(t2, 2, ["n1"]), T0 + 1000).cursor).toBe(c1);
    const c2 = publishLive(key(), p(t2, 3, ["n1"], "b".repeat(64)), T0 + 2000).cursor;
    expect(c2).not.toBe(c1); expect(readLive(key(), { since: c2 }, T0 + 2000).tabs[0]!.changed).toBe(false);
    resetLiveForTests(); publishLive(key(), p(t2, 1, ["n1"]), T0);
    expect(readLive(key(), { since: c2 }, T0).tabs[0]!.changed).toBe(true);

    Array.from({ length: LIVE_LIMITS.tabsPerKey + 2 }, () => randomUUID()).forEach((id, i) => publishLive(key(), p(id, 1), T0 + i));
    expect(readLive(key(), {}, T0 + 100).tabs).toHaveLength(LIVE_LIMITS.tabsPerKey);
    const oldCur = publishLive(key("o0"), p(randomUUID(), 1, ["n1"]), T0).cursor;
    for (let i = 1; i <= LIVE_LIMITS.keys + 2; i++) publishLive(key("o" + i), p(randomUUID(), 1), T0 + i);
    expect(readLive(key("o0"), { since: oldCur }, T0 + LIVE_LIMITS.keys + 5)).toMatchObject({ tabs: [], cursor: expect.not.stringMatching(new RegExp(`^${oldCur}$`)) });

    const dropCur = publishLive(key("od"), p("t1", 1, ["n1"]), T0).cursor;
    publishLive(key("od", "c2"), p("t1", 1), T0); dropLiveOwnerCanvas("od", "c1");
    expect(readLive(key("od"), {}, T0).tabs).toEqual([]); expect(readLive(key("od", "c2"), {}, T0).tabs).toHaveLength(1);
    publishLive(key("od"), p("t2", 1, ["n2"]), T0); expect(readLive(key("od"), { since: dropCur }, T0).cursor).not.toBe(dropCur);

    // Active tab election + overflow/age-out/touchLive wakes.
    resetLiveForTests();
    const a = randomUUID(), b = randomUUID(), on = { focused: true, visible: true }, view = { x: 0, y: 0, width: 100, height: 100, zoom: 1 };
    const cv = publishLive(key(), { ...p(a, 1), viewport: view, ...on }, T0).cursor;
    expect(publishLive(key(), { ...p(a, 2), viewport: view, ...on }, T0 + 1).cursor).toBe(cv);
    expect(publishLive(key(), { ...p(a, 3), viewport: { ...view, x: 5 }, ...on }, T0 + 2).cursor).not.toBe(cv);
    publishLive(key(), { ...p(b, 1), ...on }, T0 + 2); expect(readLive(key(), {}, T0 + 2).activeTabId).toBe(b);
    publishLive(key(), { ...p(a, 4), ...on }, T0 + 5000); expect(readLive(key(), {}, T0 + 5001).activeTabId).toBe(b);
    publishLive(key(), { ...p(b, 2), focused: true, visible: false }, T0 + 5010); expect(readLive(key(), {}, T0 + 5010).activeTabId).toBe(a);
    expect(readLive(key(), {}, T0 + 5010 + LIVE_STALE_MS + 1).activeTabId).toBeNull();

    vi.useFakeTimers({ now: T0 });
    const tw = randomUUID(), f1 = publishLive(key("ow"), { ...p(tw, 1, ["n1"]), overflow: 0 }).cursor;
    let woke = false; void waitLive(key("ow"), f1, 60_000, "tag", new AbortController().signal).then(() => { woke = true; });
    publishLive(key("ow"), { ...p(tw, 2, ["n1"]), overflow: 1 }); await Promise.resolve(); expect(woke).toBe(true);
    vi.setSystemTime(T0 + 55_000); let aged = false;
    void waitLive(key("ow"), readLive(key("ow"), {}).cursor, 15_000, "tag", new AbortController().signal).then(() => { aged = true; });
    await vi.advanceTimersByTimeAsync(5_000); expect(aged).toBe(false);
    await vi.advanceTimersByTimeAsync(1_001); expect(aged).toBe(true);
    vi.useRealTimers();
    const bt = readLive(key("ot"), {}).cursor, wp = waitLive(key("ot"), bt, 5_000, "tag", new AbortController().signal);
    touchLive(key("ot")); await wp; expect(readLive(key("ot"), {}).cursor).not.toBe(bt);

    // Refused publishOwner creates no personal owner row.
    const dir = mkdtempSync(join(dirname(process.env.STASH_DB!), "live-owner-"));
    vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
    const { getIdentityStore } = await import("@stash/data");
    const users = () => (getIdentityStore().db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).n;
    const body = { action: "publishLiveCanvas" as const, canvasId: "live-owner-canvas", tabId: randomUUID(), seq: 1, revision: "a".repeat(64), selectedIds: [], overflow: 0 };
    expect(users()).toBe(0);
    expect(() => publishOwner(api.req(body), body)).toThrow(expect.objectContaining({ status: 403 }));
    const ck = "stash_v2_agent_owner=" + "B".repeat(43);
    expect(() => publishOwner(api.req(body, { cookie: ck }), body)).toThrow(expect.objectContaining({ status: 403 }));
    manage(existingOwner(api.req(body, { cookie: ck }))!, { action: "create", name: "Live", kind: "mcp", scope: { type: "canvas", canvasId: body.canvasId }, live: true } as never);
    expect(() => publishOwner(api.req(body, { cookie: ck }), body)).toThrow(expect.objectContaining({ status: 403 }));
    expect(users()).toBe(0);
  });
});

describe("live MCP pairings: payload, validation, authority, viewport, task & waits", () => {
  it("gates get_live_canvas, isolates scopes, clips notes without secrets, enforces seq/edit-authority/fences/credentials", async () => {
    expect(CONNECT_TOOLS as readonly string[]).not.toContain(LIVE);
    const one = api.session(), two = api.session();
    const t1 = (await pair(one, { type: "canvas", canvasId: A })).token, t2 = (await pair(two, { type: "canvas", canvasId: A })).token;
    expect(await api.toolsOf(t1)).toContain(LIVE);
    expect(await api.toolsOf((await pair(one, { type: "canvas", canvasId: A }, null)).token)).not.toContain(LIVE);
    expect(await api.toolsOf((await pair(one, { type: "canvas", canvasId: A }, false)).token)).not.toContain(LIVE);
    for (const bad of [{ kind: "mcp", scope: { type: "library" } }, { kind: "companion", scope: { type: "canvas", canvasId: A } }])
      expect((await api.owner(one, { action: "create", name: "x", ...bad, live: true })).status).toBe(400);
    await pair(one, { type: "canvas", canvasId: B });
    const p1 = pub(one, A), p2 = pub(two, A), pB = pub(one, B);
    await p1.ok([seed.item, seed.textId, seed.layerId, seed.card, seed.frameId], { focused: true, visible: true });
    await p2.ok([seed.other]); await pB.ok(["b-node"]);
    const r = await parsed(await liveCall(t1));
    expect(r).toMatchObject({ canvasId: A, actor: "paired_browser" });
    expect(Object.keys(r).filter((k) => k !== "raw").sort()).toEqual(["activeTabId", "actor", "canvasId", "cursor", "goal", "goalState", "notVisible", "tabs", "task", "taskState"]);
    expect(r.tabs[0].frameChildren).toEqual([{ id: seed.textId, frameId: seed.frameId }, { id: seed.layerId, frameId: seed.frameId }]);
    const refs = Object.fromEntries(r.tabs[0].references.map((x: any) => [x.id, x]));
    expect(refs[seed.item]).toMatchObject({ referenceRole: "layout", noteTruncated: true });
    expect(String(refs[seed.item].referenceNote)).toMatch(/^Use the grid\. n{286}…$/);
    expect(refs[seed.layerId]).toMatchObject({ referenceRole: "colour", referenceNote: "Warm palette" });
    for (const secret of ["Secret item title", "Secret frame name", "Secret headline text", "Private card", "gen/secret.png", one.split("=")[1]!, t1, pB.tabId, p2.tabId]) expect(r.raw).not.toContain(secret);
    expect(await refusal(t1, LIVE, { canvasId: B })).toMatch(/unrecognized|invalid/i);
    expect(await parsed(await liveCall(t1, { tabId: pB.tabId }))).toMatchObject({ tabs: [], state: "unavailable", reason: "tab_not_found" });

    // Empty, missing, revision mismatch on edit & delete-only edit, seq replay, stale/unavailable, edit authority.
    await p1.ok([]); expect((await parsed(await liveCall(t1))).tabs[0]).toMatchObject({ state: "empty", selectedIds: [] });
    await p1.ok(["not-on-canvas", seed.textId]); expect((await parsed(await liveCall(t1))).tabs[0]).toMatchObject({ state: "live", selectedIds: [seed.textId], missing: 1 });
    const c1 = (await p1.ok([seed.layerId])).cursor; expect((await p1.ok([seed.layerId])).cursor).toBe(c1);
    expect((await parsed(await liveCall(t1, { since: c1 }))).tabs[0]).toMatchObject({ unchanged: true });
    await withFixtureDoc(sync.hocuspocus, A, (doc) => setReference(doc, seed.layerId, { referenceNote: "Cooler palette" }, LOCAL));
    const stTab = (await parsed(await liveCall(t1))).tabs[0]; expect(stTab).toMatchObject({ state: "stale", reason: "revision_mismatch" }); expect(stTab.references).toBeUndefined();
    const temp = await withFixtureDoc(sync.hocuspocus, A, (doc) => placeItem(doc, { itemId: "u_" + "d".repeat(32), itemKind: "image", x: 9000, y: 9000 }, LOCAL));
    await p1.ok([seed.layerId]); await withFixtureDoc(sync.hocuspocus, A, (doc) => remove(doc, [temp], LOCAL));
    expect((await parsed(await liveCall(t1))).tabs[0]).toMatchObject({ state: "stale", reason: "revision_mismatch" });

    p1.seq--; expect((await p1.publish([seed.other])).status).toBe(409); p1.seq++;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await p1.ok([seed.card, seed.textId, seed.frameId, seed.item, seed.layerId]);
    vi.setSystemTime(Date.now() + 16_000); expect((await parsed(await liveCall(t1))).tabs[0]).toMatchObject({ state: "stale", reason: "no_heartbeat" });
    vi.setSystemTime(Date.now() + 45_000); expect(await parsed(await liveCall(t1))).toMatchObject({ tabs: [], state: "unavailable", reason: "no_live_tab" });
    vi.useRealTimers();

    await p1.ok([seed.card, seed.textId, seed.frameId, seed.item, seed.layerId]);
    for (const [tool, args] of [["update_card", { nodeId: seed.card, title: "x" }], ["set_text", { nodeId: seed.textId, text: "x" }], ["add_text", { frameId: seed.frameId, text: "x" }], ["set_reference", { nodeId: seed.item, note: "x" }], ["move_nodes", { nodeIds: [seed.item], dx: 10, dy: 10 }]] as const)
      expect(await refusal(t1, tool, args)).toContain("selection is read-only");
    const own = textOfRpc(await call(t1, "add_card", { cardKind: "note", title: "Mine" }));
    expect(textOfRpc(await call(t1, "update_card", { nodeId: JSON.parse(own.slice(own.indexOf("{"))).nodeId, title: "Mine v2" }))).toContain("changed");

    // Publish validation + non-live credentials + fences.
    const base = { action: "publishLiveCanvas", canvasId: A, tabId: randomUUID(), seq: 1, revision: "a".repeat(64), selectedIds: [], overflow: 0 };
    expect((await pub(api.session(), A).publish([seed.item])).status).toBe(403);
    expect((await pub("", A).publish([seed.item])).status).toBe(403);
    for (const bad of [{ ...base, extra: 1 }, { ...base, selectedIds: Array.from({ length: 201 }, (_, i) => "n" + i) }, { ...base, selectedIds: ["x".repeat(65)] }, { ...base, tabId: "bad" }, { ...base, seq: 0 }, { ...base, revision: "zz" }, { ...base, pad: "x".repeat(20_000) }])
      expect((await api.owner(one, bad)).status).toBe(400);

    const liveId = (await api.listOf(one)).find((c) => c.live)!.id;
    await api.revoke(one, liveId); expect((await liveCall(t1)).status).toBe(401);
    expect(await parsed(await liveCall((await pair(one, { type: "canvas", canvasId: A })).token))).toMatchObject({ tabs: [], state: "unavailable" });
    expect(await api.toolsOf((await pair(one, { type: "library" }, null)).token)).not.toContain(LIVE);
    const comp = await pair(one, { type: "canvas", canvasId: A }, null, "companion");
    await api.owner(one, { action: "send", id: comp.id, message: "hi" });
    const w = (b: unknown) => worker(api.req(b, { authorization: "Bearer " + comp.token }, ORIGIN + "/api/agent/connect/companion"));
    const job = (await (await w({ action: "poll" })).json()).job;
    expect(await api.toolsOf((await (await w({ action: "approve", jobId: job.id })).json()).token)).not.toContain(LIVE);
    frame.renderReviewFrame.mockResolvedValue({ revision: "r1", image: { mimeType: "image/jpeg", width: 2, height: 2, data: "AAAA" } });
    frame.assertReviewCurrent.mockResolvedValue(undefined);
    const rp = await (await api.owner(one, { action: "reviewPreview", canvasId: A, frameId: seed.frameId })).json();
    const rs = await (await api.owner(one, { action: "reviewShare", previewId: rp.preview.previewId, label: "x", recipients: [{ name: "Ada", client: "codex" }, { name: "Bea", client: "claude-code" }] })).json();
    expect(await api.toolsOf(rs.invitations[0].token)).not.toContain(LIVE);
    const lib = mkdtempSync(join(dirname(process.env.STASH_DB!), "live-lib-")); mkdirSync(join(lib, "packets"), { recursive: true });
    writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [] }));
    vi.stubEnv("STASH_DATA_HOME", lib);
    const { buildUserItem, ensurePersonalOwner, getIdentityStore, getStore } = await import("@stash/data");
    const { CreateItemInputSchema } = await import("@stash/schema"); const { CREATE_INPUTS } = await import("@stash/schema/fixtures");
    const item = getStore(ensurePersonalOwner(getIdentityStore())).putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.palette, title: "Pal" })));
    const sp = await (await api.owner(one, { action: "setupPreview", plan: { agentName: "Fx", client: "codex", boardTitle: "B", canvasTitle: "C", picks: [{ itemId: item.id, part: null }] } })).json();
    expect(await api.toolsOf((await (await api.owner(one, { action: "setupApprove", requestId: sp.preview.requestId })).json()).token)).not.toContain(LIVE);

    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    expect((await POST(api.req(base, { cookie: one, host: "studio.example.test", origin: "https://studio.example.test", "sec-fetch-site": "same-origin" }, "https://studio.example.test/api/agent/connect"))).status).toBe(403);
    vi.stubEnv("STASH_AUTH_MODE", "google");
    expect(() => publishOwner(api.req(base, { cookie: one }), base as never)).toThrow(expect.objectContaining({ status: 403 }));
    expect(liveReaderFor(api.req(), { live: true, kind: "mcp", scope: { type: "canvas", canvasId: A }, ownerHash: "a".repeat(64) })).toBeUndefined();
  }, 60000);

  it("handles viewports (200 cap, active tab), tasks, waits (1-waiter, 240 allowance, non-blocking) & 10 KB ref budget", async () => {
    const cookie = api.session(), other = api.session();
    const lp = await pair(cookie, { type: "canvas", canvasId: A }, true, "mcp", "Find layout");
    const w = (await pair(other, { type: "canvas", canvasId: A }, false)).token;
    const p1 = pub(cookie, A), p2 = pub(cookie, A);
    for (const bad of [{ x: "0", y: 0, width: 10, height: 10, zoom: 1 }, { x: 0, y: 0, width: 0, height: 10, zoom: 1 }, { x: 0, y: 0, width: 10, height: 10, zoom: 100 }, { x: 0, y: 0, width: 10, height: 10 }, null])
      expect((await p1.publish([], { viewport: bad })).status).toBe(400);
    await p1.ok([], { ...vp(-1000, -1000, 2000, 2000), focused: true, visible: true });
    await p2.ok([], { ...vp(1500, -2000, 3000, 4000), focused: true, visible: true });
    const r = await parsed(await liveCall(lp.token));
    expect(r.activeTabId).toBe(p2.tabId);
    expect(inView(r.tabs.find((x: any) => x.tabId === p1.tabId))).toContain(seed.item);
    expect(inView(r.tabs.find((x: any) => x.tabId === p2.tabId))).toContain(seed.frameId);
    expect(inView(r.tabs.find((x: any) => x.tabId === p2.tabId))).not.toContain(seed.item);
    expect(r.notVisible).toEqual(["pixels", "titles and text bodies", "other tabs' owners", "other canvases", "chat"]);
    expect(r.task).toBe(UNTRUSTED_PREFIX + "\n" + JSON.stringify("Find layout"));

    expect((await api.owner(cookie, { action: "setLiveTask", id: lp.id, task: "t".repeat(2001) })).status).toBe(400);
    expect((await api.owner(other, { action: "setLiveTask", id: lp.id, task: "Hijack" })).status).toBe(404);
    const wTask = liveCall(lp.token, { since: r.cursor, waitMs: 10_000 });
    await pause(80); expect((await api.owner(cookie, { action: "setLiveTask", id: lp.id, task: "Updated" })).status).toBe(200);
    expect(textOfRpc((await (await wTask).json()) as Rpc)).toContain("Updated");
    await api.owner(cookie, { action: "setLiveTask", id: lp.id, task: "" });
    expect(await parsed(await liveCall(lp.token))).toMatchObject({ task: null, taskState: "none_supplied" });

    const { cursor } = await p1.ok([seed.item]);
    const pend = liveCall(lp.token, { since: cursor, waitMs: 2_000 });
    await pause(60); expect((await liveCall(lp.token, { since: cursor, waitMs: 2_000 })).status).toBe(429);
    expect(textOfRpc(await call(w, "add_card", { cardKind: "note", title: "Other" }))).toContain("nodeId");
    expect((await pend).status).toBe(200);
    expect(await refusal(lp.token, LIVE, { waitMs: 15_001 })).toMatch(/invalid|too big|less than/i);
    const ac = new AbortController(), cAb = liveCall(lp.token, { since: (await parsed(await liveCall(lp.token))).cursor, waitMs: 10_000 }, ac.signal);
    await pause(60); ac.abort(); expect((await cAb).status).not.toBe(200);
    for (let i = 0; i < 237; i++) expect((await liveCall(lp.token, { waitMs: 1 })).status).toBe(200);
    expect((await liveCall(lp.token, { waitMs: 1 })).status).toBe(429);
    expect((await call(lp.token, "get_selection", {})).result?.isError).not.toBe(true);

    // 200 in-view cap on B + 10 KB shared reference budget on BUDGET.
    await withFixtureDoc(sync.hocuspocus, B, (doc) => {
      for (let i = 0; i < 205; i++) {
        const tag = String.fromCharCode(97 + Math.floor(i / 676), 97 + (Math.floor(i / 26) % 26), 97 + (i % 26));
        placeItem(doc, { itemId: "u_" + "e".repeat(29) + tag, itemKind: "image", x: -60_000 + (i % 20) * 400, y: -60_000 + Math.floor(i / 20) * 400 }, LOCAL);
      }
    });
    const tB = (await pair(cookie, { type: "canvas", canvasId: B })).token;
    await pub(cookie, B).ok([], vp(-61_000, -61_000, 12_000, 12_000, 0.05));
    expect((await parsed(await liveCall(tB))).tabs[0]).toMatchObject({ inView: expect.any(Array), inViewOverflow: 5 });
    expect((await parsed(await liveCall(tB))).tabs[0].inView).toHaveLength(200);

    const refIds = await withFixtureDoc(sync.hocuspocus, BUDGET, (doc) => Array.from({ length: 40 }, (_, i) => {
      const nid = placeItem(doc, { itemId: "u_" + "d".repeat(30) + String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)), itemKind: "image", x: i * 300, y: 0 }, LOCAL);
      setReference(doc, nid, { referenceRole: "layout", referenceNote: "Budget " + i + " " + "q".repeat(400) }, LOCAL);
      return nid;
    }));
    const ob = await api.pairObserver(cookie, BUDGET); await pub(cookie, BUDGET).ok(refIds); await pub(cookie, BUDGET).ok(refIds);
    const rb = await api.readLive(ob.token);
    expect(rb.tabs.flatMap((x: any) => x.references ?? []).reduce((n: number, { id: _, ...f }: any) => n + Buffer.byteLength(JSON.stringify(f)), 0)).toBeLessThanOrEqual(10_000);
    expect(rb.tabs.map((x: any) => (x.references?.length ?? 0) + Number(x.referencesOmitted ?? 0))).toEqual([40, 40]);
  }, 120000);
});

describe("observer pairings: eligibility, immutability, goals, concurrency, budgets, peers & awareness loop", () => {
  it("enforces observer eligibility, caps, read-only immutability, blank canvas, shared goals & revocation", async () => {
    const cookie = api.session();
    for (const bad of [{ kind: "observer", scope: { type: "library" } }, { kind: "observer", scope: { type: "canvas", canvasId: A }, live: true }, { kind: "observer", scope: { type: "canvas", canvasId: A }, live: false }, { kind: "observer", scope: { type: "canvas", canvasId: A }, task: "x" }])
      expect((await api.create(cookie, bad)).status).toBe(400);
    expect((await api.create(cookie, { kind: "observer", scope: { type: "canvas", canvasId: "observer-unregistered" } })).status).toBe(403);
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    const rh = { cookie, host: "studio.example.test", origin: "https://studio.example.test", "sec-fetch-site": "same-origin" };
    expect((await POST(api.req({ action: "create", name: "x", kind: "observer", scope: { type: "canvas", canvasId: A } }, rh, "https://studio.example.test/api/agent/connect"))).status).not.toBe(200);
    expect((await setGoal(cookie, A, "Remote", rh, "https://studio.example.test/api/agent/connect")).status).not.toBe(200);
    vi.stubEnv("STASH_AUTH_MODE", "google"); expect(() => assertObserverRequest(api.req(), A)).toThrow(expect.objectContaining({ status: 403 }));
    vi.stubEnv("STASH_AUTH_MODE", "open");
    expect(() => assertObserverRequest(api.req(undefined, {}, "https://studio.example.test/api/agent/connect"), A)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => assertObserverRequest(api.req(), "observer-unregistered")).toThrow(expect.objectContaining({ status: 403 }));
    expect((await setGoal(cookie, A, "No pairing")).status).toBe(403);

    // Cookie mint/renew + 8/owner & 64/total caps.
    resetBrokerForTests();
    const firstRes = await api.create("", { kind: "observer", scope: { type: "canvas", canvasId: A } });
    const c1 = firstRes.headers.get("set-cookie")!.split(";")[0]!;
    expect((await api.create(c1, { kind: "observer", scope: { type: "canvas", canvasId: A } })).headers.get("set-cookie")?.split(";")[0]).toBe(c1);
    for (let i = 2; i < 8; i++) expect((await api.create(c1, { kind: "observer", scope: { type: "canvas", canvasId: A } })).status).toBe(200);
    expect((await api.create(c1, { kind: "observer", scope: { type: "canvas", canvasId: A } })).status).toBe(429);
    expect((await api.create(c1, { kind: "mcp", scope: { type: "canvas", canvasId: A } })).status).toBe(429);
    expect(Object.keys((await api.listOf(c1))[0]!).sort()).toEqual(["expires", "goal", "id", "kind", "lastSeen", "name", "scope"]);
    for (let owner = 1; owner < 8; owner++) { const ck = api.session(); for (let i = 0; i < 8; i++) expect((await api.create(ck, { kind: "mcp", scope: { type: "canvas", canvasId: A } })).status).toBe(200); }
    expect((await api.create(api.session(), { kind: "observer", scope: { type: "canvas", canvasId: A } })).status).toBe(429);

    // Read-only immutability & blank canvas never persisted.
    resetBrokerForTests();
    const o = await api.pairObserver(cookie, A), before = stored(A);
    expect(await api.toolsOf(o.token)).toEqual([LIVE]);
    for (const name of [...CONNECT_TOOLS, "get_live_canvas_extra"]) {
      const d = (await (await api.callTool(o.token, name, { nodeIds: [seed.item], dx: 5, dy: 5 })).json()) as Rpc;
      expect(d.result?.isError ?? !!d.error, name).toBe(true); expect(textOfRpc(d), name).toContain("not found");
    }
    for (const body of [{ action: "send", id: o.id, message: "hi" }, { action: "cancel", id: o.id }, { action: "setLiveTask", id: o.id, task: "x" }])
      expect((await api.owner(cookie, body)).status).toBe(400);
    expect(remote.ordinary).toBe(0);
    await pub(cookie, A).ok([seed.item]);
    await until(() => !sync.hocuspocus.documents.has(canvasDocName(PERSONAL_WORKSPACE_ID, A)), "unloaded");
    for (let i = 0; i < 3; i++) expect((await api.readLive(o.token)).tabs[0]).toMatchObject({ state: "live" });
    await until(() => !sync.hocuspocus.documents.has(canvasDocName(PERSONAL_WORKSPACE_ID, A)), "unloaded 2");
    expect(stored(A)).toEqual(before);

    const ob = await api.pairObserver(cookie, BLANK);
    await noPayload(await liveCall(ob.token)); expect(updateCount(sync.db, canvasDocName(PERSONAL_WORKSPACE_ID, BLANK))).toBe(0);
    expect(await withFixtureDoc(sync.hocuspocus, BLANK, (doc) => doc.getMap("meta").get("schemaVersion"))).toBe(1);
    expect(await api.readLive(ob.token)).toMatchObject({ canvasId: BLANK, access: "observe" });

    // Shared goal lifecycle across live & observer pairings + 60s tab drop + 24h expiry.
    const l = await pair(cookie, { type: "canvas", canvasId: A }, true, "mcp", "Owner task");
    expect((await setGoal(cookie, A, "Shared goal")).status).toBe(200);
    await pub(cookie, A).ok([seed.item]);
    const goal = UNTRUSTED_PREFIX + "\n" + JSON.stringify("Shared goal");
    expect(await api.readLive(l.token)).toMatchObject({ goal, goalState: "supplied", task: UNTRUSTED_PREFIX + "\n" + JSON.stringify("Owner task"), taskState: "supplied" });
    expect(await api.readLive(o.token)).toMatchObject({ access: "observe", goal, goalState: "supplied", task: null, taskState: "none_supplied" });
    expect((await setGoal(cookie, A, "   ")).status).toBe(200);
    expect(await api.readLive(o.token)).toMatchObject({ goal: null, goalState: "none_supplied" });
    for (const order of [["observer", "live"], ["live", "observer"]] as const) {
      resetBrokerForTests();
      const ck = api.session(), pairs = { live: await pair(ck, { type: "canvas", canvasId: A }), observer: await api.pairObserver(ck, A) }, p = pub(ck, A);
      await p.ok([seed.item]); await setGoal(ck, A, "G-" + order[0]);
      await api.revoke(ck, pairs[order[0]].id); expect(await api.readLive(pairs[order[1]].token)).toMatchObject({ goal: expect.stringContaining("G-" + order[0]) });
      await api.revoke(ck, pairs[order[1]].id); expect((await p.publish([])).status).toBe(403);
      expect(await api.readLive((await api.pairObserver(ck, A)).token)).toMatchObject({ tabs: [], state: "unavailable", goal: null, goalState: "none_supplied" });
    }
    resetBrokerForTests();
    const ck = api.session(), o2 = await api.pairObserver(ck, A); await pub(ck, A).ok([seed.item]); await setGoal(ck, A, "Lasting");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    vi.setSystemTime(Date.now() + 61_000); expect(await api.readLive(o2.token)).toMatchObject({ tabs: [], goalState: "supplied" });
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000); expect((await liveCall(o2.token)).status).toBe(401);
    vi.useRealTimers(); expect(await api.readLive((await api.pairObserver(ck, A)).token)).toMatchObject({ goal: null, goalState: "none_supplied" });
  }, 60000);

  it("handles 12/32 concurrent waits, revoke/abort/expire during wait & load, 600/1200 rate limits, isolation, peers, timeout & awareness loop", async () => {
    const cookie = api.session(), writer = api.session(), o1 = await api.pairObserver(cookie, A), o2 = await api.pairObserver(cookie, A), w = await pair(writer, { type: "canvas", canvasId: A }), p = pub(cookie, A);
    const { cursor } = await p.ok([seed.item]);
    const w12 = Array.from({ length: 12 }, (_, i) => liveCall(i % 2 ? o1.token : o2.token, { since: cursor, waitMs: 10_000 }));
    await until(() => observerStateForTests().pending === 12, "12 pending");
    expect(textOfRpc(await call(w.token, "add_card", { cardKind: "note", title: "Write" }))).toContain("nodeId");
    await p.ok([seed.other]); for (const r of await Promise.all(w12)) expect((await parsed(r)).cursor).not.toBe(cursor);

    const cur2 = (await api.readLive(o1.token)).cursor;
    const w32 = Array.from({ length: 32 }, () => liveCall(o1.token, { since: cur2, waitMs: 10_000 }));
    await until(() => observerStateForTests().pending === 32, "32 pending");
    expect((await liveCall(o1.token, { since: cur2, waitMs: 10_000 })).status).toBe(429);
    await setGoal(cookie, A, "Wake"); for (const r of await Promise.all(w32)) expect((await parsed(r)).goal).toContain("Wake");

    // Revoke/abort/expire during wait & load + mid-load live revoke/expire.
    resetBrokerForTests();
    const ck2 = api.session(), oa = await api.pairObserver(ck2, A), ob = await api.pairObserver(ck2, A), oc = await api.pairObserver(ck2, A);
    const cRev = (await api.readLive(oa.token)).cursor, pRev = liveCall(oa.token, { since: cRev, waitMs: 10_000 });
    await until(() => observerStateForTests().pending === 1, "wait rev"); await api.revoke(ck2, oa.id); await noPayload(await pRev);
    const ab = new AbortController(), pAb = liveCall(ob.token, { since: cRev, waitMs: 10_000 }, ab.signal);
    await until(() => observerStateForTests().pending === 1, "wait ab"); ab.abort(); await noPayload(await pAb.catch(() => new Response(null, { status: 499 })));
    const c3 = (await api.readLive(oc.token)).cursor;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }); vi.setSystemTime(Date.now() + 24 * 60 * 60_000 - 300);
    const pExp = liveCall(oc.token, { since: c3, waitMs: 10_000 }); await until(() => observerStateForTests().pending === 1, "wait exp");
    vi.setSystemTime(Date.now() + 1_000); await noPayload(await pExp); vi.useRealTimers();

    for (const how of ["revoke", "expire", "abort"] as const) {
      const oh = await api.pairObserver(ck2, HELD), h = hold(HELD), ac = new AbortController();
      if (how === "expire") { vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }); vi.setSystemTime(Date.now() + 24 * 60 * 60_000 - 300); }
      const pend = liveCall(oh.token, {}, ac.signal).catch(() => new Response(null, { status: 499 }));
      await until(() => h.started, "load started");
      if (how === "revoke") await api.revoke(ck2, oh.id); if (how === "expire") vi.setSystemTime(Date.now() + 1_000); if (how === "abort") ac.abort();
      h.release(); await noPayload(await pend); vi.useRealTimers(); held.clear();
      await until(() => observerStateForTests().peers === 0 && observerStateForTests().permits === 0, "freed");
    }
    for (const how of ["revoke", "expire"] as const) {
      resetBrokerForTests(); const ck = api.session();
      if (how === "expire") vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const l = await pair(ck, { type: "canvas", canvasId: HELD }, true, "mcp", "Owner task");
      if (how === "expire") vi.setSystemTime(Date.now() + 60 * 60_000);
      const o = await api.pairObserver(ck, HELD); await setGoal(ck, HELD, "Goal before");
      if (how === "expire") vi.setSystemTime(Date.now() + 23 * 60 * 60_000 - 2_000);
      const pl = pub(ck, HELD); await pl.ok([]); const h = hold(HELD), pend = liveCall(l.token);
      await until(() => h.started, "live load");
      if (how === "revoke") await api.revoke(ck, l.id); else vi.setSystemTime(Date.now() + 3_000);
      await setGoal(ck, HELD, "Goal after " + how); h.release(); held.clear();
      const res = await pend, txt = await res.clone().text();
      for (const leak of ["Goal after", "Goal before", "Owner task", pl.tabId]) expect(txt, how).not.toContain(leak);
      await noPayload(res); expect((await api.readLive(o.token)).goal).toContain("Goal after " + how); vi.useRealTimers();
    }

    // 600 reads/min + 1200 requests/min rolling windows + goal bounds.
    resetBrokerForTests();
    const ck3 = api.session(), oRate = await api.pairObserver(ck3, A);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (let i = 0; i < 600; i++) expect((await liveCall(oRate.token, { tabId: "x" })).status).toBe(200);
    const seen = (await api.listOf(ck3)).find((c) => c.id === oRate.id)!.lastSeen;
    vi.setSystemTime(Date.now() + 1_000);
    const r429 = await liveCall(oRate.token, { tabId: "x" });
    expect(r429.status).toBe(429); expect(Number(r429.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await api.listOf(ck3)).find((c) => c.id === oRate.id)!.lastSeen).toBe(seen);
    expect((await api.mcpReq(oRate.token, "tools/list", {})).status).toBe(200);
    vi.setSystemTime(Date.now() + 60_000); expect((await liveCall(oRate.token, { tabId: "x" })).status).toBe(200);
    const oReq = await api.pairObserver(api.session(), A);
    for (const off of [0, 20_000, 20_000]) { vi.setSystemTime(Date.now() + off); for (let i = 0; i < 400; i++) expect((await api.mcpReq(oReq.token, "tools/list", {})).status).toBe(200); }
    expect((await api.mcpReq(oReq.token, "tools/list", {})).status).toBe(429);
    vi.setSystemTime(Date.now() + 20_001);
    for (let i = 0; i < 400; i++) expect((await api.mcpReq(oReq.token, "tools/list", {})).status).toBe(200);
    expect(Number((await api.mcpReq(oReq.token, "tools/list", {})).headers.get("retry-after"))).toBe(20);
    vi.useRealTimers();
    expect((await setGoal(ck3, A, "g".repeat(2001))).status).toBe(400);
    expect((await setGoal(ck3, A, "g".repeat(2000))).status).toBe(200);
    expect((await api.readLive(oRate.token)).goal).toBe(UNTRUSTED_PREFIX + "\n" + JSON.stringify("g".repeat(2000)));

    // Owner/canvas isolation, token exclusivity, shared peer/permits, eviction, shared open revoke, timeout, fences & awareness loop.
    const one = api.session(), two = api.session(), o1A = await api.pairObserver(one, A), o2A = await api.pairObserver(two, A), o1B = await api.pairObserver(one, B);
    const p1A = pub(one, A), p2A = pub(two, A), p1B = pub(one, B);
    await p1A.ok([seed.item], { focused: true, visible: true }); await p2A.ok([seed.other]); await p1B.ok([]);
    await setGoal(one, A, "Goal one A"); await setGoal(two, A, "Goal two A");
    const r1A = await api.readLive(o1A.token);
    expect(r1A.tabs.map((t: any) => t.tabId)).toEqual([p1A.tabId]); expect(r1A.goal).toContain("Goal one A");
    for (const leak of [p2A.tabId, p1B.tabId, "Goal two A"]) expect(JSON.stringify(r1A)).not.toContain(leak);
    await p1A.ok([seed.item], { focused: true, visible: true, revision: "b".repeat(64) });
    expect(await api.readLive(o1A.token)).toMatchObject({ activeTabId: null, tabs: [expect.objectContaining({ state: "stale", reason: "revision_mismatch", active: false })] });

    const lpIso = await pair(one, { type: "canvas", canvasId: A }), comp = await pair(one, { type: "canvas", canvasId: A }, null, "companion");
    const poll = (tok: string) => worker(api.req({ action: "poll" }, { authorization: "Bearer " + tok }, ORIGIN + "/api/agent/connect/companion"));
    expect((await poll(o1A.token)).status).toBe(401); expect(await (await poll(o1A.token)).text()).toBe(await (await poll("u".repeat(43))).text());
    const bearer = (tok: string) => api.req(undefined, { authorization: "Bearer " + tok });
    for (const kind of ["mcp", "companion"] as const) expect(() => authenticate(bearer(o1A.token), kind)).toThrow(ConnectError);
    expect(() => authenticate(bearer(lpIso.token), "observer")).toThrow(ConnectError);
    expect(() => authenticate(bearer(comp.token), "observer")).toThrow(ConnectError);
    expect((await POST(api.req({ action: "publishLiveCanvas", canvasId: A, tabId: randomUUID(), seq: 1, revision: "a".repeat(64), selectedIds: [], overflow: 0 }, { authorization: "Bearer " + o1A.token }))).status).toBe(403);

    const oH = await api.pairObserver(one, HELD); fetches.set(HELD, 0); const h = hold(HELD);
    const reads8 = Array.from({ length: 8 }, () => liveCall(oH.token));
    await until(() => h.started && observerStateForTests().permits === 4, "4 permits");
    expect(fetches.get(HELD)).toBe(1); h.release(); held.clear();
    for (const r of await Promise.all(reads8)) expect((await parsed(r)).access).toBe("observe");
    fetches.set(B, 0); failOnce.add(B);
    expect(((await (await liveCall(o1B.token)).json()) as Rpc).result?.isError).toBe(true);
    expect((await api.readLive(o1B.token)).access).toBe("observe"); expect(fetches.get(B)).toBe(2);
    const aborts = Array.from({ length: 4 }, () => new AbortController()), h2 = hold(HELD);
    const r4 = aborts.map((a) => liveCall(oH.token, {}, a.signal).catch(() => new Response(null, { status: 499 })));
    await until(() => h2.started && observerStateForTests().permits === 4, "4 held");
    aborts.forEach((a) => a.abort()); await until(() => observerStateForTests().permits === 0 && observerStateForTests().peers === 0, "freed");
    await Promise.all(r4); h2.release(); held.clear();

    const opens: { closed: number }[] = []; let readies = 0;
    const open = async () => { const rec = { closed: 0 }, n = opens.push(rec); return { doc: new Doc(), ready: async () => { if (n === 1 && ++readies === 2) throw new Error("lost"); }, close: () => { rec.closed++; } }; };
    const sig = new AbortController().signal, sp1 = await sharedPeerForTests("obs-unit", open, sig);
    await expect(sharedPeerForTests("obs-unit", open, sig)).rejects.toThrow("lost");
    const sp3 = await sharedPeerForTests("obs-unit", open, sig); expect(opens).toHaveLength(2);
    sp1.release(); await pause(0); expect(opens.map((r) => r.closed)).toEqual([1, 0]);
    sp3.release(); await pause(0); expect(opens.map((r) => r.closed)).toEqual([1, 1]);

    const oH2 = await api.pairObserver(two, HELD); await pub(one, HELD).ok([]); await pub(two, HELD).ok([]);
    await setGoal(one, HELD, "G1"); await setGoal(two, HELD, "G2");
    const h3 = hold(HELD), g1 = liveCall(oH.token), g2 = liveCall(oH2.token);
    await until(() => h3.started && observerStateForTests().permits === 2, "2 shared");
    await api.revoke(one, oH.id); h3.release(); held.clear();
    const g1Res = await g1; expect(await g1Res.clone().text()).not.toContain("G1"); await noPayload(g1Res);
    expect((await parsed(await g2)).goal).toContain("G2");

    // Awareness loop + cursor/wait guidance + 5s grant timeout + fences.
    const ckA = api.session(), plain = await api.pairObserver(ckA, A), pix = await api.pairObserver(ckA, A, { pixels: true }), mot = await api.pairObserver(ckA, A, { pixels: true, motion: true }), live = await pair(ckA, { type: "canvas", canvasId: A });
    const descOf = async (tok: string) => ((await (await api.mcpReq(tok, "tools/list", {})).json()) as Rpc).result!.tools!.find((t) => t.name === LIVE)!.description!;
    for (const t of [await api.instructionsOf(plain.token), await descOf(plain.token), await api.instructionsOf(pix.token), await api.instructionsOf(mot.token), await descOf(live.token)])
      expect(t).toMatch(/keep\b[^.]*\bcursor\b/i), expect(t).toContain("since"), expect(t).toContain("waitMs"), expect(t).toContain("unchanged"), expect(t).toMatch(/time[ds][- ]?out|timeout/i);
    for (const tok of [pix.token, mot.token]) expect(await api.instructionsOf(tok)).toMatch(/re-?read get_live_canvas after any change/i);

    const tab = pub(ckA, A); await tab.ok([seed.item], { focused: true, visible: true });
    const a1 = await api.readLive(plain.token);
    const t0 = Date.now(), aw1 = api.readLive(plain.token, { since: a1.cursor, waitMs: 15_000 });
    await until(() => observerStateForTests().pending === 1, "wait 1"); await pause(80);
    await tab.ok([seed.other], { focused: true, visible: true });
    const a2 = await aw1; expect(Date.now() - t0).toBeLessThan(8_000); expect(a2.tabs[0]).toMatchObject({ selectedIds: [seed.other] }); expect(a2.tabs[0].unchanged).toBeUndefined();
    const t1 = Date.now(), aw2 = api.readLive(plain.token, { since: a2.cursor, waitMs: 1_500 });
    await until(() => observerStateForTests().pending === 1, "wait 2"); await pause(80); await tab.ok([seed.other], { focused: true, visible: true });
    const a3 = await aw2; expect(Date.now() - t1).toBeGreaterThanOrEqual(1_400); expect(a3.cursor).toBe(a2.cursor); expect(a3.tabs[0].unchanged).toBe(true);
    await tab.ok([seed.item], { focused: true, visible: true }); await tab.ok([seed.third], { focused: true, visible: true });
    const a4 = await api.readLive(plain.token, { since: a3.cursor, waitMs: 15_000 }); expect(a4.tabs[0].selectedIds).toEqual([seed.third]);
    const wGoal = api.readLive(plain.token, { since: a4.cursor, waitMs: 15_000 });
    await until(() => observerStateForTests().pending === 1, "goal wait"); await pause(60); await setGoal(ckA, A, "Check spacing on hero");
    const rGoal = await wGoal; expect(rGoal.goal).toContain("Check spacing on hero"); expect(rGoal.tabs[0].unchanged).toBe(true);
    const beforePix = await api.readLive(pix.token); await tab.ok([seed.item], { focused: true, visible: true });
    const ref = (await (await api.callTool(pix.token, PIXELS, { tabId: tab.tabId, revision: beforePix.tabs[0].revision, cursor: beforePix.tabs[0].cursor })).json()) as Rpc;
    expect(ref.result?.isError).toBe(true); expect(JSON.parse(ref.result!.content![0]!.text!)).toMatchObject({ refusal: "stale_selection", message: expect.stringContaining("get_live_canvas") });

    // 5s grant timeout + fences.
    hold(HELD); const tOut = Date.now(); await noPayload(await liveCall((await api.pairObserver(api.session(), HELD)).token));
    expect(Date.now() - tOut).toBeGreaterThanOrEqual(5_000); expect(Date.now() - tOut).toBeLessThan(6_500);
    held.clear(); await until(() => observerStateForTests().permits === 0 && observerStateForTests().peers === 0, "freed");
    const conn = findObserver(api.req(undefined, { authorization: "Bearer " + o1A.token }, api.mcpUrl))!;
    const rpcBody = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: LIVE, arguments: {} } };
    const direct = (target: string, hdrs: Record<string, string> = {}) => observerRequest(api.req(rpcBody, { authorization: "Bearer " + o1A.token, ...hdrs }, target), rpcBody, conn, () => ({ api: ORIGIN, sync: `ws://127.0.0.1:${sync.port}` }));
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    expect((await api.mcpReq(o1A.token, "tools/call", { name: LIVE, arguments: {} }, undefined, { host: "studio.example.test", origin: "https://studio.example.test" }, "https://studio.example.test/api/agent/connect/mcp")).status).toBe(403);
    await expect(direct("https://studio.example.test/api/agent/connect/mcp", { host: "studio.example.test" })).rejects.toMatchObject({ status: 403 });
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries({ STASH_ENABLE_BYOA: "1", STASH_WEB_PORT: "5911", STASH_SYNC_PORT: String(sync.port), STASH_AUTH_MODE: "google", STASH_SYNC_URL: `ws://127.0.0.1:${sync.port}`, NEXT_PUBLIC_STASH_SYNC_URL: "wss://sync.example.test", STASH_PUBLIC_ORIGIN: "https://studio.example.test", STASH_OWNER_EMAIL: "owner@example.test", STASH_GOOGLE_CLIENT_ID: "id", STASH_GOOGLE_CLIENT_SECRET: "sec" })) vi.stubEnv(k, v);
    expect((await liveCall(o1A.token)).status).toBe(403); await expect(direct(api.mcpUrl)).rejects.toMatchObject({ status: 403 });
    vi.unstubAllEnvs(); vi.stubEnv("STASH_ENABLE_BYOA", "0"); vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_WEB_PORT", "5911"); vi.stubEnv("STASH_SYNC_PORT", String(sync.port));
    expect((await liveCall(o1A.token)).status).toBe(404); await expect(direct(api.mcpUrl)).rejects.toMatchObject({ status: 403 });
    expect(observerStateForTests()).toEqual({ pending: 0, permits: 0, peers: 0 });
  }, 180000);
});
