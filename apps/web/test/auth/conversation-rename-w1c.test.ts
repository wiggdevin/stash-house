/**
 * W1-C: PATCH /api/agent/conversations/:id (rename) gets exactly the checks DELETE has: auth mode, policy "operator",
 * the caller's workspace and actor, the id shape, and 409 busy while a run works in the thread. Google mode, as slice3a.test.ts sets it up.
 * Fix batch 1: PATCH and DELETE also take the expected scope and refuse a thread of another canvas (brief C3).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentStore, acceptInvitation, createInvitation, getIdentityStore, getStore, provisionWorkspace, readAuthSession, signInGoogle } from "@stash/data";
import { agentGlobals } from "@/agent-server/state";
import { remoteRouteDecisions } from "@/lib/auth/remote-routes";
import { routePolicies } from "@/lib/auth/route-policy";

const origin = "https://scope.fixture.test";
const ownerEmail = "owner@example.test";
let owner: string, member: string, ownerId: string, memberId: string;
function req(path: string, token?: string, method = "GET", body?: unknown, scope = "personal") {
  return new NextRequest(origin + path, {
    method,
    headers: {
      host: new URL(origin).host,
      ...(token ? { cookie: "__Host-stash_session=" + token } : {}),
      ...(scope ? { "x-stash-workspace": scope } : {}),
      ...(method === "GET" ? {} : { origin, "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
/** The scope the dock sends with every history call (fix batch 1, BLOCK 4). */
const Q = "?scope=canvas%3Amain";
const answer = async (r: Response) => ({ status: r.status, body: await r.text() });

beforeEach(() => {
  const parent = resolve("../../.tmp/data-w1c-rename");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "route-test-"));
  mkdirSync(join(dir, "library"));
  writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-10", boards: [], items: [] }));
  for (const [key, value] of Object.entries({
    STASH_DATA_HOME: join(dir, "library"), STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"),
    STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin, STASH_OWNER_EMAIL: ownerEmail,
    STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only",
  })) vi.stubEnv(key, value);
  const store = getIdentityStore();
  owner = signInGoogle(store, "fixture-owner", ownerEmail, ownerEmail, null)!;
  const session = readAuthSession(store, owner)!;
  ownerId = session.userId;
  const invitation = createInvitation(store, session, "personal", "member@example.test")!;
  member = signInGoogle(store, "fixture-member", "member@example.test", ownerEmail, null)!;
  const actor = readAuthSession(store, member)!;
  memberId = actor.userId;
  expect(acceptInvitation(store, actor, invitation.token)).toBe(true);
  expect(provisionWorkspace(store, ownerId, "other", "Other")).toBe(true);
});
afterEach(() => vi.unstubAllEnvs());

it("lets the owner rename a conversation of this workspace and returns it", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  expect(typeof detail.PATCH).toBe("function");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const c = mine.createConversation("canvas:main", "Hero pass");
  const res = await detail.PATCH(req("/api/agent/conversations/" + c.id + Q, owner, "PATCH", { title: "  Hero,\n final " }), ctx(c.id));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ conversation: { ...c, title: "Hero, final" } });
  expect(mine.getConversation(c.id)!.title).toBe("Hero, final");
  // A body that is not {title: string} is bad input, and changes nothing.
  for (const body of [{}, { title: 3 }, { title: "x".repeat(501) }]) {
    expect((await detail.PATCH(req("/api/agent/conversations/" + c.id + Q, owner, "PATCH", body), ctx(c.id))).status).toBe(400);
  }
  expect(mine.getConversation(c.id)!.title).toBe("Hero, final");
});

