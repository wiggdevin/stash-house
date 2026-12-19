// @vitest-environment node
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { openPlaceProblem, readRemoteOpen } from "@stash/schema";
import { proxy } from "@/proxy";
import { pagePolicies, pathPolicy, routePolicies } from "@/lib/auth/route-policy";
import { enforcePolicy } from "@/lib/auth/route-boundary";
import { remoteRouteAllowed } from "@/lib/auth/remote-routes";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { rejectForeignCaller } from "@/library/server/http";
import { ownOrigin } from "@/library/server/export/errors";
import { serverSyncUrl } from "@/agent-server/canvas-peer";
import { settleJobs } from "@/agent-server/state";
import { runBody } from "@/agent-ui/run-body";
import { DEFAULT_EXT_ID } from "@/ext-server/guard";
import { POST as createBoard } from "@/app/api/boards/route";
import { POST as grant } from "@/app/api/canvases/[canvasId]/sync-grant/route";
import { POST as pairStart } from "@/app/api/ext/pair/start/route";
import { POST as pairPoll } from "@/app/api/ext/pair/poll/route";
import { POST as pairDecide } from "@/app/api/ext/pair/decide/route";
import { GET as byoa } from "@/app/api/agent/connect/route";
import { GET as googleStart } from "@/app/api/auth/google/start/route";
import { GET as saverMe } from "@/app/api/ext/me/route";
import { POST as chat } from "@/app/api/agent/chat/route";
import { POST as generate } from "@/app/api/generate/route";
import { POST as estimate } from "@/app/api/generate/estimate/route";
import { fixtureScope } from "../fixture-store";

const host = "team-host.example:5692", origin = `https://${host}`, privateOrigin = "http://127.0.0.1:5694";
const runner = vi.hoisted(() => vi.fn(async function* (..._args: unknown[]) { yield { type: "text", text: "fixture" }; }));
vi.mock("@/agent-server/runner", async (orig) => ({ ...(await orig<object>()), runChat: runner }));

beforeEach(() => {
  for (const [k, v] of Object.entries({ STASH_AUTH_MODE: "open", STASH_OPEN_REMOTE_ORIGIN: origin, STASH_OPEN_REMOTE_SYNC_HOST: "team-host.example:5693", STASH_WEB_PORT: "5694", STASH_SYNC_URL: "ws://127.0.0.1:9" })) vi.stubEnv(k, v);
});
afterEach(() => vi.unstubAllEnvs());

