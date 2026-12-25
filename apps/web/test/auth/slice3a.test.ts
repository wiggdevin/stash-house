// @vitest-environment node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentStore, MakeStore, buildUserItem, createRenderJob, getIdentityStore, getRenderJob, getStore, recoverOutstandingRenders } from "@stash/data";
import { CreateItemInputSchema, type ChatRequest } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { proxy } from "@/proxy";
import { csrfToken, requestStoreScope, resolveRequestContext } from "@/lib/auth/context";
import { remoteRouteDecisions } from "@/lib/auth/remote-routes";
import { routePolicies } from "@/lib/auth/route-policy";
import { allowedTools, systemRules } from "@/agent-server/runner";
import { agentGlobals } from "@/agent-server/state";
import * as boards from "@/app/api/boards/[id]/route";
import * as storeMedia from "@/app/media/store/[...path]/route";
import * as saved from "@/app/api/saves/route";
import * as component from "@/app/api/inspo/components/route";
import { AUTH_ORIGIN, WORKSPACE_HEADER, googleReq as req, setupGoogleWorkspace } from "./harness";

let owner: string, member: string, ownerId: string, memberId: string;
const PNG = Uint8Array.from([137, 80, 78, 71, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
const sig = async (res: Response) => ({ status: res.status, headers: [...res.headers], body: await res.text() });
const ans = async (res: Response) => ({ status: res.status, body: await res.text() });
const idCtx = (id: string) => ({ params: Promise.resolve({ id, itemId: id, makeId: id, canvasId: id, setId: id }) });

beforeEach(() => { ({ owner, member, ownerId, memberId } = setupGoogleWorkspace("data-slice3a")); });
afterEach(() => vi.unstubAllEnvs());

it("enforces scope replacement, workspace/role boundaries, save deletions, batch saves, and mid-body removal", async () => {
  expect(resolveRequestContext(req("/api/boards", owner, "GET", undefined, "")).ok).toBe(false);
  expect(() => requestStoreScope(req("/api/boards", owner, "GET", undefined, ""))).toThrow(/forbidden/);
  const rew = proxy(req("/api/w/other/boards", owner));
  expect([rew.headers.get("x-middleware-rewrite")?.includes("/api/boards"), rew.headers.get("x-middleware-request-" + WORKSPACE_HEADER)]).toEqual([true, "other"]);
  for (const r of [req("/api/boards", owner), req("/api/w/other/boards", member), req("/api/w/%2F/boards", owner)]) expect(proxy(r).status).toBe(403);
  for (const p of ["/api/auth/google/start", "/_next/static/chunks/fixture.js"]) expect(proxy(req(p, owner)).headers.has("x-middleware-request-" + WORKSPACE_HEADER)).toBe(false);
  expect([proxy(req("/boards", member)).headers.get("location"), proxy(req("/boards", owner)).headers.get("location")]).toEqual([`${AUTH_ORIGIN}/w/personal`, `${AUTH_ORIGIN}/auth/account`]);

  const store = getStore({ workspaceId: "personal", userId: ownerId }), otherStore = getStore({ workspaceId: "other", userId: ownerId });
  const personal = store.createBoard({ title: "Personal sentinel" }), other = otherStore.createBoard({ title: "Other sentinel" });
  expect([(await boards.GET(req("/api/boards/" + personal.id), idCtx(personal.id))).status, (await boards.GET(req("/api/boards/" + personal.id, member), idCtx(personal.id))).status, (await boards.DELETE(req("/api/boards/" + personal.id, member, "DELETE"), idCtx(personal.id))).status]).toEqual([401, 200, 403]);
  expect(await ans(await boards.GET(req("/api/boards/" + other.id, owner), idCtx(other.id)))).toEqual(await ans(await boards.GET(req("/api/boards/missing", owner), idCtx("missing"))));
  expect([(await storeMedia.GET(req("/media/store/nonexistent", owner), { params: Promise.resolve({ path: ["nonexistent"] }) })).status, (await component.POST(req("/api/inspo/components", member, "POST", {}))).status]).toEqual([404, 403]);

  const db = getIdentityStore().db, b = store.createBoard({ title: "B" });
  for (const [id, uid, ord] of [["one", ownerId, "a0"], ["two", memberId, "a1"]]) db.prepare("INSERT INTO saves(workspace_id,created_by,id,board_id,item_id,ord,saved_at) VALUES ('personal',?,?,?,?,?,?)").run(uid!, id!, personal.id, id!, ord!, "2026-12-08");
  const before = store.listSaves(personal.id);
  expect([(await saved.DELETE(req("/api/saves", member, "DELETE", { saveIds: ["one", "two"] }))).status, (await saved.DELETE(req("/api/saves", member, "DELETE", { saveIds: ["missing", "one"] }))).status, getStore({ workspaceId: "personal", userId: memberId }).listSaves(personal.id)]).toEqual([403, 403, before]);

  const batch = await import("@/app/api/saves/batch/route");
  const item = store.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.link))).id, saveIds = store.addSaves(personal.id, [item]).map((s) => s.id);
  const beforeBatch = [store.listSaves(personal.id), store.listSaves(b.id)];
  const asMember = (body: Record<string, unknown>) => batch.POST(req("/api/saves/batch", member, "POST", { boardId: personal.id, saveIds, ...body }));
  for (const body of [{ action: "move", destinationId: b.id }, { action: "remove" }, { action: "previewDelete" }, { action: "delete", confirmation: "x" }]) {
    const res = await asMember(body); expect([res.status, await res.json()], body.action).toEqual([403, { error: "forbidden" }]);
  }
  expect([store.listSaves(personal.id), store.listSaves(b.id)]).toEqual(beforeBatch);
  expect(await (await asMember({ action: "copy", destinationId: b.id })).json()).toEqual({ changed: 1, existing: 0 });
  const preview = await (await batch.POST(req("/api/saves/batch", owner, "POST", { action: "previewDelete", boardId: personal.id, saveIds }))).json();
  expect(preview).toMatchObject({ eligible: 1, skipped: 0 });
  expect([await (await batch.POST(req("/api/saves/batch", owner, "POST", { action: "delete", boardId: personal.id, saveIds, confirmation: preview.confirmation }))).json(), store.getItem(item)]).toEqual([{ deleted: 1, removedSaves: 2 }, null]);

  const { remove } = await import("@/lib/auth/membership-http"), { POST: createBoard } = await import("@/app/api/boards/route");
  const rmReq = (tok: string) => { const r = req("/api/auth/memberships/remove", tok, "POST", { workspaceId: "personal", userId: memberId }); r.headers.set("x-stash-csrf", csrfToken(r)); return r; };
  expect((await remove(rmReq(member))).status).toBe(403);
  let bodyCtl!: ReadableStreamDefaultController<Uint8Array>;
  const waiting = createBoard(new Request(`${AUTH_ORIGIN}/api/boards`, { method: "POST", headers: { host: new URL(AUTH_ORIGIN).host, cookie: `__Host-stash_session=${member}`, origin: AUTH_ORIGIN, "content-type": "application/json", [WORKSPACE_HEADER]: "personal" }, body: new ReadableStream({ start(c) { bodyCtl = c; } }), duplex: "half" } as RequestInit));
  expect([(await remove(rmReq(owner))).status, proxy(req("/api/w/personal/boards", member)).status]).toEqual([200, 403]);
  bodyCtl.enqueue(new TextEncoder().encode(JSON.stringify({ title: "Must not commit" }))); bodyCtl.close();
  expect([(await waiting).status, store.listBoards().map((x) => x.title).includes("Must not commit")]).toEqual([403, false]);
});