it("refuses a rename with the same answers as a delete", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const otherWorkspace = new AgentStore(getStore({ workspaceId: "other", userId: ownerId }));
  const otherUser = new AgentStore(getStore({ workspaceId: "personal", userId: memberId }));
  const own = mine.createConversation("canvas:main", "Owner thread");
  const foreignWs = otherWorkspace.createConversation("canvas:main", "Other workspace thread");
  const foreignUser = otherUser.createConversation("canvas:main", "Member thread");
  const missing = `c_${"f".repeat(32)}`;
  const cases: [label: string, id: string, token: string | undefined, scope: string][] = [
    ["member (not an operator)", own.id, member, "personal"],
    ["signed out", own.id, undefined, "personal"],
    ["other workspace's thread", foreignWs.id, owner, "personal"],
    ["other user's thread", foreignUser.id, owner, "personal"],
    ["missing id", missing, owner, "personal"],
    ["malformed id", "not-an-id", owner, "personal"],
  ];
  const refusals: Record<string, { status: number; body: string }> = {};
  for (const [label, id, token, scope] of cases) {
    // PATCH first: a refused DELETE changes nothing, so DELETE afterwards sees the same state.
    const patch = await answer(await detail.PATCH(req("/api/agent/conversations/" + id + Q, token, "PATCH", { title: "Taken" }, scope), ctx(id)));
    const del = await answer(await detail.DELETE(req("/api/agent/conversations/" + id + Q, token, "DELETE", undefined, scope), ctx(id)));
    expect({ label, ...patch }).toEqual({ label, ...del });
    expect(patch.status, label).toBeGreaterThanOrEqual(400);
    refusals[label] = patch;
  }
  // A thread of another workspace or user answers exactly like a missing one (no existence leak).
  expect(refusals["other workspace's thread"]).toEqual(refusals["missing id"]);
  expect(refusals["other user's thread"]).toEqual(refusals["missing id"]);
  expect(refusals["member (not an operator)"]!.status).toBe(403);
  // Nothing was renamed.
  expect(mine.getConversation(own.id)!.title).toBe("Owner thread");
  expect(otherWorkspace.getConversation(foreignWs.id)!.title).toBe("Other workspace thread");
  expect(otherUser.getConversation(foreignUser.id)!.title).toBe("Member thread");
});

it("refuses a rename with DELETE's 409 busy answer while a run works in the thread", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const c = mine.createConversation("canvas:main", "Running thread");
  const runId = "r_w1c_busy";
  agentGlobals().runs.set(runId, { runId, scope: "canvas:main", conversationId: c.id } as never);
  try {
    const patch = await answer(await detail.PATCH(req("/api/agent/conversations/" + c.id + Q, owner, "PATCH", { title: "Taken" }), ctx(c.id)));
    const del = await answer(await detail.DELETE(req("/api/agent/conversations/" + c.id + Q, owner, "DELETE"), ctx(c.id)));
    expect(patch.status).toBe(409);
    expect(patch).toEqual(del);
    expect(mine.getConversation(c.id)!.title).toBe("Running thread");
  } finally {
    agentGlobals().runs.delete(runId);
  }
});

it("refuses a thread of another canvas on GET, PATCH and DELETE with the plain 404, and changes nothing (brief C3)", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const created = mine.createConversation("canvas:other-canvas", "Other canvas A");
  mine.appendMessage({ conversationId: created.id, role: "user", text: "keep me" });
  // Read back after the message: appending bumps updatedAt, so the row compared at the end is this one.
  const a = mine.getConversation(created.id)!;
  const missing = `c_${"f".repeat(32)}`;
  const notFound = await answer(await detail.DELETE(req("/api/agent/conversations/" + missing + Q, owner, "DELETE"), ctx(missing)));
  expect(notFound.status).toBe(404);
  expect(await answer(await detail.PATCH(req("/api/agent/conversations/" + a.id + Q, owner, "PATCH", { title: "Renamed" }), ctx(a.id)))).toEqual(notFound);
  expect(await answer(await detail.DELETE(req("/api/agent/conversations/" + a.id + Q, owner, "DELETE"), ctx(a.id)))).toEqual(notFound);
  expect(await answer(await detail.GET(req("/api/agent/conversations/" + a.id + Q, owner), ctx(a.id)))).toEqual(notFound);
  expect(mine.getConversation(a.id)).toEqual(a);
  expect(mine.listMessages(a.id).map((m) => m.text)).toEqual(["keep me"]);
  // The row's own scope is accepted; GET without a scope is refused like PATCH and DELETE (fix batch 2, B4).
  const own = "?scope=canvas%3Aother-canvas";
  expect((await detail.GET(req("/api/agent/conversations/" + a.id + own, owner), ctx(a.id))).status).toBe(200);
  expect((await detail.GET(req("/api/agent/conversations/" + a.id, owner), ctx(a.id))).status).toBe(400);
  expect((await detail.PATCH(req("/api/agent/conversations/" + a.id + own, owner, "PATCH", { title: "Renamed" }), ctx(a.id))).status).toBe(200);
  expect((await detail.DELETE(req("/api/agent/conversations/" + a.id + own, owner, "DELETE"), ctx(a.id))).status).toBe(204);
});

it("asks GET, PATCH and DELETE for a valid scope (400 like the list)", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const c = mine.createConversation("canvas:main", "Scoped");
  for (const q of ["", "?scope=", "?scope=canvas%3A", "?scope=board%3Ax"]) {
    expect((await detail.PATCH(req("/api/agent/conversations/" + c.id + q, owner, "PATCH", { title: "X" }), ctx(c.id))).status, q).toBe(400);
    expect((await detail.DELETE(req("/api/agent/conversations/" + c.id + q, owner, "DELETE"), ctx(c.id))).status, q).toBe(400);
    expect((await detail.GET(req("/api/agent/conversations/" + c.id + q, owner), ctx(c.id))).status, q).toBe(400);
  }
  expect(mine.getConversation(c.id)!.title).toBe("Scoped");
});

