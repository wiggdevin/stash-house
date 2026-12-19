// @vitest-environment node
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUserItem, getStore, type Store } from "@stash/data";
import { CreateItemInputSchema, type StashItem } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp, GET as mcpGet, DELETE as mcpDelete } from "../../../src/app/api/agent/connect/mcp/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { CONNECT_TOOLS, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { simulateRestartForTests as restartReviews } from "../../../src/agent-server/connect/review-grants";
import { setupGrantStoreForTests, setupStatsForTests, simulateSetupRestartForTests } from "../../../src/agent-server/connect/setup-grants";
import { setupAction, setupPlan, SETUP_GRANT_MS, SETUP_MAX_PICKS, SETUP_PREVIEW_MS, type SetupPlan, type SetupResult } from "../../../src/contracts/workspace-setup";
import { fixtureScope } from "../../fixture-store";
import { connectSdkClient, deferred, hexId, makeConnectApi } from "./_harness";

const library = join(mkdtempSync(join(dirname(process.env.STASH_DB!), "setup-library-")), "library");
mkdirSync(library);
writeFileSync(join(library, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [] }));
process.env.STASH_DATA_HOME = library;

type CommitInput = { requestId: string; approvalDigest: string; expires: number; boardTitle: string; canvasTitle: string; picks: readonly { itemId: string; part: string | null; sourceSaveId?: string }[] };
type Receipt = { requestId: string; boardId: string; canvasId: string; added: number; existing: number };
const seam = vi.hoisted(() => ({ receipts: new Map<string, { digest: string; result: unknown }>(), writes: 0, inputs: [] as unknown[], phases: [] as string[][], fail: null as null | (() => void) }));
vi.mock("@stash/data", async (orig) => {
  const real = await orig<typeof import("@stash/data")>();
  class WorkspaceSetupError extends Error { constructor(readonly status: 400 | 403 | 409 | 410, message: string) { super(message); } }
  function commitWorkspaceSetup(store: Store, input: CommitInput, guard: (phase: "access" | "picks") => void): Receipt {
    const phases: string[] = []; seam.phases.push(phases); seam.inputs.push(structuredClone(input));
    const check = (phase: "access" | "picks") => { phases.push(phase); guard(phase); };
    return store.transaction(() => {
      store.assertOwner();
      if (input.expires <= Date.now()) throw new WorkspaceSetupError(410, "This setup permission has expired.");
      check("access");
      const prior = seam.receipts.get(input.requestId);
      if (prior) { if (prior.digest !== input.approvalDigest) throw new WorkspaceSetupError(409, "The request changed."); return prior.result as Receipt; }
      check("picks");
      const board = store.createBoard({ title: input.boardTitle });
      let added = 0; for (const p of input.picks) added += store.addSaves(board.id, [p.itemId], p.part).length;
      seam.fail?.();
      const canvasId = "cv-" + randomBytes(8).toString("hex"); store.registerCanvas(canvasId, input.canvasTitle);
      const result = { requestId: input.requestId, boardId: board.id, canvasId, added, existing: 0 };
      seam.receipts.set(input.requestId, { digest: input.approvalDigest, result }); seam.writes++;
      return result;
    });
  }
  return { ...real, WorkspaceSetupError, commitWorkspaceSetup };
});

const remote = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => Response.json({ jsonrpc: "2.0", id: 1, result: {} })));
const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: null as (() => void) | null }));
vi.mock("@stash/agent/remote", async (orig) => {
  const real = await orig<typeof import("@stash/agent/remote")>();
  return {
    ...real, remoteMcp: remote,
    setupMcp: async (...args: Parameters<typeof real.setupMcp>) => {
      const hold = gate.hold; if (hold) { gate.hold = null; gate.entered?.(); await hold; }
      return real.setupMcp(...args);
    },
  };
});

const api = makeConnectApi({ GET, POST, mcp, origin: "http://127.0.0.1:6093" });
const client = (token: string) => connectSdkClient(api.mcpUrl, token, { POST: mcp, GET: mcpGet, DELETE: mcpDelete });