it("isolates canvas references, soft-deletes, nested private refs, and recovers generation/render jobs", async () => {
  const a = getStore({ workspaceId: "personal", userId: ownerId }), b = getStore({ workspaceId: "other", userId: ownerId }), m = getStore({ workspaceId: "personal", userId: memberId }), db = getIdentityStore().db;
  expect(() => a.assertCanvasReference("fixture")).toThrow(/not found/);
  const { GET, POST } = await import("@/app/api/canvases/route"), one = await import("@/app/api/canvases/[canvasId]/route");
  expect([await (await GET(req("/api/canvases", owner))).json(), (await POST(req("/api/canvases", member, "POST", { id: "fixture", title: "Canvas" }))).status, await (await GET(req("/api/canvases", owner))).json(), await (await GET(req("/api/canvases", owner, "GET", undefined, "other"))).json()])
    .toEqual([{ canvases: [] }, 201, { canvases: [{ id: "fixture", title: "Canvas" }] }, { canvases: [] }]);
  expect(() => b.assertCanvasReference("fixture")).toThrow(/not found/);
  b.registerCanvas("fixture", "B"); expect(() => b.assertCanvasReference("fixture")).not.toThrow();
  const del = (id: string, tok: string, scope = "personal") => one.DELETE(req(`/api/canvases/${id}`, tok, "DELETE", undefined, scope), idCtx(id));
  expect((await POST(req("/api/canvases", owner, "POST", { id: "gone", title: "Gone" }))).status).toBe(201);
  expect([(await del("gone", member)).status, (await del("gone", owner, "other")).status, (await del("gone", owner)).status, (await del("gone", owner)).status, (await del("no-such", owner)).status, (await del("bad id!", owner)).status]).toEqual([403, 404, 200, 404, 404, 404]);
  expect(() => a.assertCanvasReference("gone")).toThrow();

  const item = buildUserItem({ kind: "prompt", title: "Synthetic", payload: { text: "fixture" } }), foreign = "u_" + "b".repeat(32), missing = "u_" + "c".repeat(32);
  b.putItem({ ...item, id: foreign });
  const derive = (itemId: string) => ({ ...item, id: "u_" + "a".repeat(32), provenance: { ...item.provenance, derivedFrom: { itemId, part: null } } });
  expect(() => a.putItem(derive(foreign))).toThrow("not found"); expect(() => a.putItem(derive(missing))).toThrow("not found"); expect(a.listItems()).toEqual([]);

  const recoverGen = ((await import("@stash/data")) as unknown as { recoverOutstandingGeneration(s: ReturnType<typeof getIdentityStore>): unknown }).recoverOutstandingGeneration;
  const gId = "g_" + "a".repeat(32);
  for (const [w, u, st] of [["personal", ownerId, "initiated"], ["personal", memberId, "in_progress"], ["other", ownerId, "in_progress"]]) {
    const jobId = w === "other" ? gId : gId.slice(0, -1) + (u === memberId ? "b" : "a");
    const job = { id: jobId, status: st, mode: "generate", provider: "mock", model: "fixture", prompt: "s", sources: [], credits: 1, itemId: "u_" + "e".repeat(32), canvasId: null, nodeId: null, requestedBy: "user", errorCode: null, createdAt: "2026-12-08", updatedAt: "2026-12-08" };
    db.prepare("INSERT INTO generation_jobs VALUES (?,?,?,?,?,?,?,?,?)").run(w!, u!, jobId, st!, "u_" + "e".repeat(32), null, JSON.stringify(job), "2026-12-08", "2026-12-08");
    db.prepare("INSERT INTO generation_spend VALUES (?,?,?,?,?,?,?)").run(w!, u!, jobId, "2026-12-08", "mock", 1, "2026-12-08");
  }
  const rJobs = [a, m, b].map((s, i) => createRenderJob(s, new MakeStore(s).ensure({ canvasId: "fixture", frameId: `f${i}`, makeType: "clip", title: "F" }).id));
  db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(memberId);
  recoverGen(getIdentityStore());
  expect([db.prepare("SELECT status FROM generation_jobs").all().map((r) => r.status), db.prepare("SELECT count(*) n FROM generation_spend").get()!.n, recoverOutstandingRenders(getIdentityStore()), recoverOutstandingRenders(getIdentityStore()), getRenderJob(a, rJobs[0]!.id)?.status, getRenderJob(a, rJobs[1]!.id), getRenderJob(b, rJobs[2]!.id)?.status])
    .toEqual([["failure", "failure", "failure"], 2, 3, 0, "failed", null, "failed"]);
});

