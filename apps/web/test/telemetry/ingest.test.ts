// @vitest-environment node
/** N7 telemetry ingest route: off switch, allowlist, header stripping, body and response caps, read deadline,
 * concurrency, response types, upstream failure, access policy. */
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

const KEY = "phc_testtoken_0123456789";
const remoteHost = "stash.example.test:5731", remoteOrigin = "https://" + remoteHost;
const loop = "http://127.0.0.1:5720";

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };
const seen: Seen[] = [];
let mode: "ok" | "redirect" | "html" | "big" | "empty" | "error-page" = "ok";
let upstream: http.Server;
let upstreamUrl = "";
beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      if (mode === "redirect") { res.writeHead(302, { location: "http://elsewhere.invalid/" }); res.end(); return; }
      if (mode === "empty") { res.writeHead(200); res.end(); return; }
      if (mode === "error-page") { res.writeHead(413, { "content-type": "text/html" }); res.end("<h1>Too large</h1>"); return; }
      if (mode === "html") { res.writeHead(200, { "content-type": "text/html" }); res.end("<script>alert(1)</script>"); return; }
      if (mode === "big") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ pad: "x".repeat(INGEST_RESPONSE_MAX) })); return; }
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "ph=1; Path=/", "x-upstream": "1" });
      res.end(JSON.stringify({ status: 1 }));
    });
  });
  await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(r => upstream.close(() => r())));

beforeEach(() => {
  seen.length = 0;
  mode = "ok";
  vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_WEB_PORT", "5720");
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", remoteOrigin);
  vi.stubEnv("STASH_POSTHOG_HOST", upstreamUrl);
  vi.stubEnv("STASH_POSTHOG_KEY", KEY);
});
afterEach(() => vi.unstubAllEnvs());

const ctx = (...path: string[]) => ({ params: Promise.resolve({ path }) });
/** A browser request through the remote https proxy (Host and Origin are the remote address). */
function remote(path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) {
  const r = new NextRequest(loop + path, {
    method: init.method ?? "POST", body: init.body,
    headers: { host: remoteHost, origin: remoteOrigin, "sec-fetch-site": "same-origin", "x-forwarded-proto": "https", ...init.headers },
  });
  for (const [name, value] of Object.entries(init.headers ?? {})) if (value === "") r.headers.delete(name); // "" = header absent
  return r;
}
function local(path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) {
  return new NextRequest(loop + path, {
    method: init.method ?? "POST", body: init.body,
    headers: { host: "127.0.0.1:5720", origin: loop, "sec-fetch-site": "same-origin", ...init.headers },
  });
}

describe("off switch", () => {
  it.each([["STASH_POSTHOG_HOST"], ["STASH_POSTHOG_KEY"]])("answers 404 on every verb when %s is unset", async name => {
    vi.stubEnv(name, undefined);
    expect(readTelemetryConfig()).toBeNull();
    expect((await POST(local("/ingest/e", { body: "{}" }), ctx("e"))).status).toBe(404);
    expect((await GET(local("/ingest/array/" + KEY + "/config", { method: "GET" }), ctx("array", KEY, "config"))).status).toBe(404);
    const opt = await OPTIONS(local("/ingest/e", { method: "OPTIONS" }));
    expect(opt.status).toBe(404);
    expect(opt.headers.get("x-content-type-options")).toBe("nosniff");
    expect(seen).toHaveLength(0);
  });
  it("rejects a malformed host or key instead of silently running off", () => {
    for (const host of ["ftp://127.0.0.1:1", "http://user:pw@127.0.0.1:1", "http://127.0.0.1:1/path", "http://127.0.0.1:1/?q=1", "not a url"])
      expect(() => readTelemetryConfig({ STASH_POSTHOG_HOST: host, STASH_POSTHOG_KEY: KEY }), host).toThrow();
    expect(() => readTelemetryConfig({ STASH_POSTHOG_HOST: "https://127.0.0.1:1", STASH_POSTHOG_KEY: "bad key/../" })).toThrow();
    expect(readTelemetryConfig({ STASH_POSTHOG_HOST: "https://127.0.0.1:1/", STASH_POSTHOG_KEY: KEY })?.upstream.href).toBe("https://127.0.0.1:1/");
  });
});

