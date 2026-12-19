// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { pathPolicy } from "@/lib/auth/route-policy";
import { remoteRouteAllowed } from "@/lib/auth/remote-routes";
import { readTelemetryConfig } from "@/lib/telemetry/config";
import { forwardIngest, INGEST_BODY_MAX, INGEST_CONCURRENCY, INGEST_READ_MS, INGEST_RESPONSE_MAX, ingestEndpoint, readBounded } from "@/lib/telemetry/ingest";
import { GET, OPTIONS, POST } from "@/app/ingest/[...path]/route";

const KEY = "phc_testtoken_0123456789", remoteHost = "stash.example.test:5731", remoteOrigin = "https://" + remoteHost, loop = "http://127.0.0.1:5720";
const seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
let mode: "ok" | "redirect" | "html" | "big" | "empty" | "error-page" = "ok", upstream: http.Server, upstreamUrl = "";

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      if (mode === "redirect") return res.writeHead(302, { location: "http://elsewhere.invalid/" }).end();
      if (mode === "empty") return res.writeHead(200).end();
      if (mode === "error-page") return res.writeHead(413, { "content-type": "text/html" }).end("<h1>Too large</h1>");
      if (mode === "html") return res.writeHead(200, { "content-type": "text/html" }).end("<script>alert(1)</script>");
      if (mode === "big") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pad: "x".repeat(INGEST_RESPONSE_MAX) }));
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "ph=1; Path=/", "x-upstream": "1" }).end(JSON.stringify({ status: 1 }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => upstream.close(() => r())));
beforeEach(() => {
  seen.length = 0; mode = "ok";
  for (const [k, v] of Object.entries({ STASH_AUTH_MODE: "open", STASH_WEB_PORT: "5720", STASH_OPEN_REMOTE_ORIGIN: remoteOrigin, STASH_POSTHOG_HOST: upstreamUrl, STASH_POSTHOG_KEY: KEY })) vi.stubEnv(k, v);
});
afterEach(() => vi.unstubAllEnvs());

const ctx = (...path: string[]) => ({ params: Promise.resolve({ path }) });
const makeReq = (base: Record<string, string>, path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) => {
  const r = new NextRequest(loop + path, { method: init.method ?? "POST", body: init.body, headers: { ...base, ...init.headers } });
  for (const [k, v] of Object.entries(init.headers ?? {})) if (v === "") r.headers.delete(k);
  return r;
};
const remote = (p: string, init?: { method?: string; headers?: Record<string, string>; body?: BodyInit }) => makeReq({ host: remoteHost, origin: remoteOrigin, "sec-fetch-site": "same-origin", "x-forwarded-proto": "https" }, p, init);
const local = (p: string, init?: { method?: string; headers?: Record<string, string>; body?: BodyInit }) => makeReq({ host: "127.0.0.1:5720", origin: loop, "sec-fetch-site": "same-origin" }, p, init);

describe("off switch & allowlist", () => {
  it.each(["STASH_POSTHOG_HOST", "STASH_POSTHOG_KEY"])("answers 404 when %s is unset", async (name) => {
    vi.stubEnv(name, undefined);
    const opt = await OPTIONS(local("/ingest/e", { method: "OPTIONS" }));
    expect([readTelemetryConfig(), (await POST(local("/ingest/e", { body: "{}" }), ctx("e"))).status, (await GET(local("/ingest/array/" + KEY + "/config", { method: "GET" }), ctx("array", KEY, "config"))).status, opt.status, opt.headers.get("x-content-type-options"), seen.length]).toEqual([null, 404, 404, 404, "nosniff", 0]);
  });
  it("validates config and endpoint allowlist", async () => {
    for (const host of ["ftp://127.0.0.1:1", "http://user:pw@127.0.0.1:1", "http://127.0.0.1:1/path", "http://127.0.0.1:1/?q=1", "not a url"]) expect(() => readTelemetryConfig({ STASH_POSTHOG_HOST: host, STASH_POSTHOG_KEY: KEY }), host).toThrow();
    expect(() => readTelemetryConfig({ STASH_POSTHOG_HOST: "https://127.0.0.1:1", STASH_POSTHOG_KEY: "bad key/../" })).toThrow();
    expect([readTelemetryConfig({ STASH_POSTHOG_HOST: "https://127.0.0.1:1/", STASH_POSTHOG_KEY: KEY })?.upstream.href, ingestEndpoint(["e"], KEY), ingestEndpoint(["s"], KEY), ingestEndpoint(["i", "v0", "e"], KEY), ingestEndpoint(["array", KEY, "config"], KEY)])
      .toEqual(["https://127.0.0.1:1/", { method: "POST", upstream: "/e/" }, { method: "POST", upstream: "/s/" }, { method: "POST", upstream: "/i/v0/e/" }, { method: "GET", upstream: `/array/${KEY}/config` }]);
    for (const p of [[], ["decide"], ["flags"], ["static", "recorder.js"], ["array", "phc_other_token_1234", "config"], ["array", KEY, "config.js"], ["api", "surveys"], ["e", ".."], [".."], ["..", "e"], ["e", ""], ["a/b"], ["e\\x"], ["http:", "", "evil.test", "e"], ["%2e%2e"], ["batch"]]) expect(ingestEndpoint(p, KEY), p.join("/")).toBeNull();
    expect([(await POST(local("/ingest/static/recorder.js", { body: "x" }), ctx("static", "recorder.js"))).status, (await POST(local("/ingest/x", { body: "x" }), ctx("..", "..", "admin"))).status, (await GET(local("/ingest/e", { method: "GET" }), ctx("e"))).status, seen.length]).toEqual([404, 404, 405, 0]);
  });
});