const allRoutes = import.meta.glob("../../src/app/**/route.ts");
type Handler = (req: Request, ctx: { params: Promise<Record<string, string | string[]>> }) => Response | Promise<Response>;
const invoke = async (path: string, verb: string, request: Request) =>
  ((await allRoutes[`../../src/app${path}/route.ts`]!()) as Record<string, Handler>)[verb]!(request, { params: Promise.resolve({ id: "missing", itemId: "missing", makeId: "missing", jobId: "missing", setId: "missing", index: "0", canvasId: "missing", nodeId: "missing", file: "missing", rev: "missing", path: ["missing"] }) });

it("denies every fenced and operator route through its exported handler before data lookup", { timeout: 30_000 }, async () => {
  const db = getIdentityStore().db;
  const a = getStore({ workspaceId: "personal", userId: ownerId }).createBoard({ title: "Personal sentinel" }), b = getStore({ workspaceId: "other", userId: ownerId }).createBoard({ title: "Other sentinel" });
  const snap = () => createHash("sha256").update(JSON.stringify(["boards", "items", "saves", "workspace_members", "canvases", "generation_jobs", "generation_spend", "render_jobs", "agent_conversations"].map((t) => db.prepare("SELECT * FROM " + t + " ORDER BY rowid").all()))).digest("hex");
  const fakeFetch = vi.fn(async () => Response.json({ result: { structuredContent: { results: [] } } })), key = Symbol.for("stash.inspo.21st.deps"), providers = globalThis as Record<symbol, unknown>;
  providers[key] = { fetch: fakeFetch, key: () => "fixture" };
  db.prepare("INSERT INTO workspaces VALUES ('third','Third',0)").run();
  db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('third',?,'owner',0,0)").run(memberId);
  db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('third',?,'member',0,0)").run(ownerId);
  const before = snap();
  for (const [path, verbs] of Object.entries(routePolicies)) {
    for (const [verb, policy] of Object.entries(verbs)) {
      const url = path.replace(/\[[^/]+\]/g, "missing"), body = verb === "GET" || verb === "HEAD" ? undefined : { q: "fixture" };
      if (policy !== "auth") { expect([(await invoke(path, verb, req(url, undefined, verb, body))).status, snap()], `${path} ${verb} anon`).toEqual([policy === "signed" ? 403 : 401, before]); }
      if (policy?.startsWith("fenced") || policy === "operator") {
        const actors = [[member, "personal"], [owner, "other"], [member, "third"], [owner, "third"], ...(policy.startsWith("fenced") ? [[owner, "personal"]] : [])];
        for (const [tok, sc] of actors) expect([(await invoke(path, verb, req(url, tok, verb, body, sc))).status, snap()], `${path} ${verb} ${sc}`).toEqual([403, before]);
      }
      if (policy === "owner") expect([(await invoke(path, verb, req(url, member, verb, body))).status, snap()], `${path} ${verb}`).toEqual([403, before]);
    }
  }
  expect([fakeFetch.mock.calls.length, (await component.POST(req("/api/inspo/components", owner, "POST", { q: "fixture" }))).status, fakeFetch.mock.calls.length, a.title, b.title]).toEqual([0, 200, 1, "Personal sentinel", "Other sentinel"]);
  delete providers[key];
});

