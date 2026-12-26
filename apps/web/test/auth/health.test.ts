// @vitest-environment node
import { existsSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as health from "@/app/api/health/route";
import { GET as items } from "@/app/api/items/route";
import { proxy } from "@/proxy";
// @ts-expect-error plain ESM tool without types
import { checkConfig, probe } from "../../../../tools/switch/core.mjs";
// @ts-expect-error plain ESM tool without types
import { testConfig } from "../../../../tools/switch/test-config.mjs";
import { AUTH_ORIGIN, googleReq, setupGoogleWorkspace } from "./harness";

const LOCAL = "127.0.0.1:5540", PATH = "/api/health", METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
let dir: string, owner: string, member: string, servers: Server[] = [];
beforeEach(() => { ({ dir, owner, member } = setupGoogleWorkspace("data-health")); });
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true });
});

const signInOff = () => { vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined); };
const local = (path = PATH, method = "GET", headers: Record<string, string> = {}) => new NextRequest(`http://${LOCAL}${path}`, { method, headers: { host: LOCAL, ...headers } });
const passed = (res: Response) => res.headers.has("x-middleware-next") || res.headers.has("x-middleware-rewrite");
const removeDb = (name: string) => { for (const s of ["", "-wal", "-shm"]) rmSync(join(dir, name + s), { force: true }); };

/** The app as the switch tool meets it: each request goes through the real proxy, then to the real route. "/" is a stand-in page. */
async function serve(): Promise<{ base: string; ask: () => Promise<{ ok: boolean; health: number; root: number; items: number }> }> {
  const listen = async (server: Server) => { servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done)); return (server.address() as AddressInfo).port; };
  const app = async (req: NextRequest): Promise<Response> => {
    const gate = proxy(req), to = new URL(gate.headers.get("x-middleware-rewrite") ?? req.url).pathname;
    if (!passed(gate)) return gate;
    return to === PATH ? health.GET(req) : to === "/api/items" ? items(req) : new Response("page", { status: to === "/" ? 200 : 404 });
  };
  const webPort = await listen(createHttpServer(async (q, s) => {
    // Next adds these to every request, so the check has to accept them.
    const added = { "x-forwarded-for": q.socket.remoteAddress!, "x-forwarded-host": q.headers.host!, "x-forwarded-port": String(webPort), "x-forwarded-proto": "http" };
    const res = await app(new NextRequest(`http://${q.headers.host}${q.url}`, { method: q.method, headers: { ...added, ...(q.headers as Record<string, string>) } }));
    s.writeHead(res.status, { ...Object.fromEntries(res.headers), connection: "close" }); s.end(Buffer.from(await res.arrayBuffer()));
  }));
  const syncPort = await listen(createServer((s) => s.end()));
  vi.stubEnv("HOME", dir); // the operator's own release pair is not read
  const cfg = checkConfig({ ...testConfig(dir), webPort, syncPort });
  return { base: `http://127.0.0.1:${webPort}`, ask: () => probe(cfg, { probeGapMs: 0 }, 1) };
}

describe("the switch probe against a running server", () => {
  it("passes with sign-in on and with sign-in off", async () => {
    const { ask } = await serve();
    expect(await ask()).toMatchObject({ ok: true, health: 200, root: 403, items: 403 });
    signInOff();
    expect(await ask()).toMatchObject({ ok: true, health: 200, root: 200, items: 200 });
  });

  it.each([["on", () => {}], ["off", signInOff]])("fails with sign-in %s when a database cannot open or the marker is gone", async (_mode, setMode) => {
    setMode();
    for (const harm of [() => removeDb("stash.db"), () => removeDb("canvas.db"), () => rmSync(join(dir, "store/workspaces/.stash-store-layout"))]) {
      const { ask } = await serve();
      expect(await ask()).toMatchObject({ ok: true, health: 200 });
      harm();
      expect(await ask()).toMatchObject({ ok: false, health: 503 });
      rmSync(dir, { recursive: true, force: true });
      ({ dir } = setupGoogleWorkspace("data-health")); setMode();
    }
  });

  it("says only the state", async () => {
    const { base } = await serve(), read = async () => { const r = await fetch(base + PATH); return [r.status, r.headers.get("content-type"), r.headers.get("cache-control"), await r.text()]; };
    const headers = async () => [...(await health.GET(local())).headers.keys()].sort();
    expect(await read()).toEqual([200, "application/json", "private, no-store", '{"ready":true}']);
    expect(await headers()).toEqual(["cache-control", "content-type"]);
    removeDb("stash.db");
    expect(await read()).toEqual([503, "application/json", "private, no-store", '{"ready":false}']);
    expect(await headers()).toEqual(["cache-control", "content-type"]);
    expect(existsSync(join(dir, "stash.db"))).toBe(false);
  });
});