describe("allowlist", () => {
  it("maps only the endpoints posthog-js calls, to fixed upstream paths", () => {
    expect(ingestEndpoint(["e"], KEY)).toEqual({ method: "POST", upstream: "/e/" });
    expect(ingestEndpoint(["s"], KEY)).toEqual({ method: "POST", upstream: "/s/" });
    expect(ingestEndpoint(["i", "v0", "e"], KEY)).toEqual({ method: "POST", upstream: "/i/v0/e/" });
    expect(ingestEndpoint(["array", KEY, "config"], KEY)).toEqual({ method: "GET", upstream: `/array/${KEY}/config` });
    for (const path of [[], ["decide"], ["flags"], ["static", "recorder.js"], ["array", "phc_other_token_1234", "config"], ["array", KEY, "config.js"],
      ["api", "surveys"], ["e", ".."], [".."], ["..", "e"], ["e", ""], ["a/b"], ["e\\x"], ["http:", "", "evil.test", "e"], ["%2e%2e"], ["batch"]])
      expect(ingestEndpoint(path, KEY), path.join("/")).toBeNull();
  });
  it("refuses unknown paths and wrong verbs without calling upstream", async () => {
    expect((await POST(local("/ingest/static/recorder.js", { body: "x" }), ctx("static", "recorder.js"))).status).toBe(404);
    expect((await POST(local("/ingest/x", { body: "x" }), ctx("..", "..", "admin"))).status).toBe(404);
    expect((await GET(local("/ingest/e", { method: "GET" }), ctx("e"))).status).toBe(405);
    expect(seen).toHaveLength(0);
  });
});