it("serves matching-workspace shared and self-only verbs with cross-workspace denial", async () => {
  const [boardRoutes, itemRoutes, itemRoute, docRoute, saveRoute, favoriteRoutes, favorite, prefs, pills, pill, recent, facets, makes, makeRoute, canvases, duplicate, merge] = await Promise.all([
    import("@/app/api/boards/route"), import("@/app/api/items/route"), import("@/app/api/items/[id]/route"), import("@/app/api/items/[id]/doc/route"), import("@/app/api/saves/[id]/route"), import("@/app/api/favorites/route"), import("@/app/api/favorites/[itemId]/route"), import("@/app/api/boards/[id]/prefs/route"), import("@/app/api/pills/route"), import("@/app/api/pills/[id]/route"), import("@/app/api/searches/recent/route"), import("@/app/api/facets/route"), import("@/app/api/makes/route"), import("@/app/api/makes/[makeId]/route"), import("@/app/api/canvases/route"), import("@/app/api/boards/[id]/duplicate/route"), import("@/app/api/boards/[id]/merge/route"),
  ]);
  async function run(verb: string, path: string, handler: (r: Request) => Response | Promise<Response>, expected: number, body?: unknown, tok = member) {
    expect((await handler(req(path, member, verb, body, "other"))).status, `${path} cross W ${verb}`).toBe(403);
    const res = await handler(req(path, tok, verb, body));
    expect(res.status, `${path} ${verb}`).toBe(expected);
    return res;
  }
  const boardId = (await (await run("POST", "/api/boards", boardRoutes.POST, 201, { title: "Member board" })).json()).board.id as string;
  const itemId = (await (await run("POST", "/api/items", itemRoutes.POST, 201, { kind: "prompt", title: "M1", payload: { text: "S" } })).json()).item.id as string;
  const item2 = (await (await run("POST", "/api/items", itemRoutes.POST, 201, { kind: "prompt", title: "M2", payload: { text: "S2" } })).json()).item.id as string;
  for (const [v, p, h, s, b] of [
    ["GET", "/api/boards", boardRoutes.GET, 200], ["GET", "/api/items", itemRoutes.GET, 200], ["GET", `/api/boards/${boardId}`, (r: Request) => boards.GET(r, idCtx(boardId)), 200],
    ["PATCH", `/api/boards/${boardId}`, (r: Request) => boards.PATCH(r, idCtx(boardId)), 200, { title: "Renamed", cover: itemId }],
    ["GET", `/api/items/${itemId}`, (r: Request) => itemRoute.GET(r, idCtx(itemId)), 200], ["PATCH", `/api/items/${itemId}`, (r: Request) => itemRoute.PATCH(r, idCtx(itemId)), 200, { title: "Edited" }],
    ["GET", `/api/items/${itemId}/doc`, (r: Request) => docRoute.GET(r, idCtx(itemId)), 200],
  ] as const) await run(v, p, h, s, b);
  const [a, z] = (await (await run("POST", "/api/saves", saved.POST, 201, { boardId, itemIds: [itemId, item2] })).json()).saves;
  await run("GET", `/api/saves?boardId=${boardId}`, saved.GET, 200); await run("GET", `/api/saves?itemIds=${itemId}`, saved.GET, 200);
  await run("GET", `/api/saves/${a.id}`, (r) => saveRoute.GET(r, idCtx(a.id)), 200); await run("PATCH", `/api/saves/${a.id}`, (r) => saveRoute.PATCH(r, idCtx(a.id)), 200, { before: z.id, after: null });
  await run("PUT", `/api/favorites/${itemId}`, (r) => favorite.PUT(r, idCtx(itemId)), 200);
  expect(await (await run("GET", "/api/favorites", favoriteRoutes.GET, 200)).json()).not.toEqual(await (await favoriteRoutes.GET(req("/api/favorites", owner))).json());
  await run("DELETE", `/api/favorites/${itemId}`, (r) => favorite.DELETE(r, idCtx(itemId)), 200);
  await run("GET", `/api/boards/${boardId}/prefs`, (r) => prefs.GET(r, idCtx(boardId)), 200); await run("PUT", `/api/boards/${boardId}/prefs`, (r) => prefs.PUT(r, idCtx(boardId)), 200, { sort: "random", seed: 4 });
  expect((await (await prefs.GET(req(`/api/boards/${boardId}/prefs`, owner), idCtx(boardId))).json()).prefs.sort).not.toBe("random");
  const pillId = (await (await run("POST", "/api/pills", pills.POST, 201, { label: "My pill", filter: { boardIds: [boardId] } })).json()).pill.id as string;
  await run("GET", "/api/pills", pills.GET, 200); await run("PATCH", `/api/pills/${pillId}`, (r) => pill.PATCH(r, idCtx(pillId)), 200, { label: "Changed" }); await run("DELETE", `/api/pills/${pillId}`, (r) => pill.DELETE(r, idCtx(pillId)), 200);
  await run("POST", "/api/searches/recent", recent.POST, 200, { q: "Private search" });
  expect(JSON.stringify(await (await run("GET", "/api/searches/recent", recent.GET, 200)).json())).toContain("Private search");
  expect(JSON.stringify(await (await recent.GET(req("/api/searches/recent", owner))).json())).not.toContain("Private search");
  await run("DELETE", "/api/searches/recent", recent.DELETE, 200);
  for (const [v, p, h, s, b] of [
    ["GET", `/api/facets?board=${boardId}`, facets.GET, 200], ["GET", "/api/items?board=made", itemRoutes.GET, 200], ["GET", "/api/boards/made/prefs", (r: Request) => prefs.GET(r, idCtx("made")), 200],
    ["PUT", "/api/boards/made/prefs", (r: Request) => prefs.PUT(r, idCtx("made")), 200, { sort: "oldest" }], ["POST", "/api/pills", pills.POST, 201, { label: "Made filter", filter: { boardIds: ["made"] } }],
    ["GET", "/api/canvases", canvases.GET, 200], ["POST", "/api/canvases", canvases.POST, 201, { id: "fixture", title: "Fixture" }],
  ] as const) await run(v, p, h, s, b);
  const makeId = (await (await run("POST", "/api/makes", makes.POST, 201, { canvasId: "fixture", frameId: "frame", makeType: "clip", title: "Draft" })).json()).make.id as string;
  await run("GET", "/api/makes?canvasId=fixture", makes.GET, 200); await run("GET", `/api/makes/${makeId}`, (r) => makeRoute.GET(r, idCtx(makeId)), 200); await run("PATCH", `/api/makes/${makeId}`, (r) => makeRoute.PATCH(r, idCtx(makeId)), 200, { title: "Changed make" });
  const dupId = (await (await run("POST", `/api/boards/${boardId}/duplicate`, (r) => duplicate.POST(r, idCtx(boardId)), 201, {})).json()).board.id as string;
  await run("POST", `/api/boards/${boardId}/merge`, (r) => merge.POST(r, idCtx(boardId)), 200, { sourceIds: [dupId], deleteSources: false }, owner);
  for (const [p, id, h] of [["/api/boards/", boardId, boards.GET], ["/api/items/", itemId, itemRoute.GET], ["/api/saves/", a.id, saveRoute.GET], ["/api/makes/", makeId, makeRoute.GET]] as const) {
    expect(await ans(await h(req(p + id, owner, "GET", undefined, "other"), idCtx(id)))).toEqual(await ans(await h(req(p + "missing", owner, "GET", undefined, "other"), idCtx("missing"))));
  }
  await run("DELETE", "/api/saves", saved.DELETE, 200, { saveIds: [a.id] });
  await run("DELETE", `/api/makes/${makeId}`, (r) => makeRoute.DELETE(r, idCtx(makeId)), 200, undefined, owner);
  await run("DELETE", `/api/items/${itemId}`, (r) => itemRoute.DELETE(r, idCtx(itemId)), 200, undefined, owner);
  const shown = await (await run("DELETE", `/api/boards/${boardId}?preview=1`, (r) => boards.DELETE(r, idCtx(boardId)), 200, undefined, owner)).json();
  await run("DELETE", `/api/boards/${boardId}?digest=${shown.impact.digest}`, (r) => boards.DELETE(r, idCtx(boardId)), 200, undefined, owner);
});