describe("forwarding, limits & access policy", () => {
  it("forwards binary body + allowlisted headers, filters upstream types, and caps body/response/errors", async () => {
    const body = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00, 0x7f, 0x80, 0x0a]);
    const res = await POST(remote("/ingest/s?compression=gzip-js&ip=0&_=1&ver=1.457.14", {
      body, headers: { "content-type": "text/plain", "content-encoding": "gzip", accept: "*/*", "user-agent": "fixture-agent", cookie: "__Host-stash_session=secret", authorization: "Bearer secret", "x-stash-workspace": "personal", referer: remoteOrigin + "/b/1", "x-forwarded-for": "203.0.113.7, 10.0.0.1", "x-real-ip": "203.0.113.7", forwarded: "for=203.0.113.7", "x-stash-run": "run", "x-stash-csrf": "c" },
    }), ctx("s"));
    expect([res.status, await res.json(), res.headers.get("set-cookie"), res.headers.get("x-upstream"), res.headers.get("content-type"), res.headers.get("x-content-type-options")]).toEqual([200, { status: 1 }, null, null, "application/json", "nosniff"]);
    const got = seen[0]!;
    expect([got.method, got.url, [...got.body], got.headers["content-encoding"], got.headers["content-type"], got.headers["user-agent"], got.headers.host]).toEqual(["POST", "/s/?compression=gzip-js&ip=0&_=1&ver=1.457.14", [...body], "gzip", "text/plain", "fixture-agent", new URL(upstreamUrl).host]);
    for (const h of ["x-forwarded-for", "x-real-ip", "forwarded", "cookie", "authorization", "origin", "referer", "x-stash-workspace", "x-stash-run", "x-stash-csrf", "x-forwarded-proto", "sec-fetch-site"]) expect(got.headers[h], h).toBeUndefined();
    expect(JSON.stringify(got.headers)).not.toContain("stash.example.test");
    const cfgRes = await GET(remote("/ingest/array/" + KEY + "/config", { method: "GET", headers: { origin: "" } }), ctx("array", KEY, "config"));
    const opt = await OPTIONS(local("/ingest/e", { method: "OPTIONS" }));
    expect([cfgRes.status, seen[1]!.url, opt.status, opt.headers.get("allow")]).toEqual([200, `/array/${KEY}/config`, 204, "GET, OPTIONS, POST"]);

    for (const [m, status] of [["html", 200], ["error-page", 413], ["empty", 200], ["big", 502]] as const) {
      mode = m; const r = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
      expect([r.status, await r.text(), r.headers.get("content-type"), r.headers.get("x-content-type-options")], m).toEqual([status, "", null, "nosniff"]);
    }
    seen.length = 0; mode = "ok";
    expect([(await POST(local("/ingest/s", { body: new Uint8Array(INGEST_BODY_MAX + 1) }), ctx("s"))).status, (await POST(local("/ingest/s", { body: new Uint8Array(INGEST_BODY_MAX) }), ctx("s"))).status, seen.length]).toEqual([413, 200, 1]);
    vi.stubEnv("STASH_POSTHOG_HOST", "http://127.0.0.1:9");
    expect((await POST(local("/ingest/e", { body: "{}" }), ctx("e"))).status).toBe(502);
    vi.stubEnv("STASH_POSTHOG_HOST", upstreamUrl); seen.length = 0; mode = "redirect";
    const moved = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
    expect([moved.status, moved.headers.get("location"), seen.length]).toEqual([502, null, 1]);
    let init: RequestInit | undefined;
    expect((await forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], readTelemetryConfig()!, (_u, i) => { init = i; return Promise.reject(new DOMException("timed out", "TimeoutError")); })).status).toBe(502);
    expect([init?.redirect, init?.signal instanceof AbortSignal]).toEqual(["manual", true]);
  });

  it("enforces read deadline, trickle cancellation, concurrency slots, and route access policy", async () => {
    vi.useFakeTimers();
    try {
      const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); } });
      const pending = forwardIngest(new Request(loop + "/ingest/e", { method: "POST", body: stalled, duplex: "half" } as RequestInit), ["e"], readTelemetryConfig()!);
      await vi.advanceTimersByTimeAsync(INGEST_READ_MS);
      expect([(await pending).status, seen.length]).toEqual([408, 0]);
    } finally { vi.useRealTimers(); }

    let sent = 0;
    const trickle = new ReadableStream<Uint8Array>({ async pull(c) { await new Promise((r) => setTimeout(r, 10)); sent++; c.enqueue(new Uint8Array(16)); }, cancel() { sent = -sent; } });
    expect([await readBounded(trickle, INGEST_BODY_MAX, Date.now() + 150), -sent > 3]).toEqual([null, true]);
    const parts = Array.from({ length: 50 }, (_, i) => new Uint8Array([i]));
    expect([...(await readBounded(new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(p)); c.close(); } }), INGEST_BODY_MAX, Date.now() + 1000))!]).toEqual(parts.map((_, i) => i));

    const cfg = readTelemetryConfig()!, release: (() => void)[] = [];
    const held: typeof fetch = () => new Promise((r) => release.push(() => r(new Response(null, { status: 200 }))));
    const running = Array.from({ length: INGEST_CONCURRENCY }, () => forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], cfg, held));
    await vi.waitFor(() => expect(release).toHaveLength(INGEST_CONCURRENCY));
    const busy = await forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], cfg, held);
    expect([busy.status, busy.headers.get("retry-after"), (await forwardIngest(new Request(`http://127.0.0.1/ingest/array/${KEY}/config`), ["array", KEY, "config"], cfg)).status]).toEqual([503, "5", 200]);
    release.forEach((r) => r());
    expect([(await Promise.all(running)).map((r) => r.status), (await POST(local("/ingest/e", { body: "{}" }), ctx("e"))).status]).toEqual([Array(INGEST_CONCURRENCY).fill(200), 200]);

    expect([pathPolicy("/ingest/e", "POST"), pathPolicy("/ingest/array/x/config", "GET"), remoteRouteAllowed("/ingest/e", "POST"), remoteRouteAllowed("/ingest/array/x/config", "GET"), remoteRouteAllowed("/ingest/e", "DELETE")]).toEqual(["shared", "shared", true, true, false]);
    expect([proxy(local("/ingest/e", { body: "{}" })).status, proxy(remote("/ingest/e", { body: "{}" })).status, (await POST(local("/ingest/e", { body: "{}" }), ctx("e"))).status, (await POST(remote("/ingest/e", { body: "{}" }), ctx("e"))).status]).toEqual([200, 200, 200, 200]);
    seen.length = 0;
    for (const make of [() => remote("/ingest/e", { body: "{}", headers: { origin: "https://evil.test" } }), () => remote("/ingest/e", { body: "{}", headers: { "sec-fetch-site": "cross-site" } }), () => new NextRequest(loop + "/ingest/e", { method: "POST", body: "{}", headers: { host: "other.example.test:5731", origin: "https://other.example.test:5731", "x-forwarded-proto": "https" } })]) {
      expect([proxy(make()).status, (await POST(make(), ctx("e"))).status]).toEqual([403, 403]);
    }
    expect((await POST(local("/ingest/e", { body: "{}", headers: { origin: "https://evil.test", "sec-fetch-site": "cross-site" } }), ctx("e"))).status).toBe(403);
    const origin = "https://team.example.test";
    for (const [k, v] of Object.entries({ STASH_AUTH_MODE: "google", STASH_OPEN_REMOTE_ORIGIN: undefined, STASH_PUBLIC_ORIGIN: origin, STASH_WEB_PORT: "5720", STASH_SYNC_URL: "ws://127.0.0.1:5721", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5721", STASH_OWNER_EMAIL: "owner@example.test", STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only" })) vi.stubEnv(k, v);
    const g = (p: string, method = "POST") => new NextRequest(origin + p, { method, body: method === "POST" ? "{}" : undefined, headers: { host: "team.example.test", origin } });
    expect([proxy(g("/ingest/e")).status, proxy(g("/w/personal/ingest/e")).status, proxy(g("/ingest/array/x/config", "GET")).status, (await POST(g("/ingest/e"), ctx("e"))).status, seen.length]).toEqual([401, 401, 303, 401, 0]);
  });
});