describe("forwarding", () => {
  it("passes the raw body and query to the fixed upstream path with only allowlisted headers", async () => {
    const body = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00, 0x7f, 0x80, 0x0a]); // gzip-like binary, not UTF-8
    const res = await POST(remote("/ingest/s?compression=gzip-js&ip=0&_=1&ver=1.457.14", {
      body, headers: {
        "content-type": "text/plain", "content-encoding": "gzip", accept: "*/*", "user-agent": "fixture-agent",
        cookie: "__Host-stash_session=secret", authorization: "Bearer secret", "x-stash-workspace": "personal",
        referer: remoteOrigin + "/b/1", "x-forwarded-for": "203.0.113.7, 10.0.0.1", "x-real-ip": "203.0.113.7", forwarded: "for=203.0.113.7", "x-stash-run": "run", "x-stash-csrf": "c",
      },
    }), ctx("s"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 1 });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-upstream")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(seen).toHaveLength(1);
    const got = seen[0]!;
    expect(got.method).toBe("POST");
    expect(got.url).toBe("/s/?compression=gzip-js&ip=0&_=1&ver=1.457.14");
    expect([...got.body]).toEqual([...body]);
    expect(got.headers["content-encoding"]).toBe("gzip");
    expect(got.headers["content-type"]).toBe("text/plain");
    expect(got.headers["user-agent"]).toBe("fixture-agent");
    for (const name of ["x-forwarded-for", "x-real-ip", "forwarded", "cookie", "authorization", "origin", "referer", "x-stash-workspace", "x-stash-run", "x-stash-csrf", "x-forwarded-proto", "sec-fetch-site"])
      expect(got.headers[name], name).toBeUndefined();
    expect(got.headers.host).toBe(new URL(upstreamUrl).host); // the upstream's own host, never the page host
    expect(JSON.stringify(got.headers)).not.toContain("stash.example.test");
  });
  it("serves the remote config GET for the configured token", async () => {
    const res = await GET(remote("/ingest/array/" + KEY + "/config", { method: "GET", headers: { origin: "" } }), ctx("array", KEY, "config"));
    expect(res.status).toBe(200);
    expect(seen[0]!.url).toBe(`/array/${KEY}/config`);
  });
  it("advertises only the verbs it serves", async () => {
    const res = await OPTIONS(local("/ingest/e", { method: "OPTIONS" }));
    expect(res.status).toBe(204);
    expect(res.headers.get("allow")).toBe("GET, OPTIONS, POST");
  });
  it("passes back only JSON or plain text bodies, keeps the upstream status, within a small size cap", async () => {
    mode = "html";
    const html = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
    expect(html.status).toBe(200);
    expect(await html.text()).toBe("");
    expect(html.headers.get("content-type")).toBeNull();
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    mode = "error-page"; // a 4xx stays a 4xx (posthog-js does not retry it), without its HTML
    const tooLarge = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.text()).toBe("");
    expect(tooLarge.headers.get("content-type")).toBeNull();
    mode = "empty"; // an empty answer with no content type is a normal answer
    const empty = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
    expect(empty.status).toBe(200);
    expect(await empty.text()).toBe("");
    mode = "big";
    const big = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
    expect(big.status).toBe(502);
    expect(await big.text()).toBe("");
  });
  it("gives a slow upload 408 at the read deadline", async () => {
    vi.useFakeTimers();
    try {
      // A browser body that sends one byte and then stalls.
      const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); } });
      const req = new Request(loop + "/ingest/e", { method: "POST", body: stalled, duplex: "half" } as RequestInit);
      const pending = forwardIngest(req, ["e"], readTelemetryConfig()!);
      await vi.advanceTimersByTimeAsync(INGEST_READ_MS);
      const res = await pending;
      expect(res.status).toBe(408);
      expect(seen).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("stops reading a many-chunk body that trickles past the deadline", async () => {
    let sent = 0;
    const trickle = new ReadableStream<Uint8Array>({
      async pull(c) { await new Promise(r => setTimeout(r, 10)); sent++; c.enqueue(new Uint8Array(16)); }, // never ends
      cancel() { sent = -sent; },
    });
    const started = Date.now();
    expect(await readBounded(trickle, INGEST_BODY_MAX, started + 150)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(sent).toBeLessThan(0); // the reader was cancelled
    expect(-sent).toBeGreaterThan(3); // many chunks arrived before the deadline
    const parts = Array.from({ length: 50 }, (_, i) => new Uint8Array([i]));
    const quick = new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } });
    expect([...(await readBounded(quick, INGEST_BODY_MAX, Date.now() + 1000))!]).toEqual(parts.map((_, i) => i));
  });
  it(`answers 503 past ${INGEST_CONCURRENCY} requests in flight and frees the slots after`, async () => {
    const cfg = readTelemetryConfig()!;
    const release: (() => void)[] = [];
    const held: typeof fetch = () => new Promise(r => release.push(() => r(new Response(null, { status: 200 }))));
    const running = Array.from({ length: INGEST_CONCURRENCY }, () => forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], cfg, held));
    await vi.waitFor(() => expect(release).toHaveLength(INGEST_CONCURRENCY));
    const busy = await forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], cfg, held);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("5");
    for (const r of release) r();
    expect((await Promise.all(running)).map(r => r.status)).toEqual(Array(INGEST_CONCURRENCY).fill(200));
    expect((await POST(local("/ingest/e", { body: "{}" }), ctx("e"))).status).toBe(200);
  });
  it("still answers the config GET while every capture slot is taken (its own allowance)", async () => {
    const cfg = readTelemetryConfig()!;
    const release: (() => void)[] = [];
    const held: typeof fetch = () => new Promise(r => release.push(() => r(new Response(null, { status: 200 }))));
    const running = Array.from({ length: INGEST_CONCURRENCY }, () => forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], cfg, held));
    await vi.waitFor(() => expect(release).toHaveLength(INGEST_CONCURRENCY));
    expect((await forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], cfg, held)).status).toBe(503);
    const config = await forwardIngest(new Request(`http://127.0.0.1/ingest/array/${KEY}/config`), ["array", KEY, "config"], cfg);
    expect(config.status).toBe(200);
    for (const r of release) r();
    await Promise.all(running);
  });
  it("caps the body and never contacts upstream past the cap", async () => {
    const big = new Uint8Array(INGEST_BODY_MAX + 1);
    expect((await POST(local("/ingest/s", { body: big }), ctx("s"))).status).toBe(413);
    expect((await POST(local("/ingest/s", { body: new Uint8Array(INGEST_BODY_MAX) }), ctx("s"))).status).toBe(200);
    expect(seen).toHaveLength(1);
  });
  it("answers a plain 502 when upstream is down, redirects, or times out", async () => {
    vi.stubEnv("STASH_POSTHOG_HOST", "http://127.0.0.1:9"); // nothing listens on the discard port
    const down = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
    expect(down.status).toBe(502);
    expect(await down.text()).toBe("");
    vi.stubEnv("STASH_POSTHOG_HOST", upstreamUrl);
    mode = "redirect";
    const moved = await POST(local("/ingest/e", { body: "{}" }), ctx("e"));
    expect(moved.status).toBe(502);
    expect(moved.headers.get("location")).toBeNull();
    expect(seen).toHaveLength(1); // not followed
    const cfg = readTelemetryConfig()!;
    let init: RequestInit | undefined;
    const hung: typeof fetch = (_url, i) => { init = i; return Promise.reject(new DOMException("timed out", "TimeoutError")); };
    expect((await forwardIngest(local("/ingest/e", { body: "{}" }), ["e"], cfg, hung)).status).toBe(502);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("access policy", () => {
  it("is classified like a page for every mode", () => {
    expect(pathPolicy("/ingest/e", "POST")).toBe("shared");
    expect(pathPolicy("/ingest/array/x/config", "GET")).toBe("shared");
    expect(remoteRouteAllowed("/ingest/e", "POST")).toBe(true);
    expect(remoteRouteAllowed("/ingest/array/x/config", "GET")).toBe(true);
    expect(remoteRouteAllowed("/ingest/e", "DELETE")).toBe(false);
  });
  it("admits the loopback owner and the remote teammate (open mode)", async () => {
    expect(proxy(local("/ingest/e", { body: "{}" })).status).toBe(200);
    expect(proxy(remote("/ingest/e", { body: "{}" })).status).toBe(200);
    expect((await POST(local("/ingest/e", { body: "{}" }), ctx("e"))).status).toBe(200);
    expect((await POST(remote("/ingest/e", { body: "{}" }), ctx("e"))).status).toBe(200);
  });
  it("refuses a foreign Origin, a cross-site POST, and a wrong host, at the proxy and in the handler", async () => {
    const cases = [
      () => remote("/ingest/e", { body: "{}", headers: { origin: "https://evil.test" } }),
      () => remote("/ingest/e", { body: "{}", headers: { "sec-fetch-site": "cross-site" } }),
      () => new NextRequest(loop + "/ingest/e", { method: "POST", body: "{}", headers: { host: "other.example.test:5731", origin: "https://other.example.test:5731", "x-forwarded-proto": "https" } }),
    ];
    for (const make of cases) {
      expect(proxy(make()).status).toBe(403);
      expect((await POST(make(), ctx("e"))).status).toBe(403);
    }
    // Loopback: a page on another site posting to the owner's loopback app.
    const foreign = local("/ingest/e", { body: "{}", headers: { origin: "https://evil.test", "sec-fetch-site": "cross-site" } });
    expect((await POST(foreign, ctx("e"))).status).toBe(403);
    expect(seen).toHaveLength(0);
  });
  it("refuses a signed-out caller in google mode", async () => {
    const origin = "https://team.example.test";
    for (const [key, value] of Object.entries({
      STASH_AUTH_MODE: "google", STASH_OPEN_REMOTE_ORIGIN: undefined, STASH_PUBLIC_ORIGIN: origin, STASH_WEB_PORT: "5720",
      STASH_SYNC_URL: "ws://127.0.0.1:5721", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5721", STASH_OWNER_EMAIL: "owner@example.test",
      STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only",
    })) vi.stubEnv(key, value);
    const g = (path: string, method = "POST") => new NextRequest(origin + path, { method, body: method === "POST" ? "{}" : undefined, headers: { host: "team.example.test", origin } });
    expect(proxy(g("/ingest/e")).status).toBe(401);
    expect(proxy(g("/w/personal/ingest/e")).status).toBe(401);
    expect(proxy(g("/ingest/array/x/config", "GET")).status).toBe(303); // signed-out page read: sign-in redirect
    expect((await POST(g("/ingest/e"), ctx("e"))).status).toBe(401); // handler re-checks even if the proxy were skipped
    expect(seen).toHaveLength(0);
  });
});