it("enforces conversation operator/scope/busy/rename rules and shared fonts/media access", async () => {
  const [list, detail, fonts, media] = await Promise.all([import("@/app/api/agent/conversations/route"), import("@/app/api/agent/conversations/[id]/route"), import("@/app/api/fonts/route"), import("@/app/media/library/[...path]/route")]);
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId })), otherWs = new AgentStore(getStore({ workspaceId: "other", userId: ownerId })), otherUser = new AgentStore(getStore({ workspaceId: "personal", userId: memberId }));
  const c = mine.createConversation("canvas:main", "Hero pass"), fWs = otherWs.createConversation("canvas:main", "Other ws"), fUser = otherUser.createConversation("canvas:main", "Member");
  const Q = "?scope=canvas%3Amain", missing = `c_${"f".repeat(32)}`;
  expect([routePolicies["/api/agent/conversations/[id]"], remoteRouteDecisions["/api/agent/conversations/[id]"]!.split(" ").sort()]).toEqual([{ GET: "operator", PATCH: "operator", DELETE: "operator" }, ["DELETE", "GET", "PATCH"]]);

  const ok = await detail.PATCH(req(`/api/agent/conversations/${c.id}${Q}`, owner, "PATCH", { title: "  Hero,\n final " }), idCtx(c.id));
  expect([ok.status, await ok.json()]).toEqual([200, { conversation: { ...c, title: "Hero, final" } }]);
  for (const body of [{}, { title: 3 }, { title: "x".repeat(501) }, { title: "" }, { title: "   " }, { title: "\u200b\u202e\u0007" }, { title: "\u0085\u2066" }]) expect((await detail.PATCH(req(`/api/agent/conversations/${c.id}${Q}`, owner, "PATCH", body), idCtx(c.id))).status).toBe(400);
  expect((await (await detail.PATCH(req(`/api/agent/conversations/${c.id}${Q}`, owner, "PATCH", { title: "Pay\u202Eload\u200B <b>x</b>\u0000" }), idCtx(c.id))).json()).conversation.title).toBe("Payload <b>x</b>");
  for (const q of ["", "?scope=", "?scope=canvas%3A", "?scope=board%3Ax"]) {
    expect([(await detail.PATCH(req(`/api/agent/conversations/${c.id}${q}`, owner, "PATCH", { title: "X" }), idCtx(c.id))).status, (await detail.DELETE(req(`/api/agent/conversations/${c.id}${q}`, owner, "DELETE"), idCtx(c.id))).status, (await detail.GET(req(`/api/agent/conversations/${c.id}${q}`, owner), idCtx(c.id))).status], q).toEqual([400, 400, 400]);
  }
  const refusals: Record<string, { status: number; body: string }> = {};
  for (const [label, id, tok] of [["member", c.id, member], ["anon", c.id, undefined], ["otherWs", fWs.id, owner], ["otherUser", fUser.id, owner], ["missing", missing, owner], ["badId", "not-an-id", owner]] as const) {
    const p = await ans(await detail.PATCH(req(`/api/agent/conversations/${id}${Q}`, tok, "PATCH", { title: "Taken" }), idCtx(id)));
    expect(p, label).toEqual(await ans(await detail.DELETE(req(`/api/agent/conversations/${id}${Q}`, tok, "DELETE"), idCtx(id))));
    refusals[label] = p;
  }
  expect([refusals.otherWs, refusals.otherUser, refusals.member!.status]).toEqual([refusals.missing, refusals.missing, 403]);
  const otherCanvas = mine.createConversation("canvas:other-canvas", "Other");
  mine.appendMessage({ conversationId: otherCanvas.id, role: "user", text: "keep me" });
  for (const r of [await detail.GET(req(`/api/agent/conversations/${otherCanvas.id}${Q}`, owner), idCtx(otherCanvas.id)), await detail.PATCH(req(`/api/agent/conversations/${otherCanvas.id}${Q}`, owner, "PATCH", { title: "R" }), idCtx(otherCanvas.id)), await detail.DELETE(req(`/api/agent/conversations/${otherCanvas.id}${Q}`, owner, "DELETE"), idCtx(otherCanvas.id))]) expect(await ans(r)).toEqual(refusals.missing);
  const ownQ = "?scope=canvas%3Aother-canvas";
  expect([(await detail.GET(req(`/api/agent/conversations/${otherCanvas.id}${ownQ}`, owner), idCtx(otherCanvas.id))).status, (await detail.DELETE(req(`/api/agent/conversations/${otherCanvas.id}${ownQ}`, owner, "DELETE"), idCtx(otherCanvas.id))).status]).toEqual([200, 204]);

  const runs = [c.id, fUser.id, missing].map((conversationId, i) => ({ runId: `r_w1c_${i}`, scope: "canvas:main", conversationId }));
  for (const r of runs) agentGlobals().runs.set(r.runId, r as never);
  try {
    expect(await ans(await detail.PATCH(req(`/api/agent/conversations/${c.id}${Q}`, owner, "PATCH", { title: "Busy" }), idCtx(c.id)))).toEqual(await ans(await detail.DELETE(req(`/api/agent/conversations/${c.id}${Q}`, owner, "DELETE"), idCtx(c.id))));
    expect((await detail.PATCH(req(`/api/agent/conversations/${c.id}${Q}`, owner, "PATCH", { title: "Busy" }), idCtx(c.id))).status).toBe(409);
    for (const id of [fUser.id, missing]) expect([(await detail.PATCH(req(`/api/agent/conversations/${id}${Q}`, owner, "PATCH", { title: "X" }), idCtx(id))).status, (await detail.DELETE(req(`/api/agent/conversations/${id}${Q}`, owner, "DELETE"), idCtx(id))).status]).toEqual([404, 404]);
  } finally { for (const r of runs) agentGlobals().runs.delete(r.runId); }

  let push!: (s: string) => void;
  const slow = new NextRequest(`${AUTH_ORIGIN}/api/agent/conversations/${c.id}${Q}`, { method: "PATCH", headers: { host: new URL(AUTH_ORIGIN).host, cookie: `__Host-stash_session=${owner}`, [WORKSPACE_HEADER]: "personal", origin: AUTH_ORIGIN, "content-type": "application/json" }, body: new ReadableStream({ start: (ctl) => void (push = (s) => { ctl.enqueue(new TextEncoder().encode(s)); ctl.close(); }) }), duplex: "half" } as never);
  const pending = detail.PATCH(slow, idCtx(c.id));
  await new Promise((r) => setTimeout(r, 20));
  agentGlobals().runs.set("r_w1c_late", { runId: "r_w1c_late", scope: "canvas:main", conversationId: c.id } as never);
  try { push(JSON.stringify({ title: "Mid-run" })); expect((await pending).status).toBe(409); } finally { agentGlobals().runs.delete("r_w1c_late"); }

  for (let i = 0; i < 205; i++) mine.createConversation("canvas:main", `Thread ${i}`);
  expect((await (await list.GET(req(`/api/agent/conversations${Q}`, owner))).json()).conversations).toHaveLength(200);
  expect((await fonts.GET(req("/api/fonts", member))).status).toBe(200);
  writeFileSync(join(process.env.STASH_DATA_HOME!, "fixture.png"), Buffer.from([1, 2, 3]));
  const mp = { params: Promise.resolve({ path: ["fixture.png"] }) };
  expect([(await media.GET(req("/media/library/fixture.png", member), mp)).status, (await media.HEAD(req("/media/library/fixture.png", member, "HEAD"), mp)).status, (await media.GET(req("/media/library/fixture.png", member, "GET", undefined, "other"), mp)).status]).toEqual([200, 200, 403]);
});

