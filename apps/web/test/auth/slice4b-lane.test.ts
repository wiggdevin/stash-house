// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AgentStore, SESSION_IDLE_MS, endAgentRun, getIdentityStore, getStore, randomAuthToken, startAgentRun } from "@stash/data";
import { AGENT_ACTIVE_TOOL_NAMES, MAKER_TOOL_INPUTS, type ChatRequest } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { proxy } from "@/proxy";
import * as authCtx from "@/lib/auth/context";
import { readAuthConfig } from "@/lib/auth/config";
import { enforcePolicy } from "@/lib/auth/route-boundary";
import { routePolicies } from "@/lib/auth/route-policy";
import { allowedTools, systemRules } from "@/agent-server/runner";
import { agentGlobals } from "@/agent-server/state";
import * as boards from "@/app/api/boards/route";
import * as board from "@/app/api/boards/[id]/route";
import * as grant from "@/app/api/canvases/[canvasId]/sync-grant/route";
import * as chat from "@/app/api/agent/chat/route";
import * as view from "@/app/api/agent/view/route";
import * as search from "@/app/api/web-references/search/route";
import { AUTH_ORIGIN, googleReq, setupGoogleWorkspace } from "./harness";

const runId = "r_" + "b".repeat(32), RUN_TOOLS = ["list_boards", "get_board", "search_library", "get_item", "view_items", "search_web_references"];
const canvasChat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "Place a reference" } as ChatRequest;
let token: string, session: string, member: string, userId: string, sessionId: string, foreignBoard: string;

beforeEach(() => {
  ({ owner: session, member, ownerId: userId, sessionId } = setupGoogleWorkspace("data-run-test"));
  const store = getStore({ workspaceId: "personal", userId });
  store.registerCanvas("one", "Fixture"); store.registerCanvas("two", "Fixture"); store.createBoard({ title: "Own" });
  foreignBoard = getStore({ workspaceId: "other", userId }).createBoard({ title: "Foreign" }).id;
  token = startAgentRun(getIdentityStore(), { runId, workspaceId: "personal", userId, sessionId, canvasId: "one", tools: RUN_TOOLS }, 300_000).token;
});
afterEach(() => vi.unstubAllEnvs());