it("answers the plain 404, not 409, for a busy thread that is foreign, unknown or of another canvas (WARN 1)", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  const otherUser = new AgentStore(getStore({ workspaceId: "personal", userId: memberId }));
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const foreign = otherUser.createConversation("canvas:main", "Member thread");
  const elsewhere = mine.createConversation("canvas:other-canvas", "Other canvas");
  const missing = `c_${"e".repeat(32)}`;
  const runs = [foreign.id, elsewhere.id, missing].map((conversationId, i) => ({ runId: `r_w1c_${i}`, scope: "canvas:main", conversationId }));
  for (const r of runs) agentGlobals().runs.set(r.runId, r as never);
  try {
    for (const id of [foreign.id, elsewhere.id, missing]) {
      expect((await detail.PATCH(req("/api/agent/conversations/" + id + Q, owner, "PATCH", { title: "Taken" }), ctx(id))).status, id).toBe(404);
      expect((await detail.DELETE(req("/api/agent/conversations/" + id + Q, owner, "DELETE"), ctx(id))).status, id).toBe(404);
    }
  } finally {
    for (const r of runs) agentGlobals().runs.delete(r.runId);
  }
});

it("checks busy after the body is read: a run that starts while PATCH reads its body still gets 409 (WARN 1)", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const c = mine.createConversation("canvas:main", "Slow body");
  let push!: (s: string) => void;
  const body = new ReadableStream<Uint8Array>({ start: (ctl) => void (push = (s) => (ctl.enqueue(new TextEncoder().encode(s)), ctl.close())) });
  const slow = new NextRequest(origin + "/api/agent/conversations/" + c.id + Q, {
    method: "PATCH",
    headers: { host: new URL(origin).host, cookie: "__Host-stash_session=" + owner, "x-stash-workspace": "personal", origin, "content-type": "application/json" },
    body,
    duplex: "half",
  } as never);
  const pending = detail.PATCH(slow, ctx(c.id));
  await new Promise((r) => setTimeout(r, 20));
  agentGlobals().runs.set("r_w1c_late", { runId: "r_w1c_late", scope: "canvas:main", conversationId: c.id } as never);
  try {
    push(JSON.stringify({ title: "Renamed mid-run" }));
    expect((await pending).status).toBe(409);
    expect(mine.getConversation(c.id)!.title).toBe("Slow body");
  } finally {
    agentGlobals().runs.delete("r_w1c_late");
  }
});

it("refuses a title that is blank once cleaned (400) and strips control, zero-width and bidi characters (NIT 1)", async () => {
  const detail = await import("@/app/api/agent/conversations/[id]/route");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  const c = mine.createConversation("canvas:main", "Titled");
  for (const title of ["", "   ", "\u200b\u202e\u0007", "\u0085\u2066"]) {
    expect((await detail.PATCH(req("/api/agent/conversations/" + c.id + Q, owner, "PATCH", { title }), ctx(c.id))).status, JSON.stringify(title)).toBe(400);
  }
  expect(mine.getConversation(c.id)!.title).toBe("Titled");
  const res = await detail.PATCH(req("/api/agent/conversations/" + c.id + Q, owner, "PATCH", { title: "Pay\u202Eload\u200B <b>x</b>\u0000" }), ctx(c.id));
  expect(((await res.json()) as { conversation: { title: string } }).conversation.title).toBe("Payload <b>x</b>");
});

it("lists up to 200 threads of the scope, so an older remembered thread is still found (WARN 2)", async () => {
  const list = await import("@/app/api/agent/conversations/route");
  const mine = new AgentStore(getStore({ workspaceId: "personal", userId: ownerId }));
  for (let i = 0; i < 205; i++) mine.createConversation("canvas:main", `Thread ${i}`);
  const res = await list.GET(req("/api/agent/conversations" + Q, owner));
  expect(((await res.json()) as { conversations: unknown[] }).conversations).toHaveLength(200);
});

it("is in the route inventories with the policy and remote decision of DELETE", () => {
  expect(routePolicies["/api/agent/conversations/[id]"]).toEqual({ GET: "operator", PATCH: "operator", DELETE: "operator" });
  expect(remoteRouteDecisions["/api/agent/conversations/[id]"]!.split(" ").sort()).toEqual(["DELETE", "GET", "PATCH"]);
});