it("authorizes render cancellation and fences site routes/tools in Google mode", async () => {
  const { clipGlobals, cancelRender, renderKey } = await import("@/maker/clip/server/jobs"), { cancelMotionRender } = await import("@/maker/motion/server/jobs");
  const ownerScope = { workspaceId: "personal", userId: ownerId }, memberScope = { workspaceId: "personal", userId: memberId }, otherScope = { workspaceId: "other", userId: ownerId };
  const running = clipGlobals().running, a = new AbortController(), b = new AbortController(), ak = renderKey(ownerScope, "fixture-a"), bk = renderKey(memberScope, "fixture-b");
  try {
    running.set(ak, { ...ownerScope, makeId: "fixture-a", abort: a, done: Promise.resolve() }); running.set(bk, { ...memberScope, makeId: "fixture-b", abort: b, done: Promise.resolve() });
    expect(cancelRender("fixture-a", otherScope)).toBe(false); expect(() => cancelRender("fixture-a", memberScope)).toThrow("forbidden");
    expect([a.signal.aborted, cancelMotionRender("fixture-b", memberScope), b.signal.aborted, cancelMotionRender("fixture-a", ownerScope), a.signal.aborted]).toEqual([false, true, true, true, true]);
    const c = new AbortController(); running.set(bk, { ...memberScope, makeId: "fixture-b", abort: c, done: Promise.resolve() });
    expect([cancelRender("fixture-b", ownerScope), c.signal.aborted]).toEqual([true, true]);
  } finally { running.delete(ak); running.delete(bk); }

  const canvasChat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "change hero" } as ChatRequest;
  const libraryChat = { scope: { type: "library" }, context: { surface: "library", itemIds: [], selectedNodeIds: [] }, message: "x" } as unknown as ChatRequest;
  for (const t of ["build_site", "edit_site", "rebuild_site_section", "read_site", "change_site"] as const) { expect(allowedTools(canvasChat).has(t)).toBe(false); expect(systemRules(canvasChat, false)).not.toContain(t); }
  expect(systemRules(canvasChat, false)).not.toMatch(/targeted changes|read again|truncated|siteSelection/);

  const MAKE = `m_${"d".repeat(32)}`, ctx = idCtx(MAKE);
  const [site, build, edit, section, change, dup, makeRoute] = await Promise.all([
    import("@/app/api/makes/[makeId]/site/route"), import("@/app/api/makes/[makeId]/site/build/route"), import("@/app/api/makes/[makeId]/site/edit/route"),
    import("@/app/api/makes/[makeId]/site/section/route"), import("@/app/api/makes/[makeId]/site/change/route"), import("@/app/api/makes/[makeId]/site/duplicate/route"), import("@/app/api/makes/[makeId]/route"),
  ]);
  for (const [p, v] of [["/api/makes/[makeId]/site", "GET"], ["/api/makes/[makeId]/site/build", "POST"], ["/api/makes/[makeId]/site/section", "POST"], ["/api/makes/[makeId]/site/edit", "POST"], ["/api/makes/[makeId]/site/change", "POST"], ["/api/makes/[makeId]/site/duplicate", "POST"]] as const) expect(routePolicies[p]![v]).toBe("fenced-6");
  for (const q of ["", "?view=read", "?view=read&page=index", "?view=read&page=index&section=%40header", "?view=bogus"]) expect((await site.GET(req(`/api/makes/${MAKE}/site${q}`, owner), ctx)).status).toBe(403);
  expect([
    (await build.POST(req(`/api/makes/${MAKE}/site/build`, owner, "POST", { source: "spec", spec: { title: "x", lang: "en", palette: [], fontItemIds: [], pages: [] }, expectRev: 1 }), ctx)).status,
    (await section.POST(req(`/api/makes/${MAKE}/site/section`, owner, "POST", { rev: 1, key: "hero", html: "<p>x</p>" }), ctx)).status,
    (await edit.POST(req(`/api/makes/${MAKE}/site/edit`, owner, "POST", { rev: 1, edits: [{ op: "text", page: "index", stashId: "s1", text: "x" }] }), ctx)).status,
    (await dup.POST(req(`/api/makes/${MAKE}/site/duplicate`, owner, "POST", {}), ctx)).status,
    (await makeRoute.GET(req(`/api/makes/${MAKE}`, owner), ctx)).status,
  ]).toEqual([403, 403, 403, 403, 404]);
  for (const op of [{ op: "remove_section", key: "hero" }, { op: "class", page: "index", stashId: "s1", add: ["text-6xl"] }, { op: "palette", colors: ["#123456"] }, { op: "fonts", itemIds: ["font_x"] }, { op: "media", page: "index", stashId: "s1", src: "stash:img_x" }]) {
    const res = await change.POST(req(`/api/makes/${MAKE}/site/change`, owner, "POST", { expectRev: 1, ops: [op] }), ctx);
    expect([res.status, (await res.json()).opIndex]).toEqual([403, null]);
  }
  vi.stubEnv("STASH_AUTH_MODE", "open");
  expect([allowedTools(canvasChat).has("read_site"), allowedTools(canvasChat).has("change_site"), allowedTools(libraryChat).has("read_site"), allowedTools(libraryChat).has("change_site")]).toEqual([true, true, false, false]);
  expect(systemRules(canvasChat, false)).toMatch(/call read_site on its frame first, then one change_site at the rev you read/);
});