type Fixture = ReturnType<typeof fixture>;
function fixture() {
  const store = getStore(fixtureScope());
  const make = (kind: keyof typeof CREATE_INPUTS, title?: string) => store.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS[kind], ...(title ? { title } : {}) })));
  const link = make("link"), prompt = make("prompt"), palette = make("palette"), note = make("link", "Second link");
  const sourceBoard = store.createBoard({ title: "Spring sources" }).id;
  const savedPart = store.addSaves(sourceBoard, [palette.id], "swatches")[0]!.id;
  const plan: SetupPlan = {
    agentName: "Layout helper", client: "claude-code", boardTitle: "Spring references", canvasTitle: "Spring layout",
    picks: [{ itemId: link.id, part: null }, { itemId: prompt.id, part: null }, { itemId: prompt.id, part: "text" }, { itemId: palette.id, part: null }, { itemId: palette.id, part: "swatches", sourceSaveId: savedPart }, { itemId: note.id, part: null }],
  };
  return { store, link, prompt, palette, note, sourceBoard, savedPart, plan };
}
async function preview(cookie: string, plan: SetupPlan) {
  const res = await api.owner(cookie, { action: "setupPreview", plan });
  expect(res.status).toBe(200); expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json()).preview as { requestId: string; plan: SetupPlan; titles: string[]; destination: string; expires: number };
}
async function approve(cookie: string, requestId: string) {
  const res = await api.owner(cookie, { action: "setupApprove", requestId });
  expect(res.status).toBe(200); expect(res.headers.get("cache-control")).toBe("no-store");
  return { res, body: (await res.json()) as { setup: { requestId: string; status: string }; token: string } };
}
const list = async (cookie: string) => (await (await api.owner(cookie, { action: "setupList" })).json()).setups as any[];
const parse = (r: { content: { text?: string }[] }) => JSON.parse(r.content[0]!.text!) as SetupResult;

beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open"); delete process.env.STASH_WEB_PORT;
  resetBrokerForTests(); restartReviews(); simulateSetupRestartForTests();
  remote.mockClear(); gate.hold = null; gate.entered = null;
  seam.receipts.clear(); seam.writes = 0; seam.inputs = []; seam.phases = []; seam.fail = null;
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in setup tests"); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); simulateSetupRestartForTests(); });