const laneReq = (path = "/api/boards", method = "GET", edit: (h: Headers) => void = () => {}, body?: unknown) => {
  const headers = new Headers({ host: "127.0.0.1:5540", "x-stash-agent-run": runId, "x-stash-agent-credential": token, "x-forwarded-for": "127.0.0.1", "x-forwarded-host": "127.0.0.1:5540", "x-forwarded-port": "5540", "x-forwarded-proto": "http", ...(body === undefined ? {} : { "content-type": "application/json" }) });
  edit(headers);
  return new NextRequest("http://127.0.0.1:5540" + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
};
const snapshot = () => {
  const db = getIdentityStore().db;
  return JSON.stringify(["boards", "items", "saves", "canvases", "generation_jobs", "generation_spend", "agent_conversations", "agent_runs", "sync_grants", "sessions", "workspace_members"].map((t) => db.prepare("SELECT * FROM " + t + " ORDER BY rowid").all()));
};
function denied(r: NextRequest) {
  const prev = snapshot();
  expect(proxy(r).status).toBe(403);
  let status = 0;
  try { authCtx.requestContext(r); } catch (e) { status = (e as { status?: number }).status ?? 0; }
  expect([status, snapshot()]).toEqual([403, prev]);
}

it("validates web port, sync URL, policy inventory, Google runner tool filtering, and run-authority schema", () => {
  for (const v of [undefined, "0", "05540", "65536", "5540.0"]) { vi.stubEnv("STASH_WEB_PORT", v); expect(() => readAuthConfig(), String(v)).toThrow(/STASH_WEB_PORT/); }
  vi.stubEnv("STASH_WEB_PORT", "5540");
  for (const v of [undefined, "ws://localhost:5541", "ws://127.0.0.1:5541/path", "wss://127.0.0.1:5541", "ws://127.0.0.1:0"]) { vi.stubEnv("STASH_SYNC_URL", v); expect(() => readAuthConfig(), String(v)).toThrow(/STASH_SYNC_URL/); }
  vi.stubEnv("STASH_SYNC_URL", "ws://127.0.0.1:5541");
  expect([routePolicies["/api/agent/chat"]!.POST, routePolicies["/api/agent/view"]!.POST, routePolicies["/api/web-references/search"]!.POST]).toEqual(["operator", "operator", "operator"]);
  expect(Object.entries(routePolicies).filter(([, p]) => Object.values(p).includes("fenced-4")).map(([p]) => p).sort()).toEqual(["/api/generate", "/api/generate/[jobId]", "/api/generate/estimate", "/api/generate/options", "/api/restyle", "/api/restyle/[id]", "/api/restyle/[id]/retry", "/api/restyle/[id]/start"]);
  const blocked = [...Object.keys(MAKER_TOOL_INPUTS).filter((n) => n !== "search_web_references"), "estimate_generation", "generate_image", "remix_image", "get_generation"];
  const tools = allowedTools(canvasChat);
  expect([[...tools].some((n) => blocked.includes(n)), (["get_canvas", "place_item", "search_web_references"] as const).every((t) => tools.has(t))]).toEqual([false, true]);
  for (const t of blocked) expect(systemRules(canvasChat, false)).not.toContain(t);
  vi.stubEnv("STASH_AUTH_MODE", "open");
  expect([...allowedTools(canvasChat)]).toEqual([...AGENT_ACTIVE_TOOL_NAMES]);
  const db = getIdentityStore().db;
  expect([Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_runs'").get()), db.prepare("PRAGMA table_info(sync_grants)").all().some((r) => r.name === "run_id")]).toEqual([true, true]);
});

it("enforces verified lane reads, header/credential/deadline/revocation checks, and excluded ops", async () => {
  const r = laneReq(), prev = snapshot();
  expect([proxy(r).headers.get("x-middleware-next"), (await boards.GET(r)).status, (await board.GET(laneReq("/api/boards/" + foreignBoard), { params: Promise.resolve({ id: foreignBoard }) })).status, snapshot()]).toEqual(["1", 200, 404, prev]);
  for (const name of ["cookie", "origin", "authorization", "sec-fetch-mode", "x-stash-workspace", "forwarded", "tailscale-user", "x-forwarded-proto", "x-forwarded-for", "x-forwarded-port", "x-forwarded-host"]) denied(laneReq(undefined, "GET", (h) => h.set(name, "fixture")));
  for (const edit of [(h: Headers) => h.set("host", new URL(AUTH_ORIGIN).host), (h: Headers) => h.delete("x-stash-agent-credential"), (h: Headers) => h.set("x-stash-agent-credential", randomAuthToken()), (h: Headers) => h.append("x-stash-agent-credential", randomAuthToken())]) denied(laneReq(undefined, "GET", edit));
  for (const [p, m] of [["/api/boards", "HEAD"], ["/api/boards", "OPTIONS"], ["/api/boards", "POST"], ["/api/generate", "POST"], ["/api/makes", "GET"], ["/api/w/other/boards", "GET"], ["/api/items?workspaceId=other", "GET"], ["/api/items/a?use=make", "GET"], ["/api/items/a/doc?raw=1", "GET"], ["/api/canvases/two/sync-grant", "POST"]] as const) denied(laneReq(p, m));

  const db = getIdentityStore().db, now = Date.now();
  db.prepare("UPDATE sessions SET last_seen_at=? WHERE id=?").run(now - SESSION_IDLE_MS, sessionId); denied(laneReq());
  db.prepare("UPDATE sessions SET last_seen_at=?,expires_at=? WHERE id=?").run(now, now, sessionId); denied(laneReq());
  db.prepare("UPDATE sessions SET expires_at=? WHERE id=?").run(now + 3_600_000, sessionId);
  db.prepare("UPDATE agent_runs SET deadline_at=? WHERE id=?").run(now, runId); denied(laneReq());
  db.prepare("UPDATE agent_runs SET deadline_at=? WHERE id=?").run(now + 300_000, runId);
  for (const mutate of [
    () => db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(userId),
    () => { db.prepare("UPDATE users SET status='active' WHERE id=?").run(userId); db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(userId); },
    () => { db.prepare("UPDATE workspace_members SET status='active' WHERE user_id=?").run(userId); db.prepare("UPDATE sessions SET revoked_at=? WHERE id=?").run(now, sessionId); },
    () => { db.prepare("UPDATE sessions SET revoked_at=NULL WHERE id=?").run(sessionId); endAgentRun(getIdentityStore(), runId); },
  ]) { mutate(); denied(laneReq()); }
});

it("handles canvas run grant, operator/member session boundaries, web-ref search, view scope, and similarTo", async () => {
  const gPath = "/api/canvases/one/sync-grant";
  expect([proxy(laneReq(gPath, "POST")).headers.get("x-middleware-next"), (await grant.POST(laneReq(gPath, "POST"), { params: Promise.resolve({ canvasId: "one" }) })).status, (await grant.POST(laneReq(gPath, "POST"), { params: Promise.resolve({ canvasId: "two" }) })).status]).toEqual(["1", 200, 403]);
  expect(getIdentityStore().db.prepare("SELECT purpose,run_id FROM sync_grants").get()).toMatchObject({ purpose: "run", run_id: runId });
  expect([(await chat.POST(googleReq("/api/agent/chat", session, "POST", {}))).status, (await view.POST(googleReq("/api/agent/view", session, "POST", {}))).status, (await search.POST(googleReq("/api/web-references/search", session, "POST", {}))).status, proxy(googleReq("/api/w/personal/agent/view", session, "POST")).status]).toEqual([400, 403, 403, 403]);
  expect(() => enforcePolicy(googleReq("/api/agent/view", session, "POST"), "operator", "/api/agent/view", "POST")).toThrow(/forbidden/);

  const { LISTING, DETAIL, image, jpeg } = await import("../maker/web-refs/helpers");
  const store = getStore({ workspaceId: "personal", userId }), convId = new AgentStore(store).createConversation("library", "Fixture").id;
  const [models, convs, conv, direction] = await Promise.all([
    import("@/app/api/agent/models/route"), import("@/app/api/agent/conversations/route"), import("@/app/api/agent/conversations/[id]/route"),
    import("@/app/api/inspo/direction/route"),
  ]);
  for (const [p, h] of [["/api/agent/models", models.GET], ["/api/agent/conversations?scope=library", convs.GET]] as const) expect([(await h(googleReq(p, session))).status, (await h(googleReq(p, member))).status]).toEqual([200, 403]);
  const cPath = `/api/agent/conversations/${convId}?scope=library`, cCtx = { params: Promise.resolve({ id: convId }) };
  expect([(await conv.GET(googleReq(cPath, session), cCtx)).status, (await conv.GET(googleReq(cPath, member), cCtx)).status]).toEqual([200, 403]);

  const ids = ["u_" + "a".repeat(32), "u_" + "b".repeat(32)];
  for (const id of ids) store.putItem({ ...FIXTURES.image, id });
  expect([(await direction.POST(googleReq("/api/inspo/direction", member, "POST", { itemIds: ids }))).status, (await direction.POST(googleReq("/api/inspo/direction", undefined, "POST", { itemIds: ids }))).status]).toEqual([200, 401]);

  const page = vi.fn(async (p: string) => (p.startsWith("/sites/") ? DETAIL() : LISTING()));
  (globalThis as Record<symbol, unknown>)[Symbol.for("stash.web-refs.client")] = { page };
  vi.stubGlobal("fetch", vi.fn(async () => image(jpeg(440, 330))));
  agentGlobals().runs.set(runId, { runId, scope: "canvas:one", storeScope: { workspaceId: "personal", userId }, tools: new Set(RUN_TOOLS), closed: false } as never);
  try {
    const res = await search.POST(laneReq("/api/web-references/search", "POST", () => {}, { q: "portfolio", limit: 1 }));
    expect(res.status).toBe(200);
    const setId = (await res.json()).id as string, sp = `/api/web-references/${setId}`, params = { params: Promise.resolve({ setId, index: "0" }) };
    const [set, thumb, save] = await Promise.all([import("@/app/api/web-references/[setId]/route"), import("@/app/api/web-references/[setId]/[index]/thumb/route"), import("@/app/api/web-references/[setId]/[index]/save/route")]);
    expect([(await set.GET(googleReq(sp, session), params)).status, (await set.GET(googleReq(sp, member), params)).status, (await thumb.GET(googleReq(`${sp}/0/thumb`, session), params)).status, (await thumb.GET(googleReq(`${sp}/0/thumb`, member), params)).status, (await save.POST(googleReq(`${sp}/0/save`, member, "POST"), params)).status]).toEqual([200, 404, 200, 403, 403]);
    expect([200, 201]).toContain((await save.POST(googleReq(`${sp}/0/save`, session, "POST"), params)).status);
    expect(page).toHaveBeenCalled();

    const vReq = laneReq("/api/agent/view", "POST", () => {}, { items: [{ itemId: "missing-fixture" }] });
    expect(() => enforcePolicy(vReq, "operator", "/api/agent/view", "POST")).not.toThrow();
    agentGlobals().runs.set(runId, { runId, scope: "canvas:two", storeScope: { workspaceId: "personal", userId }, tools: new Set(RUN_TOOLS), closed: false } as never);
    const before = snapshot();
    expect([(await view.POST(vReq)).status, snapshot()]).toEqual([403, before]);
  } finally { delete (globalThis as Record<symbol, unknown>)[Symbol.for("stash.web-refs.client")]; agentGlobals().runs.delete(runId); vi.unstubAllGlobals(); }

  const base = { credentialKind: "session", workspaceId: "personal", userId, role: "owner", sessionId } as const;
  const spy = vi.spyOn(authCtx, "requestContext").mockReturnValue({ ...base, credentialKind: "unsupported" } as never);
  try { expect(() => enforcePolicy(laneReq(), "shared", "/api/boards", "GET")).toThrow(/forbidden/); } finally { spy.mockRestore(); }
  const spy2 = vi.spyOn(authCtx, "requestContext").mockReturnValueOnce(base).mockReturnValue({ ...base, credentialKind: "unsupported" } as never);
  try {
    expect((await grant.POST(googleReq("/api/canvases/one/sync-grant", session, "POST"), { params: Promise.resolve({ canvasId: "one" }) })).status).toBe(403);
    expect(getIdentityStore().db.prepare("SELECT count(*) n FROM sync_grants").get()?.n).toBe(1);
  } finally { spy2.mockRestore(); }
});

it("search_library similarTo reads own neighbours and refuses repeated keys or non-search runs", async () => {
  const items = await import("@/app/api/items/route"), store = getStore({ workspaceId: "personal", userId });
  const ids = ["u_" + "c".repeat(32), "u_" + "d".repeat(32)];
  for (const id of ids) store.putItem({ ...FIXTURES.image, id });
  const sPath = `/api/items?similarTo=${ids[0]}&limit=5`;
  expect(proxy(laneReq(sPath)).headers.get("x-middleware-next")).toBe("1");
  const ok = await items.GET(laneReq(sPath));
  expect([ok.status, (await ok.json()).items.map((i: { id: string }) => i.id)]).toEqual([200, [ids[1]]]);
  denied(laneReq(`${sPath}&similarTo=${ids[1]}`));
  for (const [id, tools, boardOk] of [["r_" + "e".repeat(32), ["list_boards"], false], ["r_" + "f".repeat(32), ["get_board"], true]] as const) {
    const t = startAgentRun(getIdentityStore(), { runId: id, workspaceId: "personal", userId, sessionId, canvasId: "one", tools: [...tools] }, 300_000).token;
    const asRun = (h: Headers) => { h.set("x-stash-agent-run", id); h.set("x-stash-agent-credential", t); };
    if (boardOk) expect(proxy(laneReq(`/api/items?board=${foreignBoard}`, "GET", asRun)).headers.get("x-middleware-next")).toBe("1");
    denied(laneReq(sPath, "GET", asRun));
  }
});