describe("with sign-in on, a loopback host", () => {
  it("opens GET /api/health and leads nowhere else", () => {
    for (const host of [LOCAL, "localhost:5540", "[::1]:5540"]) {
      const res = proxy(local(PATH, "GET", { host }));
      expect([res.status, new URL(res.headers.get("x-middleware-rewrite")!).pathname, res.headers.get("cache-control")], host).toEqual([200, PATH, "private, no-store"]);
    }
  });

  // The URL parser resolves dot segments, encoded ones too, before the proxy runs: these are the health path itself.
  it.each(["/api/./health", "/api/%2e/health", "/api/%2E/health", "/api/items/../health", "/api/x/%2e%2e/health", "/api/x/.%2E/health"])("takes %s as the health path, under the same rule", async (path) => {
    const rewrite = (res: Response) => res.headers.get("x-middleware-rewrite");
    expect(rewrite(proxy(local(path)))).toBe(rewrite(proxy(local())));
    expect(await (await health.GET(local(path))).json()).toEqual({ ready: true });
    for (const refused of [...METHODS.filter((m) => m !== "GET").map((m) => local(path, m)), local(path, "GET", { host: "elsewhere.example" })]) expect([proxy(refused).status, passed(proxy(refused))]).toEqual([403, false]);
  });

  it.each([
    "/", "/api/items", "/api/items?limit=1", "/api/boards", "/api/auth/google/start", "/auth/sign-in", "/_next/static/chunks/a.js", "/media/store/uploads/a.png", "/w/personal", "/api/w/personal/items", "/api/w/personal/health",
    "/api", "/api/health/", "/api/health//", "//api/health", "/api//health", "/api/health/x", "/api/healthy", "/api/Health", "/API/health", "/api/health.json", "/_next/data/x/api/health.json", "/health", "/w/personal/api/health",
    "/api/%68ealth", "/%61pi/health", "/api%2Fhealth", "/api%2fhealth", "/api/health%2F", "/api/health%2f..%2fitems", "/api/health%00", "/api/health%20", "/api/health%3F", "/api/%2568ealth", "/api/health/..%2fitems", "/api/health/../items", "/api/health/%2e%2e/items", "/api/health;/../items",
    "/api/health?x=1", "/api/health?ready=true",
  ])("refuses %s", (path) => {
    for (const method of METHODS) { const res = proxy(local(path, method)); expect([res.status, passed(res)], method).toEqual([403, false]); }
  });

  it("refuses every other method", () => {
    for (const method of METHODS.filter((m) => m !== "GET")) { const res = proxy(local(PATH, method)); expect([res.status, passed(res)], method).toEqual([403, false]); }
  });

  it.each<[string, Record<string, string>]>([
    ["another host", { host: "elsewhere.example" }], ["a host that starts like loopback", { host: "127.0.0.1.elsewhere.example" }], ["a host behind a user name", { host: "127.0.0.1@elsewhere.example" }], ["an empty host", { host: "" }],
    ["a forwarded client", { "x-forwarded-for": "192.0.2.10" }], ["a forwarded host", { "x-forwarded-host": new URL(AUTH_ORIGIN).host }], ["forwarded https", { "x-forwarded-proto": "https" }], ["a tailnet header", { "tailscale-user-login": "fixture" }], ["a Forwarded header", { forwarded: "for=192.0.2.10" }],
    ["a prefetch header", { "x-middleware-prefetch": "1" }], ["an RSC header", { rsc: "1" }],
    ["another site's page", { origin: "https://elsewhere.example" }], ["a cross-site request", { "sec-fetch-site": "cross-site" }],
  ])("refuses the health path with %s", async (_name, headers) => {
    const res = proxy(local(PATH, "GET", headers));
    expect([res.status, passed(res)]).toEqual([403, false]);
    expect((await health.GET(local(PATH, "GET", headers))).status).toBe(403);
  });

  it("refuses the health path without a Host, and to an agent run", () => {
    const bare = local(); bare.headers.delete("host");
    for (const req of [bare, local(PATH, "GET", { "x-stash-agent-run": "fixture" }), local(PATH, "GET", { "x-stash-agent-credential": "fixture" })]) expect([proxy(req).status, passed(proxy(req))]).toEqual([403, false]);
  });
});

describe.each([["on", () => {}], ["off", signInOff]])("the route itself, with sign-in %s", (_mode, setMode) => {
  it("answers only GET at its own address, and is never a stored answer", async () => {
    setMode();
    expect(health.dynamic).toBe("force-dynamic");
    expect((await health.GET(local())).status).toBe(200);
    // Next runs GET for HEAD, and hides a ".rsc" ending and a data address from the proxy: the route sees them.
    for (const req of [local(PATH, "HEAD"), local("/api/health.rsc"), local("/_next/data/x/api/health.json"), local("/api/health/"), local("/api/health?x=1")]) {
      const res = await health.GET(req);
      expect([res.status, await res.json()], `${req.method} ${req.url}`).toEqual([403, { error: "forbidden" }]);
    }
  });
});

describe("with sign-in on, the public host", () => {
  it("opens the health route to nobody, a signed-in owner included", async () => {
    for (const [who, token] of [["stranger", undefined], ["member", member], ["owner", owner]] as const) for (const method of METHODS) for (const path of [PATH, "/api/w/personal/health"]) {
      const res = proxy(googleReq(path, token, method));
      expect([res.status, passed(res)], `${who} ${method} ${path}`).toEqual([token ? 403 : 401, false]);
    }
    // The route holds on its own too, should a request ever get past the proxy.
    const direct = async (token?: string) => [(await health.GET(googleReq(PATH, token))).status, (await health.OPTIONS(googleReq(PATH, token, "OPTIONS"))).status];
    expect([await direct(), await direct(member), await direct(owner)]).toEqual([[401, 401], [403, 403], [403, 403]]);
  });
});

it("with sign-in off, answers this machine and not the remote host", async () => {
  signInOff();
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", AUTH_ORIGIN);
  expect([passed(proxy(local())), (await health.GET(local())).status]).toEqual([true, 200]);
  const remote = () => new NextRequest(AUTH_ORIGIN + PATH, { headers: { host: new URL(AUTH_ORIGIN).host, origin: AUTH_ORIGIN } });
  expect([proxy(remote()).status, (await health.GET(remote())).status]).toEqual([403, 403]);
});