it("isolates store media, multipart uploads, make outputs, symlinks, and web-references across workspaces", async () => {
  const dir = process.env.STASH_STORE_MEDIA!, db = getIdentityStore().db, path = `uploads/u_${"a".repeat(32)}.png`, otherOnly = `uploads/u_${"b".repeat(32)}.png`;
  for (const [w, bytes, name] of [["personal", "A", path], ["other", "BB", path], ["other", "CCC", otherOnly]]) {
    mkdirSync(join(dir, "workspaces", w!, "uploads"), { recursive: true }); writeFileSync(join(dir, "workspaces", w!, name!), bytes!);
    db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(w!, name!, name!, ownerId, "image", bytes!.length, "2026-12-08", "ready");
  }
  const readStore = (w: string, p: string, method = "GET", range?: string, tok = owner) => {
    const r = req(`/media/store/${p}`, tok, method, undefined, w); if (range) r.headers.set("range", range);
    return storeMedia[method as "GET" | "HEAD"](r, { params: Promise.resolve({ path: p.split("/") }) });
  };
  for (const [w, bytes] of [["personal", "A"], ["other", "BB"]]) { const res = await readStore(w!, path); expect([res.status, res.headers.get("cache-control"), await res.text()]).toEqual([200, "private, no-store", bytes]); }
  expect((await readStore("other", path, "GET", undefined, member)).status).toBe(403);
  for (const [method, range] of [["GET", undefined], ["HEAD", undefined], ["GET", "bytes=0-0"]]) {
    const f = await sig(await readStore("personal", otherOnly, method, range)), m = await sig(await readStore("personal", `uploads/u_${"c".repeat(32)}.png`, method, range));
    expect([f.status, f]).toEqual([404, m]);
  }
  const head = await readStore("other", path, "HEAD"), rangeRes = await readStore("other", path, "GET", "bytes=0-0");
  expect([head.status, head.headers.get("content-length"), await head.text(), rangeRes.status, await rangeRes.text()]).toEqual([200, "2", "", 206, "B"]);

  const [{ POST: uploadPost }, items, item] = await Promise.all([import("@/app/api/uploads/route"), import("@/app/api/items/route"), import("@/app/api/items/[id]/route")]);
  const doUpload = async (scope: string) => {
    const form = new FormData(); form.append("file", new Blob([PNG]), "fixture.png");
    const res = await uploadPost(new Request(`${AUTH_ORIGIN}/api/uploads`, { method: "POST", headers: { host: new URL(AUTH_ORIGIN).host, origin: AUTH_ORIGIN, cookie: `__Host-stash_session=${owner}`, [WORKSPACE_HEADER]: scope }, body: form }));
    expect(res.status).toBe(201); return (await res.json()).media;
  };
  const ua = await doUpload("personal"), ub = await doUpload("other"), payload = (media: unknown) => ({ kind: "image", title: "Synthetic", payload: { media, width: 1, height: 1 } });
  expect(await ans(await items.POST(req("/api/items", owner, "POST", payload(ub))))).toEqual(await ans(await items.POST(req("/api/items", owner, "POST", payload({ root: "store", path: `uploads/u_${"f".repeat(32)}.png` })))));
  const createdId = (await (await items.POST(req("/api/items", member, "POST", payload(ua)))).json()).item.id as string;
  expect([(await item.PATCH(req(`/api/items/${createdId}`, member, "PATCH", { title: "Updated" }), idCtx(createdId))).status, (await item.PATCH(req(`/api/items/${createdId}`, member, "PATCH", { payload: { media: ub, width: 1, height: 1 } }), idCtx(createdId))).status, (await item.DELETE(req(`/api/items/${createdId}`, owner, "DELETE"), idCtx(createdId))).status]).toEqual([200, 404, 200]);
  expect([db.prepare("SELECT path FROM uploads WHERE workspace_id='personal' AND path=?").get(ua.path), db.prepare("SELECT path FROM uploads WHERE workspace_id='other' AND path=?").get(ub.path)?.path]).toEqual([undefined, ub.path]);

  const aStore = getStore({ workspaceId: "personal", userId: ownerId }), bStore = getStore({ workspaceId: "other", userId: ownerId });
  aStore.registerCanvas("media-fixture", "F"); bStore.registerCanvas("media-fixture", "F");
  const ma = new MakeStore(aStore).ensure({ canvasId: "media-fixture", frameId: "frame", makeType: "ad", title: "A" }), mb = new MakeStore(bStore).ensure({ canvasId: "media-fixture", frameId: "frame", makeType: "ad", title: "B" });
  const mPath = `makes/${ma.id}/recorded.png`, unrec = `makes/${ma.id}/unrecorded.png`;
  for (const w of ["personal", "other"]) { mkdirSync(join(dir, "workspaces", w, "makes", ma.id), { recursive: true }); writeFileSync(join(dir, "workspaces", w, mPath), w); }
  new MakeStore(aStore).update(ma.id, {}, { bumpRev: true }); new MakeStore(aStore).addOutput(ma.id, { kind: "png", media: { root: "store", path: mPath }, width: 1, height: 1, bytes: 8 });
  writeFileSync(join(dir, "workspaces", "personal", unrec), "synthetic");
  expect([await (await readStore("personal", mPath)).text(), (await readStore("other", mPath)).status, (await readStore("personal", unrec)).status]).toEqual(["personal", 404, 404]);
  const makeRoute = await import("@/app/api/makes/[makeId]/route");
  expect([(await makeRoute.DELETE(req(`/api/makes/${ma.id}`, owner, "DELETE"), idCtx(ma.id))).status, existsSync(join(dir, "workspaces", "personal", mPath)), existsSync(join(dir, "workspaces", "other", mPath)), new MakeStore(bStore).get(mb.id) !== null]).toEqual([200, false, true, true]);

  const uName = `u_${"a".repeat(32)}.png`, missingSig = await sig(await readStore("personal", `uploads/u_${"d".repeat(32)}.png`));
  const readSeg = (url: string, segments: string[]) => storeMedia.GET(req(`/media/store/${url}`, owner), { params: Promise.resolve({ path: segments }) });
  for (const [enc, segs] of [[`..%2fuploads/${uName}`, ["../uploads", uName]], [`%2e%2e/uploads/${uName}`, ["..", "uploads", uName]], [`uploads%2f${uName}`, [`uploads/${uName}`]]] as const) expect(await sig(await readSeg(enc, [...segs])), enc).toEqual(missingSig);
  const outside = join(dir, "synthetic-fixture"), uploadsDir = join(dir, "workspaces", "personal", "uploads");
  mkdirSync(outside); writeFileSync(join(outside, uName), "linked"); rmSync(uploadsDir, { recursive: true }); symlinkSync(outside, uploadsDir, "dir");
  expect(await sig(await readSeg(`uploads/${uName}`, ["uploads", uName]))).toEqual(missingSig);

  const setId = `wr_${"a".repeat(16)}`;
  (await import("@/maker/web-refs/sets")).writeSet({ id: setId, source: "inspo", q: "fixture", used: "fixture", coverage: "none", createdAt: "2026-12-08T00:00:00.000Z", results: [] }, { workspaceId: "personal", userId: ownerId });
  const [wrSet, wrThumb, wrSave] = await Promise.all([import("@/app/api/web-references/[setId]/route"), import("@/app/api/web-references/[setId]/[index]/thumb/route"), import("@/app/api/web-references/[setId]/[index]/save/route")]);
  expect([(await wrSet.GET(req(`/api/web-references/${setId}`, owner), idCtx(setId))).status, (await wrSet.GET(req(`/api/web-references/${setId}`, member), idCtx(setId))).status, (await wrSet.GET(req(`/api/web-references/${setId}`, owner, "GET", undefined, "other"), idCtx(setId))).status]).toEqual([200, 404, 404]);
  for (const [m, suf, h] of [["GET", "thumb", wrThumb.GET], ["POST", "save", wrSave.POST]] as const) {
    const go = (id: string) => h(req(`/api/web-references/${id}/0/${suf}`, owner, m), { params: Promise.resolve({ setId: id, index: "0" }) });
    const miss = await sig(await go(`wr_${"f".repeat(16)}`));
    expect([miss.status, await sig(await go("bad%2fid"))], suf).toEqual([404, miss]);
  }
});