const req = (path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) =>
  new NextRequest(privateOrigin + path, { method, headers: { host, origin, "sec-fetch-site": "same-origin", "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

it("admits configured origin, rejects unset remote hosts, validates startup config, and blocks invalid writes", async () => {
  expect([proxy(req("/")).status, rejectForeignCaller(req("/api/items")), requestStoreScope(req("/")).role]).toEqual([200, null, "owner"]);
  expect((await createBoard(req("/api/boards", "POST", {}, { title: "Remote board" }))).status).toBe(201);
  expect(requestStoreScope(req("/api/items"))).toEqual(requestStoreScope(req("/api/items", "GET", { host: "127.0.0.1:5694", origin: privateOrigin })));
  const r = req("/api/items"); r.headers.delete("origin");
  expect([proxy(r).status, rejectForeignCaller(r)]).toEqual([200, null]);
  r.headers.set("sec-fetch-site", "cross-site");
  expect(proxy(r).status).toBe(403);

  for (const h of [{ origin: "https://foreign.example" }, { host: "foreign.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }] as Record<string, string>[]) {
    const w = req("/api/boards", "POST", h, { title: "Denied" });
    expect([proxy(w).status, (await createBoard(w)).status]).toEqual([403, 403]);
  }
  const noOrigin = req("/api/boards", "POST", {}, { title: "Denied" }); noOrigin.headers.delete("origin");
  expect([proxy(noOrigin).status, (await createBoard(noOrigin)).status]).toEqual([403, 403]);

  vi.stubEnv("STASH_AUTH_MODE", "google");
  expect(() => readAuthConfig()).toThrow(/STASH_OPEN_REMOTE.*open/);
  vi.stubEnv("STASH_AUTH_MODE", "open");
  for (const v of ["http://team-host.example", "https://team-host.example/path", "https://*.example", "https://127.0.0.1", "https://127.1", "https://127.0.0.2", "https://[::1]", "https://localhost", "https://a.localhost", "https://team-host.example/", "https://team-host.example?x=1"]) {
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", v); expect(() => readAuthConfig(), v).toThrow(/STASH_OPEN_REMOTE_ORIGIN/);
  }
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", origin);
  for (const v of ["http://team-host.example", "team-host.example/path", "*.example", "localhost:5693", "127.0.0.1:5693", "[::1]:5693", "team-host.example:0", "team-host.example:65536"]) {
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", v); expect(() => readAuthConfig(), v).toThrow(/STASH_OPEN_REMOTE_SYNC_HOST/);
  }
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", undefined); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", undefined);
  const concrete = (p: string) => p.replace(/\[\[?[^\]]+\]\]?/g, "fixture");
  for (const p of Object.keys(pagePolicies)) expect(proxy(req(concrete(p))).status, p).toBe(403);
  for (const [p, ms] of Object.entries(routePolicies)) for (const m of Object.keys(ms)) expect(proxy(req(concrete(p), m)).status, `${p} ${m}`).toBe(403);
  expect(rejectForeignCaller(req("/api/items"))?.status).toBe(403);
  expect(() => requestStoreScope(req("/"))).toThrow(/forbidden/);
});

it("handles canvas grant, closed operator routes, callback/export origins, sync URL, framing, and unlisted routes", async () => {
  fixtureScope("remote");
  const ctx = { params: Promise.resolve({ canvasId: "remote" }) };
  expect((await grant(req("/api/canvases/remote/sync-grant", "POST"), ctx)).status).toBe(200);
  for (const h of ["origin", "host"]) { const bad = req("/api/canvases/remote/sync-grant", "POST"); bad.headers.delete(h); expect((await grant(bad, ctx)).status).toBe(403); }

  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  for (const p of ["/connect-agents", "/api/agent/connect", "/api/auth/google/start", "/auth/account", "/api/agent/view", "/api/inspo/components", "/api/web-references/search"]) expect(proxy(req(p)).status, p).toBe(403);
  expect([byoa(req("/api/agent/connect")).status, (await googleStart(req("/api/auth/google/start"))).status]).toEqual([403, 404]);

  const chatRes = await chat(new NextRequest(`${origin}/api/agent/chat`, { method: "POST", headers: { host, origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ scope: { type: "library" }, message: "hello", context: { surface: "library" } }) }));
  expect(chatRes.status).toBe(200); await chatRes.text();
  expect(runner.mock.calls.at(-1)?.[2]).toMatchObject({ apiBase: privateOrigin });
  expect(ownOrigin(new Request(`${origin}/api/makes/fixture/export`, { headers: { host, origin } }))).toBe(privateOrigin);

  const syncEnv = { STASH_AUTH_MODE: "open", STASH_OPEN_REMOTE_ORIGIN: origin, NEXT_PUBLIC_STASH_SYNC_URL: "wss://team-host.example:5693" };
  expect(() => serverSyncUrl(syncEnv)).toThrow(/loopback sync URL required/);
  expect(serverSyncUrl({ ...syncEnv, STASH_SYNC_URL: "ws://127.0.0.1:5695" })).toBe("ws://127.0.0.1:5695");

  const opaque = { origin: "null", "sec-fetch-site": "cross-site" };
  expect([proxy(req("/makes/site/m_fixture/1/index.html", "GET", opaque)).status, proxy(req("/api/items", "GET", opaque)).status, proxy(req("/makes/site/m_fixture/1/index.html", "POST", opaque)).status]).toEqual([200, 403, 403]);
  for (const p of ["/", "/canvas/fixture", "/b/fixture"]) {
    const res = proxy(req(p));
    expect([res.status, res.headers.get("content-security-policy"), res.headers.get("x-frame-options")]).toEqual([200, "frame-ancestors 'self'", "SAMEORIGIN"]);
  }
  const saver = proxy(req("/connect-extension"));
  expect([saver.headers.get("content-security-policy"), saver.headers.get("x-frame-options"), proxy(req("/makes/site/m_fixture/1/index.html")).headers.has("content-security-policy")]).toEqual(["frame-ancestors 'none'", "DENY", false]);
  expect([remoteRouteAllowed("/api/new-route", "GET"), remoteRouteAllowed("/api/boards", "PUT"), remoteRouteAllowed("/api/boards", "POST"), remoteRouteAllowed("/api/boards/fixture", "GET"), remoteRouteAllowed("/api/boards/future", "GET", true)]).toEqual([false, false, true, true, false]);
  expect(() => enforcePolicy(req("/api/boards/future"), "shared", "/api/boards/future", "GET")).toThrow(/forbidden/);
});

it("handles remote Saver pairing and shared daily generation cap across local and remote clients", async () => {
  const verifier = "x".repeat(43), challenge = createHash("sha256").update(verifier).digest("base64url");
  const ext = { origin: `chrome-extension://${DEFAULT_EXT_ID}`, "sec-fetch-site": "none" }, body = { clientName: "Saver", browser: "chrome", challenge };
  const missing = req("/api/ext/pair/start", "POST", ext, body); missing.headers.delete("origin");
  expect((await pairStart(missing)).status).toBe(403);
  for (const h of [{ origin: `chrome-extension://${"a".repeat(32)}` }, { cookie: "fixture=value" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) expect((await pairStart(req("/api/ext/pair/start", "POST", { ...ext, ...h }, body))).status).toBe(403);
  const start = req("/api/ext/pair/start", "POST", ext, body);
  expect(proxy(start).status).toBe(200);
  const res = await pairStart(start);
  expect(res.status).toBe(201);
  const { pairId, approveUrl } = await res.json();
  expect(approveUrl).toBe(`${origin}/connect-extension`);
  const poll = (v: string) => pairPoll(req("/api/ext/pair/poll", "POST", ext, { pairId, verifier: v }));
  expect([(await poll(verifier)).status, (await poll("z".repeat(43))).status, (await pairDecide(req("/api/ext/pair/decide", "POST", ext, { pairId, approve: true }))).status, (await pairDecide(req("/api/ext/pair/decide", "POST", {}, { pairId, approve: true }))).status]).toEqual([202, 403, 403, 200]);
  const collected = await poll(verifier);
  expect(collected.status).toBe(200);
  const getMe = req("/api/ext/me", "GET", { "sec-fetch-site": "none", authorization: `Bearer ${(await collected.json()).token}` }); getMe.headers.delete("origin");
  expect((await saverMe(getMe)).status).toBe(200);
  getMe.headers.set("cookie", "fixture=value");
  expect([(await saverMe(getMe)).status, (await poll(verifier)).status]).toEqual([403, 410]);

  vi.stubEnv("STASH_GEN_DAILY_CAP", "2"); vi.stubEnv("STASH_MOCK_GEN_CREDITS", "1");
  const local = { host: "127.0.0.1:5694", origin: privateOrigin }, input = { mode: "generate" as const, prompt: "synthetic test image", sources: [] };
  const est = async (h: Record<string, string>) => { const r = await estimate(req("/api/generate/estimate", "POST", h, input)); expect(r.status).toBe(200); return (await r.json()).estimate; };
  expect((await generate(req("/api/generate", "POST", local, runBody(input, await est(local))))).status).toBe(202);
  await settleJobs();
  const remotePrice = await est({});
  expect([remotePrice.spentToday, (await generate(req("/api/generate", "POST", {}, runBody(input, remotePrice)))).status]).toEqual([1, 202]);
  await settleJobs();
  const blocked = await generate(req("/api/generate", "POST", local, runBody(input, await est(local))));
  expect([blocked.status, (await blocked.json()).code]).toEqual([402, "cap_exceeded"]);
});

it.each([true, false])("proxy evidence never grants local authority (configured=%s)", (configured) => {
  if (!configured) { vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", undefined); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", undefined); }
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  const localHost = "127.0.0.1:5694";
  for (const h of [{ "x-forwarded-proto": "https" }, { "x-forwarded-for": "192.0.2.10" }, { "x-forwarded-host": host }, { "tailscale-headers-info": "fixture" }] as Record<string, string>[]) {
    for (const [p, m] of [["/api/agent/connect", "GET"], ["/connect-agents", "GET"], ["/api/agent/view", "POST"], ["/api/boards", "POST"], ["/api/auth/google/start", "GET"]] as const) {
      const r = req(p, m, { host: localHost, ...h }); r.headers.delete("origin");
      expect([proxy(r).status, rejectForeignCaller(r)?.status]).toEqual([403, 403]);
      expect(() => enforcePolicy(r, pathPolicy(p, m), p, m)).toThrow(/forbidden/);
      expect(() => requestStoreScope(r)).toThrow(/forbidden/);
    }
  }
  const local = req("/api/boards", "GET", { host: localHost, origin: privateOrigin, "x-forwarded-proto": "http", "x-forwarded-for": "127.0.0.1", "x-forwarded-host": localHost });
  expect([proxy(local).status, rejectForeignCaller(local)]).toEqual([200, null]);
  if (configured) {
    const remote = req("/api/boards", "GET", { "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.10", "x-forwarded-host": host });
    expect([proxy(remote).status, requestStoreScope(remote).role]).toEqual([200, "owner"]);
  }
});

it("retains Google renderer origin and rejects noncanonical Host/Origin", () => {
  for (const [badHost, badOrigin] of [
    ["TEAM-HOST.example:5692", origin], ["team-host.example.:5692", origin], ["team-host.example:443", origin], ["user@team-host.example:5692", origin],
    ["lookalike-team-host.example:5692", origin], ["team-host.example.other:5692", origin], [host, `http://${host}`], [host, "null"], [host, `${origin}/`], [host, "https://TEAM-HOST.example:5692"],
  ] as const) expect(openPlaceProblem(readRemoteOpen("open", process.env), { headers: new Headers({ host: badHost, origin: badOrigin }), method: "POST" }, "http")).not.toBeNull();
  for (const [k, v] of Object.entries({ STASH_OPEN_REMOTE_ORIGIN: undefined, STASH_OPEN_REMOTE_SYNC_HOST: undefined, STASH_AUTH_MODE: "google", STASH_WEB_PORT: "5694", STASH_SYNC_URL: "ws://127.0.0.1:5695", NEXT_PUBLIC_STASH_SYNC_URL: "wss://fixture.example", STASH_PUBLIC_ORIGIN: "https://fixture.example", STASH_OWNER_EMAIL: "owner@example.test", STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture" })) vi.stubEnv(k, v);
  expect([ownOrigin(new Request("https://fixture.example/api/makes/fixture/export")), ownOrigin(new Request("https://fixture.example/api/makes/fixture/save"))]).toEqual(["https://fixture.example", "https://fixture.example"]);
});