describe("workspace setup contract & broker", () => {
  it("validates setupAction & setupPlan schema", () => {
    const whole = { itemId: "spring", part: null }, detail = { itemId: "spring", part: "assets[0]", sourceSaveId: "s_part" };
    const plan = { boardTitle: " Spring board ", canvasTitle: " Layout ", agentName: "Studio planner", client: "codex", picks: [whole, detail] };
    expect(setupAction.parse({ action: "setupPreview", plan })).toEqual({ action: "setupPreview", plan: { ...plan, boardTitle: "Spring board", canvasTitle: "Layout" } });
    for (const picks of [[], [whole, { ...whole, sourceSaveId: "d" }], [detail, detail], [{ ...whole, part: "" }], [{ itemId: "s" }], [{ ...whole, note: "e" }], Array.from({ length: SETUP_MAX_PICKS + 1 }, (_, n) => ({ ...whole, itemId: String(n) }))]) {
      expect(setupPlan.safeParse({ ...plan, picks }).success).toBe(false);
    }
    for (const extra of [{ boardId: "m" }, { workspaceId: "o" }, { canvasId: "e" }, { place: true }, { boardTitle: " " }, { canvasTitle: "A".repeat(201) }, { agentName: "" }]) {
      expect(setupPlan.safeParse({ ...plan, ...extra }).success).toBe(false);
    }
    const rid = "b".repeat(32);
    expect(setupAction.safeParse({ action: "setupApprove", requestId: rid, plan }).success).toBe(false);
    for (const action of ["setupApprove", "setupCancel"]) { expect(setupAction.parse({ action, requestId: rid })).toEqual({ action, requestId: rid }); expect(setupAction.safeParse({ action, requestId: "stale" }).success).toBe(false); }
    expect(setupAction.parse({ action: "setupList" })).toEqual({ action: "setupList" });
  });

  it("previews, approves once, executes once, replays idempotently, rejects bad args/failures/missing receipts & concurrent approvals", async () => {
    const f = fixture(), cookie = api.session(), b0 = f.store.listBoards().length, c0 = f.store.listCanvases().length;
    const p = await preview(cookie, f.plan);
    expect(p.titles).toEqual([f.link.title, f.prompt.title, f.prompt.title, f.palette.title, f.palette.title, "Second link"]);
    expect(p.destination).toMatch(/personal workspace/i); expect(f.store.listBoards()).toHaveLength(b0);

    const { res, body } = await approve(cookie, p.requestId);
    expect(res.headers.get("set-cookie")?.split(";")[0]).toBe(cookie);
    const A = await client(body.token);
    expect((await A.listTools()).tools.map((t) => t.name)).toEqual(["setup_workspace"]);
    const first = await A.callTool({ name: "setup_workspace", arguments: {} });
    expect(first.isError).toBeFalsy();
    const result = parse(first);
    expect(result).toEqual({ requestId: p.requestId, board: { id: expect.any(String), href: `/b/${result.board.id}` }, canvas: { id: expect.any(String), href: `/canvas/${result.canvas.id}` }, added: 6, existing: 0 });
    expect(JSON.stringify(first)).not.toContain(f.prompt.title);
    expect(f.store.listSaves(result.board.id).map((s) => [s.itemId, s.part])).toEqual(f.plan.picks.map((x) => [x.itemId, x.part]));
    expect(parse(await A.callTool({ name: "setup_workspace", arguments: {} }))).toEqual(result);
    await A.close();
    const B = await client(body.token); expect(parse(await B.callTool({ name: "setup_workspace", arguments: {} }))).toEqual(result); await B.close();
    expect(seam.writes).toBe(1); expect(seam.phases).toEqual([["access", "picks"], ["access"], ["access"]]);
    expect([f.store.listBoards().length, f.store.listCanvases().length]).toEqual([b0 + 1, c0 + 1]);
    const raw = await (await api.owner(cookie, { action: "setupList" })).text();
    expect(raw).not.toContain(body.token); expect(remote).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();

    // Missing receipt on completed grant never recreates.
    seam.receipts.clear();
    expect((await (await api.callTool(body.token, "setup_workspace", {})).json()).result).toMatchObject({ isError: true });
    expect(seam.writes).toBe(1);

    // Rejects args & other tools; rolls back failed commit and lets same grant retry; concurrent approvals succeed once.
    const p2 = await preview(cookie, f.plan), both = await Promise.all([api.owner(cookie, { action: "setupApprove", requestId: p2.requestId }), api.owner(cookie, { action: "setupApprove", requestId: p2.requestId })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    const okBody = await both.find((r) => r.status === 200)!.json();
    for (const args of [{ boardId: "b_x" }, { picks: [] }]) expect((await (await api.callTool(okBody.token, "setup_workspace", args)).json()).result).toMatchObject({ isError: true });
    for (const name of ["get_canvas", "read_review", "place_item"]) expect(JSON.stringify(await (await api.callTool(okBody.token, name, {})).json())).toMatch(/not found/i);
    seam.fail = () => { throw new Error("injected save failure"); };
    const failed = await (await api.callTool(okBody.token, "setup_workspace", {})).json();
    expect(failed.result).toMatchObject({ isError: true }); expect(JSON.stringify(failed)).not.toContain("injected");
    seam.fail = null;
    expect((await (await api.callTool(okBody.token, "setup_workspace", {})).json()).result.isError).toBeFalsy();
  });

  it("refuses stale/missing/changed picks, isolates owners/credentials, enforces caps, cancel, timers, fences & restart", async () => {
    const f = fixture(), one = api.session(), two = api.session();
    const onePick = (pick: SetupPlan["picks"][number]) => api.owner(one, { action: "setupPreview", plan: { ...f.plan, picks: [pick] } });
    expect((await onePick({ itemId: "u_missing", part: null })).status).toBe(404);
    for (const pick of [{ itemId: f.link.id, part: "text" }, { itemId: f.palette.id, part: null, sourceSaveId: f.savedPart }, { itemId: f.palette.id, part: "swatches", sourceSaveId: "s_missing" }]) {
      expect((await onePick(pick)).status).toBe(409);
    }

    // Mutate item after preview -> 409 & preview consumed.
    const pMut = await preview(one, f.plan); f.store.putItem({ ...f.prompt, title: "Changed" } as StashItem);
    expect((await api.owner(one, { action: "setupApprove", requestId: pMut.requestId })).status).toBe(409);
    expect((await api.owner(one, { action: "setupApprove", requestId: pMut.requestId })).status).toBe(404);

    // Stale after approval (replaced item, removed save, deleted item).
    for (const change of [
      (fx: Fixture) => { fx.store.putItem({ ...fx.palette, canvas: { ...fx.palette.canvas, parts: [] } } as StashItem); },
      (fx: Fixture) => { fx.store.removeSaves([fx.savedPart]); },
      (fx: Fixture) => { fx.store.deleteItem(fx.note.id); },
    ]) {
      const fx = fixture(), { body } = await approve(one, (await preview(one, fx.plan)).requestId);
      change(fx);
      const r = await (await api.callTool(body.token, "setup_workspace", {})).json();
      expect(r.result).toMatchObject({ isError: true }); expect((await api.mcpReq(body.token, "tools/list")).status).toBe(401);
    }

    // Owner isolation, credential exclusivity, existing pairing toolset unchanged, oversize & bad inputs, remote/BYOA/store fences.
    simulateSetupRestartForTests();
    const fx2 = fixture(), pIso = await preview(one, fx2.plan);
    expect((await api.owner(two, { action: "setupApprove", requestId: pIso.requestId })).status).toBe(404);
    const { body: iso } = await approve(one, pIso.requestId);
    expect(await list(two)).toEqual([]);
    expect((await worker(api.req({ action: "poll" }, { authorization: "Bearer " + iso.token }))).status).toBe(401);
    vi.stubEnv("STASH_WEB_PORT", "5910");
    const paired = await (await api.owner(one, { action: "create", name: "Old", kind: "mcp", scope: { type: "library" } })).json();
    expect((await api.callTool(paired.token, "setup_workspace", {})).status).toBe(200);
    expect([...(remote.mock.calls[0]![2] as { tools: Set<string> }).tools]).toEqual([...CONNECT_TOOLS]);

    const bigPicks = Array.from({ length: 400 }, (_, i) => ({ itemId: `u_${"x".repeat(40)}${i}`, part: null }));
    const overRes = await api.owner(one, { action: "setupPreview", plan: { ...fx2.plan, picks: bigPicks } });
    expect(overRes.status).toBe(400); expect((await overRes.json()).error).toMatch(/select fewer/i);
    expect((await api.owner(one, "not json")).status).toBe(400);
    expect((await api.owner(one, { action: "setupCancel", requestId: hexId(0xab).toUpperCase() })).status).toBe(400);

    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://studio.example.test");
    expect((await POST(api.req({ action: "setupList" }, { cookie: one, host: "studio.example.test", origin: "https://studio.example.test", "sec-fetch-site": "same-origin" }, "https://studio.example.test/api/agent/connect"))).status).toBe(403);
    vi.unstubAllEnvs(); vi.stubEnv("STASH_ENABLE_BYOA", "0"); vi.stubEnv("STASH_AUTH_MODE", "open");
    expect((await api.owner(one, { action: "setupList" })).status).toBe(404);
    vi.stubEnv("STASH_ENABLE_BYOA", "1");
    setupGrantStoreForTests(iso.setup.requestId, null); expect((await api.mcpReq(iso.token, "tools/list")).status).toBe(401);

    // Cancel queued grant + cancel completed grant (keeps result, ends replay) + abort signal.
    simulateSetupRestartForTests();
    const ac = new AbortController(); ac.abort();
    expect((await api.owner(one, { action: "setupPreview", plan: fx2.plan }, ac.signal)).status).toBe(409);
    const { body: qB } = await approve(one, (await preview(one, fx2.plan)).requestId);
    const A = await client(qB.token), hold = deferred(), entered = deferred();
    gate.hold = hold.promise; gate.entered = entered.resolve;
    const inF = A.callTool({ name: "setup_workspace", arguments: {} }); await entered.promise;
    const q2 = api.callTool(qB.token, "setup_workspace", {}); await vi.waitFor(() => expect(setupStatsForTests().queued).toBe(2));
    expect((await api.owner(one, { action: "setupCancel", requestId: qB.setup.requestId })).status).toBe(200);
    hold.resolve(); expect(await inF).toMatchObject({ isError: true }); expect((await q2).status).toBe(401); await A.close().catch(() => {});

    const { body: doneB } = await approve(one, (await preview(one, fx2.plan)).requestId);
    await api.callTool(doneB.token, "setup_workspace", {});
    await api.owner(one, { action: "setupCancel", requestId: doneB.setup.requestId });
    expect((await api.mcpReq(doneB.token, "tools/list")).status).toBe(401);
    expect((await list(one)).find((x) => x.requestId === doneB.setup.requestId).status).toBe("completed");

    // Timers, capacity message, preview caps (3/owner), grant caps (3/owner) & restart.
    simulateSetupRestartForTests();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const ck = api.session(), idle = await preview(ck, fx2.plan);
    vi.advanceTimersByTime(SETUP_PREVIEW_MS + 1);
    expect((await api.owner(ck, { action: "setupApprove", requestId: idle.requestId })).status).toBe(410);
    for (let i = 0; i < 3; i++) {
      const { body } = await approve(ck, (await preview(ck, fx2.plan)).requestId);
      await api.callTool(body.token, "setup_workspace", {}); vi.advanceTimersByTime(60_000);
    }
    const overCap = await api.owner(ck, { action: "setupApprove", requestId: (await preview(ck, fx2.plan)).requestId });
    expect(overCap.status).toBe(429); expect((await overCap.json()).error).toMatch(/12 minutes/);
    vi.advanceTimersByTime(SETUP_GRANT_MS + 24 * 60 * 60_000 + 1); expect(setupStatsForTests().grants).toBe(0);
    vi.useRealTimers();
    const { body: rB } = await approve(ck, (await preview(ck, fx2.plan)).requestId);
    simulateSetupRestartForTests(); expect((await api.mcpReq(rB.token, "tools/list")).status).toBe(401);
  });
});
