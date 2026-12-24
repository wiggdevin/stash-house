// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";

const { getStore, createCredential, revokeCredential, PERSONAL_WORKSPACE_ID, countAssistantCall } = await import("@stash/data");
const { telemetry } = await import("@/agent-server/telemetry");
const guard = await import("@/assistant-server/guard");
const [aStart, aPoll, aDecide, aCancel, aMe, aMeRevoke, aSearch, aItem, aBoards, aSaves, aTokens, aRevoke, eMe, eBoards, eSaves, eRecent, ePoll, eDecide, eStart, eTokens] = await Promise.all([
  import("@/app/api/assistant/pair/start/route"), import("@/app/api/assistant/pair/poll/route"), import("@/app/api/assistant/pair/decide/route"),
  import("@/app/api/assistant/pair/cancel/route"), import("@/app/api/assistant/me/route"), import("@/app/api/assistant/me/revoke/route"),
  import("@/app/api/assistant/search/route"), import("@/app/api/assistant/items/[id]/route"), import("@/app/api/assistant/boards/route"),
  import("@/app/api/assistant/saves/route"), import("@/app/api/assistant/tokens/route"), import("@/app/api/assistant/tokens/[id]/revoke/route"),
  import("@/app/api/ext/me/route"), import("@/app/api/ext/boards/route"), import("@/app/api/ext/saves/route"),
  import("@/app/api/ext/saves/recent/route"), import("@/app/api/ext/pair/poll/route"), import("@/app/api/ext/pair/decide/route"),
  import("@/app/api/ext/pair/start/route"), import("@/app/api/ext/tokens/route"),
]);

