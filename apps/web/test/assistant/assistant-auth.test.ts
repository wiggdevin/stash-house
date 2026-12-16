// @vitest-environment node
/**
 * Spec 3A1: who may call /api/assistant/* and the pairing that issues `shm_` tokens. Kind separation both ways, the
 * guard order (browser headers, remote host, google mode), limits, revoke and restart, telemetry, and that Connect
 * pairings keep their balances. No data home needed: these routes are exercised with a user store only.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";

const { getStore, createCredential, revokeCredential, PERSONAL_WORKSPACE_ID } = await import("@stash/data");
const { telemetry } = await import("@/agent-server/telemetry");
const guard = await import("@/assistant-server/guard");
const aStart = await import("@/app/api/assistant/pair/start/route");
const aPoll = await import("@/app/api/assistant/pair/poll/route");
const aDecide = await import("@/app/api/assistant/pair/decide/route");
const aCancel = await import("@/app/api/assistant/pair/cancel/route");
const aMe = await import("@/app/api/assistant/me/route");
const aMeRevoke = await import("@/app/api/assistant/me/revoke/route");
const aSearch = await import("@/app/api/assistant/search/route");
const aItem = await import("@/app/api/assistant/items/[id]/route");
const aBoards = await import("@/app/api/assistant/boards/route");
const aSaves = await import("@/app/api/assistant/saves/route");
const aTokens = await import("@/app/api/assistant/tokens/route");
const eMe = await import("@/app/api/ext/me/route");
const eBoards = await import("@/app/api/ext/boards/route");
const eSaves = await import("@/app/api/ext/saves/route");
const eRecent = await import("@/app/api/ext/saves/recent/route");
const ePoll = await import("@/app/api/ext/pair/poll/route");
const eDecide = await import("@/app/api/ext/pair/decide/route");
const eStart = await import("@/app/api/ext/pair/start/route");
const eTokens = await import("@/app/api/ext/tokens/route");

const base = "http://127.0.0.1:5590";
const EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm";
const ALL_ASSISTANT = ["library:read", "boards:read", "saves:create"];
const ALL_EXT = ["boards:read", "boards:create", "saves:create", "saves:read-own"];
const itemCtx = { params: Promise.resolve({ id: "nope" }) };

/** A request as the stdio server sends it: no Origin, Cookie or Sec-Fetch-Site. */
function cli(path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  return new Request(base + path, { method: init.method ?? (init.body === undefined ? "GET" : "POST"), headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
}
const page = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) });
const extReq = (path: string, token: string, method = "GET", body?: unknown) =>
  new Request(base + path, { method, headers: { "sec-fetch-site": "none", authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { origin: EXT_ORIGIN, "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });

const store = () => getStore(fixtureScope());
const assistantToken = (scopes = ALL_ASSISTANT, now?: Date) => createCredential(store(), { kind: "assistant", name: "Test client", scopes }, now);
const extToken = () => createCredential(store(), { kind: "extension", name: "Saver", browser: "chrome", scopes: ALL_EXT });

/** Every assistant data route with a call that would pass with the right token. */
const assistantCalls = (token: string): Array<[string, () => Promise<Response>]> => [
  ["me", () => aMe.GET(cli("/api/assistant/me", { token }))],
  ["me/revoke", () => aMeRevoke.POST(cli("/api/assistant/me/revoke", { token, method: "POST" }))],
  ["search", () => aSearch.GET(cli("/api/assistant/search?q=x", { token }))],
  ["items/[id]", () => aItem.GET(cli("/api/assistant/items/nope", { token }), itemCtx)],
  ["boards", () => aBoards.GET(cli("/api/assistant/boards", { token }))],
  ["saves", () => aSaves.POST(cli("/api/assistant/saves", { token, body: { url: "https://img.test/a.png" } }))],
];

beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open");
  guard.resetAssistantRateForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("kind separation", () => {
  it("an `shx_` Saver token gets 401 on every assistant data route; its twin `shm_` passes auth", async () => {
    const shx = extToken().token;
    const shm = assistantToken().token;
    for (const [name, call] of assistantCalls(shx)) expect((await call()).status, name).toBe(401);
    for (const [name, call] of assistantCalls(shm).filter(([n]) => n !== "me/revoke")) expect((await call()).status, name).not.toBe(401);
  });
  it("an `shm_` token gets 401 on every Saver route; its twin `shx_` passes", async () => {
    const shm = assistantToken().token;
    const shx = extToken().token;
    const calls = (t: string): Array<[string, () => Promise<Response>]> => [
      ["ext/me", () => eMe.GET(extReq("/api/ext/me", t))],
      ["ext/boards", () => eBoards.GET(extReq("/api/ext/boards", t))],
      ["ext/saves/recent", () => eRecent.GET(extReq("/api/ext/saves/recent", t))],
      ["ext/saves", () => eSaves.POST(extReq("/api/ext/saves", t, "POST", { pageUrl: "https://a.example/" }))],
    ];
    for (const [name, call] of calls(shm)) expect((await call()).status, name).toBe(401);
    expect((await eMe.GET(extReq("/api/ext/me", shx))).status).toBe(200);
  });
  it("a bearer that is not exactly `shm_` plus 43 characters → 401", async () => {
    const { token } = assistantToken();
    for (const bad of [token + "x", token.slice(0, -1), token.replace("shm_", "SHM_"), ` ${token}`]) {
      const res = await aMe.GET(new Request(base + "/api/assistant/me", { headers: { authorization: `Bearer ${bad}` } }));
      expect(res.status).toBe(401);
    }
    expect((await aMe.GET(cli("/api/assistant/me", { token }))).status).toBe(200);
  });
});

describe("pairing by kind", () => {
  const verifier = "v".repeat(20) + crypto.randomUUID();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  let clock = Date.now();
  beforeEach(() => {
    clock += 61_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
  });
  const start = async () => {
    const res = await aStart.POST(cli("/api/assistant/pair/start", { body: { clientName: "Test client", challenge } }));
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { pairId: string; userCode: string; approveUrl: string };
  };
  const poll = (pairId: string) => aPoll.POST(cli("/api/assistant/pair/poll", { body: { pairId, verifier } }));
  const decide = (pairId: string, approve: boolean, allowSaves = true) => aDecide.POST(page("/api/assistant/pair/decide", { pairId, approve, allowSaves }));

  it("start → approve on the page → an `shm_` token with the page's grants, once", async () => {
    const p = await start();
    expect(p.approveUrl).toBe(`${base}/connect-assistant?pair=${p.pairId}`);
    expect((await poll(p.pairId)).status).toBe(202);
    expect((await decide(p.pairId, true)).status).toBe(200);
    const res = await poll(p.pairId);
    expect(res.status).toBe(200);
    const got = await res.json();
    expect(got.token).toMatch(/^shm_[A-Za-z0-9_-]{43}$/);
    expect(got.scopes).toEqual(ALL_ASSISTANT);
    expect((await poll(p.pairId)).status).toBe(410);
    expect((await aMe.GET(cli("/api/assistant/me", { token: got.token }))).status).toBe(200);
  });
  it("the switch off gives no saves:create, and the saves route then says 403", async () => {
    const p = await start();
    await decide(p.pairId, true, false);
    const got = await (await poll(p.pairId)).json();
    expect(got.scopes).toEqual(["library:read", "boards:read"]);
    const res = await aSaves.POST(cli("/api/assistant/saves", { token: got.token, body: { url: "https://img.test/a.png" } }));
    expect(res.status).toBe(403);
  });
  it("poll input cannot add a scope or a kind (strict body)", async () => {
    const p = await start();
    await decide(p.pairId, true, false);
    for (const extra of [{ scopes: ALL_ASSISTANT }, { kind: "extension" }, { grants: ["saves:create"] }]) {
      const res = await aPoll.POST(cli("/api/assistant/pair/poll", { body: { pairId: p.pairId, verifier, ...extra } }));
      expect(res.status).toBe(400);
    }
    expect((await (await poll(p.pairId)).json()).scopes).toEqual(["library:read", "boards:read"]);
  });
  it("an assistant pair cannot be decided, polled or listed as a Saver pair, and the reverse", async () => {
    const p = await start();
    expect((await eDecide.POST(page("/api/ext/pair/decide", { pairId: p.pairId, approve: true }))).status).toBe(404);
    const ePollRes = await ePoll.POST(new Request(base + "/api/ext/pair/poll", { method: "POST", headers: { "content-type": "application/json", origin: EXT_ORIGIN, "sec-fetch-site": "none" }, body: JSON.stringify({ pairId: p.pairId, verifier }) }));
    expect(ePollRes.status).toBe(404);
    const extList = await (await eTokens.GET(new Request(base + "/api/ext/tokens", { headers: { "sec-fetch-site": "same-origin" } }))).json();
    expect(extList.pending.map((x: { pairId: string }) => x.pairId)).not.toContain(p.pairId);
    const aList = await (await aTokens.GET(new Request(base + "/api/assistant/tokens", { headers: { "sec-fetch-site": "same-origin" } }))).json();
    expect(aList.pending.map((x: { pairId: string }) => x.pairId)).toContain(p.pairId);
    expect((await poll(p.pairId)).status).toBe(202);

    const eRes = await eStart.POST(new Request(base + "/api/ext/pair/start", { method: "POST", headers: { "content-type": "application/json", origin: EXT_ORIGIN, "sec-fetch-site": "none" }, body: JSON.stringify({ clientName: "Stash House Saver", browser: "chrome", challenge }) }));
    expect(eRes.status).toBe(201);
    const e = await eRes.json();
    expect((await decide(e.pairId, true)).status).toBe(404);
    expect((await poll(e.pairId)).status).toBe(404);
    expect((await aCancel.POST(cli("/api/assistant/pair/cancel", { body: { pairId: e.pairId, verifier } }))).status).toBe(404);
    const aList2 = await (await aTokens.GET(new Request(base + "/api/assistant/tokens", { headers: { "sec-fetch-site": "same-origin" } }))).json();
    expect(aList2.pending.map((x: { pairId: string }) => x.pairId)).not.toContain(e.pairId);
  });
  it("only the app's own page may decide; the stdio client cannot approve itself", async () => {
    const p = await start();
    const bare = cli("/api/assistant/pair/decide", { body: { pairId: p.pairId, approve: true, allowSaves: true } });
    expect((await aDecide.POST(bare)).status).toBe(403);
    expect((await aDecide.POST(page("/api/assistant/pair/decide", { pairId: p.pairId, approve: true, allowSaves: true }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }))).status).toBe(403);
    expect((await poll(p.pairId)).status).toBe(202);
  });
});

describe("guard order", () => {
  it("Origin, Cookie or Sec-Fetch-Site → 403 even with a good token; the bare twin passes", async () => {
    const { token } = assistantToken();
    for (const h of [{ origin: base }, { cookie: "a=b" }, { "sec-fetch-site": "none" }] as Record<string, string>[]) {
      expect((await aMe.GET(cli("/api/assistant/me", { token, headers: h }))).status).toBe(403);
      expect((await aStart.POST(cli("/api/assistant/pair/start", { body: { clientName: "x", challenge: "a".repeat(43) }, headers: h }))).status).toBe(403);
    }
    expect((await aMe.GET(cli("/api/assistant/me", { token }))).status).toBe(200);
  });
  it("a Host that is not loopback → 403 at the guard; the remote open host is a reviewed denial", async () => {
    const { token } = assistantToken();
    const res = await aMe.GET(new Request("http://stash.example.ts.net/api/assistant/me", { headers: { authorization: `Bearer ${token}`, host: "stash.example.ts.net" } }));
    expect(res.status).toBe(403);
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://stash.example.ts.net");
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "stash.example.ts.net:8443");
    vi.stubEnv("STASH_WEB_PORT", "5590");
    vi.stubEnv("STASH_SYNC_URL", "ws://127.0.0.1:5591");
    const { remoteRouteAllowed } = await import("@/lib/auth/remote-routes");
    for (const [path, method] of [["/api/assistant/me", "GET"], ["/api/assistant/search", "GET"], ["/api/assistant/saves", "POST"], ["/api/assistant/pair/start", "POST"], ["/api/assistant/pair/decide", "POST"], ["/api/assistant/tokens", "GET"], ["/connect-assistant", "GET"]] as const)
      expect(remoteRouteAllowed(path, method), path).toBe(false);
  });
  it("google mode: the handler guard and the page guard answer 404", () => {
    vi.stubEnv("STASH_AUTH_MODE", "google");
    vi.stubEnv("STASH_PUBLIC_ORIGIN", "https://stash.example.com");
    vi.stubEnv("STASH_GOOGLE_CLIENT_ID", "id");
    vi.stubEnv("STASH_GOOGLE_CLIENT_SECRET", "secret");
    vi.stubEnv("STASH_OWNER_EMAIL", "owner@example.com");
    vi.stubEnv("STASH_WEB_PORT", "5590");
    vi.stubEnv("STASH_SYNC_URL", "ws://127.0.0.1:5591");
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", "wss://stash.example.com/sync");
    expect(guard.rejectNonAssistantCaller(cli("/api/assistant/me"))?.status).toBe(404);
    return import("@/assistant-server/page-guard").then(({ rejectNotAssistantPage }) => expect(rejectNotAssistantPage(page("/api/assistant/pair/decide", {}))?.status).toBe(404));
  });
  it("google mode: the proxy refuses a bearer without a session, and a signed-in owner still cannot reach the routes", async () => {
    const dir = mkdtempSync(join(dirname(process.env.STASH_DB!), "google-"));
    mkdirSync(join(dir, "library"));
    writeFileSync(join(dir, "library/library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
    const origin = "https://fixture.test";
    for (const [k, v] of Object.entries({ STASH_AUTH_MODE: "google", STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"), STASH_DATA_HOME: join(dir, "library"), STASH_PUBLIC_ORIGIN: origin, STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture", STASH_OWNER_EMAIL: "fixture@example.test", STASH_WEB_PORT: "5590", STASH_SYNC_URL: "ws://127.0.0.1:5591", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5591" })) vi.stubEnv(k, v);
    const { proxy } = await import("@/proxy");
    const { NextRequest } = await import("next/server");
    const { getIdentityStore, signInGoogle } = await import("@stash/data");
    const bearer = "shm_" + "A".repeat(43);
    for (const path of ["/api/assistant/me", "/api/assistant/search?q=x", "/api/assistant/pair/start", "/connect-assistant"]) {
      const res = proxy(new NextRequest(origin + path, { headers: { host: "fixture.test", authorization: `Bearer ${bearer}` } }));
      expect(res.status, path).toBe(path === "/connect-assistant" ? 303 : 401); // a page goes to sign-in; an API is refused
      expect(res.headers.get("x-middleware-next"), path).toBeNull();
    }
    const session = signInGoogle(getIdentityStore(), "fixture", "fixture@example.test", "fixture@example.test", null)!;
    // A signed-in owner, through the plain path and the workspace path: fenced-5 → 403, never the handler.
    for (const path of ["/api/assistant/me", "/w/personal/api/assistant/me", "/w/personal/api/assistant/pair/start"]) {
      const signed = new NextRequest(origin + path, { method: path.endsWith("start") ? "POST" : "GET", headers: { host: "fixture.test", origin, cookie: `__Host-stash_session=${session}` } });
      expect(proxy(signed).status, path).toBe(403);
    }
  });
});

describe("limits, revoke and restart", () => {
  it("the 61st call in a minute → 429 with the reset time", async () => {
    const { token } = assistantToken();
    for (let i = 0; i < 60; i++) expect((await aMe.GET(cli("/api/assistant/me", { token }))).status).toBe(200);
    const res = await aMe.GET(cli("/api/assistant/me", { token }));
    expect(res.status).toBe(429);
    expect(Date.parse((await res.json()).resetAt)).toBeGreaterThan(Date.now());
  });
  it("the 2,001st call in a day → 429", async () => {
    const { credential, token } = assistantToken();
    const { countAssistantCall } = await import("@stash/data");
    for (let i = 0; i < 2000; i++) countAssistantCall(store(), credential.id, 100_000);
    const res = await aMe.GET(cli("/api/assistant/me", { token }));
    expect(res.status).toBe(429);
    expect((await res.json()).error).toContain("2000 calls a day");
  });
  it("me reports scopes, what is left, expiry, the save switch and the version", async () => {
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const { token } = assistantToken();
    const body = await (await aMe.GET(cli("/api/assistant/me", { token }))).json();
    expect(body).toMatchObject({ scopes: ALL_ASSISTANT, callsLeft: 1999, savesLeft: 200, savingOn: true, version: 1 });
    expect(JSON.stringify(body)).not.toContain(token);
  });
  it("me/revoke, then a restart (fresh modules and rate state): still 401", async () => {
    const { token } = assistantToken();
    expect((await aMeRevoke.POST(cli("/api/assistant/me/revoke", { token, method: "POST" }))).status).toBe(200);
    expect((await aMe.GET(cli("/api/assistant/me", { token }))).status).toBe(401);
    vi.resetModules();
    const fresh = await import("@/app/api/assistant/me/route");
    (await import("@/assistant-server/guard")).resetAssistantRateForTests();
    expect((await fresh.GET(cli("/api/assistant/me", { token }))).status).toBe(401);
  });
  it("a token from before a restart still works after it", async () => {
    const { token } = assistantToken();
    vi.resetModules();
    const fresh = await import("@/app/api/assistant/me/route");
    expect((await fresh.GET(cli("/api/assistant/me", { token }))).status).toBe(200);
  });
  it("an owner revoke from the page refuses the next call", async () => {
    const { credential, token } = assistantToken();
    const rev = await import("@/app/api/assistant/tokens/[id]/revoke/route");
    const res = await rev.POST(page(`/api/assistant/tokens/${credential.id}/revoke`, {}), { params: Promise.resolve({ id: credential.id }) });
    expect(res.status).toBe(200);
    expect((await aMe.GET(cli("/api/assistant/me", { token }))).status).toBe(401);
    revokeCredential(store(), credential.id);
  });
});

describe("telemetry", () => {
  it("one row per call with the tool name, no argument text and no token", async () => {
    const { credential, token } = assistantToken();
    await aSearch.GET(cli("/api/assistant/search?q=secretquery", { token }));
    await aBoards.GET(cli("/api/assistant/boards", { token }));
    const rows = telemetry(PERSONAL_WORKSPACE_ID).list({ door: "assistant", limit: 500 }).filter((r) => r.scope === credential.id);
    expect(rows.filter((r) => r.kind === "tool").map((r) => r.tool).sort()).toEqual(["list_boards", "search_library"]);
    const text = JSON.stringify(rows);
    expect(text).not.toContain("secretquery");
    expect(text).not.toContain(token);
  });
});

describe("Connect pairings are unchanged by assistant calls", () => {
  it("a Connect pairing's call, view and site-build balances are equal before and after 20 assistant calls", async () => {
    vi.stubEnv("STASH_ENABLE_BYOA", "1");
    vi.stubEnv("STASH_WEB_PORT", "5590");
    const broker = await import("@/agent-server/connect/broker");
    const connect = await import("@/app/api/agent/connect/route");
    broker.resetBrokerForTests();
    const curl = "http://127.0.0.1:5590/api/agent/connect";
    const cookie = connect.GET(new Request(curl)).headers.get("set-cookie")!.split(";")[0]!;
    const made = await (await connect.POST(new Request(curl, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ action: "create", name: "Agent", kind: "mcp", scope: { type: "canvas", canvasId: "main" }, seeImages: true }) }))).json();
    const conn = () => broker.authenticate(new Request(curl, { headers: { authorization: `Bearer ${made.token}` } }), "mcp");
    const before = JSON.stringify(broker.lifetime(conn()));
    const { token } = assistantToken();
    for (let i = 0; i < 20; i++) expect((await aMe.GET(cli("/api/assistant/me", { token }))).status).toBe(200);
    expect(JSON.stringify(broker.lifetime(conn()))).toBe(before);
    broker.resetBrokerForTests();
  });
});