const base = "http://127.0.0.1:5590", EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm";
const ALL_ASSISTANT = ["library:read", "boards:read", "saves:create"], ALL_EXT = ["boards:read", "boards:create", "saves:create", "saves:read-own"];
const cli = (path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
  const headers: Record<string, string> = { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  return new Request(base + path, { method: init.method ?? (init.body === undefined ? "GET" : "POST"), headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
};
const page = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) });
const extReq = (path: string, token: string, method = "GET", body?: unknown) => new Request(base + path, { method, headers: { "sec-fetch-site": "none", authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { origin: EXT_ORIGIN, "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const store = () => getStore(fixtureScope());
const assistantToken = (scopes = ALL_ASSISTANT, now?: Date) => createCredential(store(), { kind: "assistant", name: "Test client", scopes }, now);
const extToken = () => createCredential(store(), { kind: "extension", name: "Saver", browser: "chrome", scopes: ALL_EXT });

beforeEach(() => { vi.stubEnv("STASH_AUTH_MODE", "open"); guard.resetAssistantRateForTests(); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("kind separation, bearer format, and pairing", () => {
  it("separates shm_ and shx_ across routes and enforces exact bearer format", async () => {
    const shx = extToken().token, shm = assistantToken().token, itemCtx = { params: Promise.resolve({ id: "nope" }) };
    const aCalls = (t: string): [string, () => Promise<Response>][] => [
      ["me", () => aMe.GET(cli("/api/assistant/me", { token: t }))], ["me/revoke", () => aMeRevoke.POST(cli("/api/assistant/me/revoke", { token: t, method: "POST" }))],
      ["search", () => aSearch.GET(cli("/api/assistant/search?q=x", { token: t }))], ["items/[id]", () => aItem.GET(cli("/api/assistant/items/nope", { token: t }), itemCtx)],
      ["boards", () => aBoards.GET(cli("/api/assistant/boards", { token: t }))], ["saves", () => aSaves.POST(cli("/api/assistant/saves", { token: t, body: { url: "https://img.test/a.png" } }))],
    ];
    for (const [n, c] of aCalls(shx)) expect((await c()).status, n).toBe(401);
    for (const [n, c] of aCalls(shm).filter(([x]) => x !== "me/revoke")) expect((await c()).status, n).not.toBe(401);
    for (const fn of [() => eMe.GET(extReq("/api/ext/me", shm)), () => eBoards.GET(extReq("/api/ext/boards", shm)), () => eRecent.GET(extReq("/api/ext/saves/recent", shm)), () => eSaves.POST(extReq("/api/ext/saves", shm, "POST", { pageUrl: "https://a.example/" }))]) expect((await fn()).status).toBe(401);
    expect((await eMe.GET(extReq("/api/ext/me", shx))).status).toBe(200);
    for (const bad of [shm + "x", shm.slice(0, -1), shm.replace("shm_", "SHM_"), ` ${shm}`]) expect((await aMe.GET(new Request(base + "/api/assistant/me", { headers: { authorization: `Bearer ${bad}` } }))).status).toBe(401);
    expect((await aMe.GET(cli("/api/assistant/me", { token: shm }))).status).toBe(200);
  });

  const verifier = "v".repeat(20) + crypto.randomUUID(), challenge = createHash("sha256").update(verifier).digest("base64url");
  let clock = Date.now();
  it("handles approve/collect, optional saves scope, strict poll, page guard, and kind isolation", async () => {
    clock += 61_000; vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(clock);
    const start = async () => { const r = await aStart.POST(cli("/api/assistant/pair/start", { body: { clientName: "Test client", challenge } })); expect(r.status).toBe(201); return (await r.json()) as { pairId: string; approveUrl: string }; };
    const poll = (pairId: string) => aPoll.POST(cli("/api/assistant/pair/poll", { body: { pairId, verifier } }));
    const decide = (pairId: string, approve: boolean, allowSaves = true) => aDecide.POST(page("/api/assistant/pair/decide", { pairId, approve, allowSaves }));
    const p1 = await start();
    expect([p1.approveUrl, (await poll(p1.pairId)).status, (await aDecide.POST(cli("/api/assistant/pair/decide", { body: { pairId: p1.pairId, approve: true, allowSaves: true } }))).status, (await aDecide.POST(page("/api/assistant/pair/decide", { pairId: p1.pairId, approve: true, allowSaves: true }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }))).status, (await decide(p1.pairId, true)).status]).toEqual([`${base}/connect-assistant?pair=${p1.pairId}`, 202, 403, 403, 200]);
    const got1 = await (await poll(p1.pairId)).json();
    expect([got1.token.startsWith("shm_"), got1.scopes, (await poll(p1.pairId)).status, (await aMe.GET(cli("/api/assistant/me", { token: got1.token }))).status]).toEqual([true, ALL_ASSISTANT, 410, 200]);

    const p2 = await start(); await decide(p2.pairId, true, false);
    for (const extra of [{ scopes: ALL_ASSISTANT }, { kind: "extension" }, { grants: ["saves:create"] }]) expect((await aPoll.POST(cli("/api/assistant/pair/poll", { body: { pairId: p2.pairId, verifier, ...extra } }))).status).toBe(400);
    const got2 = await (await poll(p2.pairId)).json();
    expect([got2.scopes, (await aSaves.POST(cli("/api/assistant/saves", { token: got2.token, body: { url: "https://img.test/a.png" } }))).status]).toEqual([["library:read", "boards:read"], 403]);

    const p3 = await start();
    expect([(await eDecide.POST(page("/api/ext/pair/decide", { pairId: p3.pairId, approve: true }))).status, (await ePoll.POST(new Request(base + "/api/ext/pair/poll", { method: "POST", headers: { "content-type": "application/json", origin: EXT_ORIGIN, "sec-fetch-site": "none" }, body: JSON.stringify({ pairId: p3.pairId, verifier }) }))).status]).toEqual([404, 404]);
    const extList = await (await eTokens.GET(new Request(base + "/api/ext/tokens", { headers: { "sec-fetch-site": "same-origin" } }))).json();
    const aList = await (await aTokens.GET(new Request(base + "/api/assistant/tokens", { headers: { "sec-fetch-site": "same-origin" } }))).json();
    expect([extList.pending.some((x: { pairId: string }) => x.pairId === p3.pairId), aList.pending.some((x: { pairId: string }) => x.pairId === p3.pairId)]).toEqual([false, true]);
    const e = await (await eStart.POST(new Request(base + "/api/ext/pair/start", { method: "POST", headers: { "content-type": "application/json", origin: EXT_ORIGIN, "sec-fetch-site": "none" }, body: JSON.stringify({ clientName: "Saver", browser: "chrome", challenge }) }))).json();
    expect([(await decide(e.pairId, true)).status, (await poll(e.pairId)).status, (await aCancel.POST(cli("/api/assistant/pair/cancel", { body: { pairId: e.pairId, verifier } }))).status]).toEqual([404, 404, 404]);
  });
});

describe("guard order, limits, revoke, telemetry, and Connect isolation", () => {
  it("refuses browser headers, remote hosts, and google mode; enforces limits, revoke, telemetry, and Connect isolation", async () => {
    const { token } = assistantToken();
    for (const h of [{ origin: base }, { cookie: "a=b" }, { "sec-fetch-site": "none" }] as Record<string, string>[]) {
      expect([(await aMe.GET(cli("/api/assistant/me", { token, headers: h }))).status, (await aStart.POST(cli("/api/assistant/pair/start", { body: { clientName: "x", challenge: "a".repeat(43) }, headers: h }))).status]).toEqual([403, 403]);
    }
    expect((await aMe.GET(new Request("http://stash.example.ts.net/api/assistant/me", { headers: { authorization: `Bearer ${token}`, host: "stash.example.ts.net" } }))).status).toBe(403);
    const { remoteRouteAllowed } = await import("@/lib/auth/remote-routes");
    for (const [p, m] of [["/api/assistant/me", "GET"], ["/api/assistant/search", "GET"], ["/api/assistant/saves", "POST"], ["/api/assistant/pair/start", "POST"], ["/api/assistant/pair/decide", "POST"], ["/api/assistant/tokens", "GET"], ["/connect-assistant", "GET"]] as const) expect(remoteRouteAllowed(p, m), p).toBe(false);

    const m = assistantToken();
    for (let i = 0; i < 60; i++) expect((await aMe.GET(cli("/api/assistant/me", { token: m.token }))).status).toBe(200);
    const r61 = await aMe.GET(cli("/api/assistant/me", { token: m.token }));
    expect([r61.status, Date.parse((await r61.json()).resetAt) > Date.now()]).toEqual([429, true]);
    const d = assistantToken();
    for (let i = 0; i < 2000; i++) countAssistantCall(store(), d.credential.id, 100_000);
    const rDay = await aMe.GET(cli("/api/assistant/me", { token: d.token }));
    expect([rDay.status, (await rDay.json()).error.includes("2000 calls a day")]).toEqual([429, true]);

    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const info = assistantToken(), meBody = await (await aMe.GET(cli("/api/assistant/me", { token: info.token }))).json();
    expect(meBody).toMatchObject({ scopes: ALL_ASSISTANT, callsLeft: 1999, savesLeft: 200, savingOn: true, version: 1 });
    expect(JSON.stringify(meBody)).not.toContain(info.token);
    await aSearch.GET(cli("/api/assistant/search?q=secretquery", { token: info.token }));
    await aBoards.GET(cli("/api/assistant/boards", { token: info.token }));
    const rows = telemetry(PERSONAL_WORKSPACE_ID).list({ door: "assistant", limit: 500 }).filter((r) => r.scope === info.credential.id);
    expect([rows.filter((r) => r.kind === "tool").map((r) => r.tool).sort(), new RegExp(`secretquery|${info.token}`).test(JSON.stringify(rows))]).toEqual([["get_library_access", "list_boards", "search_library"], false]);

    vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_WEB_PORT", "5590");
    const broker = await import("@/agent-server/connect/broker"), connect = await import("@/app/api/agent/connect/route");
    broker.resetBrokerForTests();
    const curl = "http://127.0.0.1:5590/api/agent/connect", cookie = connect.GET(new Request(curl)).headers.get("set-cookie")!.split(";")[0]!;
    const made = await (await connect.POST(new Request(curl, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ action: "create", name: "Agent", kind: "mcp", scope: { type: "canvas", canvasId: "main" }, seeImages: true }) }))).json();
    const conn = () => broker.authenticate(new Request(curl, { headers: { authorization: `Bearer ${made.token}` } }), "mcp"), before = JSON.stringify(broker.lifetime(conn()));
    for (let i = 0; i < 20; i++) expect((await aMe.GET(cli("/api/assistant/me", { token: info.token }))).status).toBe(200);
    expect(JSON.stringify(broker.lifetime(conn()))).toBe(before);
    broker.resetBrokerForTests();

    const own = assistantToken();
    expect([(await aRevoke.POST(page(`/api/assistant/tokens/${own.credential.id}/revoke`, {}), { params: Promise.resolve({ id: own.credential.id }) })).status, (await aMe.GET(cli("/api/assistant/me", { token: own.token }))).status]).toEqual([200, 401]);
    revokeCredential(store(), own.credential.id);
    const keep = assistantToken(), rev = assistantToken();
    expect((await aMeRevoke.POST(cli("/api/assistant/me/revoke", { token: rev.token, method: "POST" }))).status).toBe(200);
    vi.resetModules();
    const fresh = await import("@/app/api/assistant/me/route");
    (await import("@/assistant-server/guard")).resetAssistantRateForTests();
    expect([(await fresh.GET(cli("/api/assistant/me", { token: rev.token }))).status, (await fresh.GET(cli("/api/assistant/me", { token: keep.token }))).status]).toEqual([401, 200]);

    const dir = mkdtempSync(join(dirname(process.env.STASH_DB!), "google-"));
    mkdirSync(join(dir, "library")); writeFileSync(join(dir, "library/library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
    const origin = "https://fixture.test";
    for (const [k, v] of Object.entries({ STASH_AUTH_MODE: "google", STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"), STASH_DATA_HOME: join(dir, "library"), STASH_PUBLIC_ORIGIN: origin, STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture", STASH_OWNER_EMAIL: "fixture@example.test", STASH_WEB_PORT: "5590", STASH_SYNC_URL: "ws://127.0.0.1:5591", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5591" })) vi.stubEnv(k, v);
    expect([guard.rejectNonAssistantCaller(cli("/api/assistant/me"))?.status, (await import("@/assistant-server/page-guard")).rejectNotAssistantPage(page("/api/assistant/pair/decide", {}))?.status]).toEqual([404, 404]);
    const [{ proxy }, { NextRequest }, { getIdentityStore, signInGoogle }] = await Promise.all([import("@/proxy"), import("next/server"), import("@stash/data")]);
    const bearer = "shm_" + "A".repeat(43);
    for (const p of ["/api/assistant/me", "/api/assistant/search?q=x", "/api/assistant/pair/start", "/connect-assistant"]) {
      const r = proxy(new NextRequest(origin + p, { headers: { host: "fixture.test", authorization: `Bearer ${bearer}` } }));
      expect([r.status, r.headers.get("x-middleware-next")], p).toEqual([p === "/connect-assistant" ? 303 : 401, null]);
    }
    const session = signInGoogle(getIdentityStore(), "fixture", "fixture@example.test", "fixture@example.test", null)!;
    for (const p of ["/api/assistant/me", "/w/personal/api/assistant/me", "/w/personal/api/assistant/pair/start"]) {
      expect(proxy(new NextRequest(origin + p, { method: p.endsWith("start") ? "POST" : "GET", headers: { host: "fixture.test", origin, cookie: `__Host-stash_session=${session}` } })).status, p).toBe(403);
    }
  }, 20_000); // Loads many routes and makes about 100 calls. A slow CI runner passes 5 s.
});
