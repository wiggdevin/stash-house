// Untrusted media fetches (review 1z B1, B3): the destination policy and the capped, deadline-bound fetch.
// node --test with type stripping; `fetch` is injected, so no network is used.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchMedia, MediaError, mediaUrlAllowed } from "../src/media.ts";

test("policy: public http(s) passes", () => {
  for (const u of ["https://cdn.example.com/a.png", "http://images.example.org:8080/x.jpg", "https://93.184.216.34/a.png", "https://[2606:4700::1111]/a.png"]) {
    assert.equal(mediaUrlAllowed(u), true, u);
  }
});

test("policy: loopback, private, link-local, .local and .localhost are refused", () => {
  const refused = [
    "http://127.0.0.1:5372/secret.png",
    "http://127.1/secret.png",
    "http://2130706433/secret.png",
    "http://0x7f000001/secret.png",
    "http://localhost/secret.png",
    "http://LOCALHOST./secret.png",
    "http://app.localhost/x.png",
    "http://printer.local/x.png",
    "http://0.0.0.0/x.png",
    "http://10.0.0.5/x.png",
    "http://172.16.3.4/x.png",
    "http://172.31.255.255/x.png",
    "http://192.168.1.20/x.png",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.1.1/x.png",
    "http://[::1]/x.png",
    "http://[::]/x.png",
    "http://[fd00::1]/x.png",
    "http://[fe80::1]/x.png",
    "http://[::ffff:127.0.0.1]/x.png",
    "http://[::ffff:c0a8:0101]/x.png",
    "http://intranet/x.png",
  ];
  for (const u of refused) assert.equal(mediaUrlAllowed(u), false, u);
});

test("policy: only http and https, no user info", () => {
  for (const u of ["ftp://cdn.example.com/a.png", "file:///etc/passwd", "data:image/png;base64,AAAA", "blob:https://x.example/1", "chrome-extension://abc/x.png", "https://user:pw@cdn.example.com/a.png", "not a url"]) {
    assert.equal(mediaUrlAllowed(u), false, u);
  }
  assert.equal(mediaUrlAllowed("http://172.32.0.1/x.png"), true, "172.32 is public");
});

type Call = { url: string; init: RequestInit };
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
function fakeFetch(respond: (url: string) => Response) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return respond(url);
  }) as typeof fetch;
  return { calls, fn };
}

test("a refused address is never fetched", async () => {
  const f = fakeFetch(() => new Response(png));
  await assert.rejects(fetchMedia("http://127.0.0.1:5372/secret.png", { fetch: f.fn }), (e: unknown) => e instanceof MediaError && e.refused);
  await assert.rejects(fetchMedia("http://192.168.0.2/x.png", { fetch: f.fn }), MediaError);
  assert.equal(f.calls.length, 0);
});

test("a redirect is refused and not followed (manual redirect mode)", async () => {
  const opaque = () => {
    const r = new Response(null, { status: 200 });
    Object.defineProperty(r, "type", { value: "opaqueredirect" });
    Object.defineProperty(r, "status", { value: 0 });
    return r;
  };
  const f = fakeFetch(opaque);
  await assert.rejects(fetchMedia("https://redirect.example/r.png", { fetch: f.fn }), (e: unknown) => e instanceof MediaError && e.refused);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.init.redirect, "manual");
  // A fetch that did follow (a test double or an older engine) and landed on loopback is refused by its final URL.
  const landed = fakeFetch(() => {
    const r = new Response(png, { status: 200 });
    Object.defineProperty(r, "url", { value: "http://127.0.0.1:5372/secret.png" });
    Object.defineProperty(r, "redirected", { value: true });
    return r;
  });
  await assert.rejects(fetchMedia("https://redirect.example/r.png", { fetch: landed.fn }), (e: unknown) => e instanceof MediaError && e.refused);
});

test("the Stash token and credentials are never sent with a media fetch", async () => {
  const f = fakeFetch(() => new Response(png, { headers: { "content-type": "image/png" } }));
  const blob = await fetchMedia("https://cdn.example.com/a.png", { fetch: f.fn });
  assert.equal(blob.size, png.byteLength);
  const { init } = f.calls[0]!;
  assert.equal(init.credentials, "omit");
  assert.equal(init.referrerPolicy, "no-referrer");
  const headers = new Headers(init.headers);
  assert.equal(headers.has("authorization"), false);
  assert.equal(headers.has("cookie"), false);
  assert.equal(JSON.stringify([...headers]).includes("shx_"), false);
});

// --- B3: bounded downloads.
/** A response whose body sends `chunk` every `everyMs`, `count` times, and stops when the fetch is aborted. */
function streamed(chunk: Uint8Array, count: number, everyMs: number, signal: AbortSignal | null | undefined, headers: Record<string, string> = {}) {
  const sent = { chunks: 0 };
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (signal?.aborted) return ctl.error(signal.reason);
      if (sent.chunks >= count) return ctl.close();
      await new Promise((r) => setTimeout(r, everyMs));
      sent.chunks++;
      ctl.enqueue(chunk);
    },
  }, { highWaterMark: 0 });
  return { sent, res: new Response(body, { headers }) };
}

test("a slow body is aborted at the deadline (the deadline covers the body, not only the headers)", async () => {
  let sent = { chunks: 0 };
  const f = (async (_u: RequestInfo | URL, init: RequestInit = {}) => {
    const s = streamed(new Uint8Array(10), 1000, 20, init.signal);
    sent = s.sent;
    return s.res;
  }) as typeof fetch;
  const t0 = Date.now();
  await assert.rejects(fetchMedia("https://cdn.example.com/slow.png", { fetch: f, timeoutMs: 150 }), (e: unknown) => e instanceof MediaError && /timed out/.test(e.message));
  assert.ok(Date.now() - t0 < 1000, "gave up near the deadline");
  assert.ok(sent.chunks < 50, `stopped reading (${sent.chunks} chunks)`);
});

test("an oversize body with no Content-Length is cut at the cap, not read to the end", async () => {
  let sent = { chunks: 0 };
  const f = (async (_u: RequestInfo | URL, init: RequestInit = {}) => {
    const s = streamed(new Uint8Array(1024), 10_000, 0, init.signal);
    sent = s.sent;
    return s.res;
  }) as typeof fetch;
  await assert.rejects(fetchMedia("https://cdn.example.com/big.png", { fetch: f, max: 4096 }), (e: unknown) => e instanceof MediaError && /larger/.test(e.message));
  assert.ok(sent.chunks <= 6, `read ${sent.chunks} chunks`);
});

test("a Content-Length over the cap is refused before the body is read", async () => {
  let sent = { chunks: 1 };
  const f = (async (_u: RequestInfo | URL, init: RequestInit = {}) => {
    const s = streamed(new Uint8Array(1024), 10, 0, init.signal, { "content-length": String(10 * 1024) });
    sent = s.sent;
    return s.res;
  }) as typeof fetch;
  await assert.rejects(fetchMedia("https://cdn.example.com/big.png", { fetch: f, max: 4096 }), (e: unknown) => e instanceof MediaError && /larger/.test(e.message));
  assert.equal(sent.chunks, 0);
});

test("twin: a body under the cap and inside the deadline is returned whole", async () => {
  const f = (async (_u: RequestInfo | URL, init: RequestInit = {}) => streamed(new Uint8Array(1024), 3, 5, init.signal, { "content-type": "image/png" }).res) as typeof fetch;
  const blob = await fetchMedia("https://cdn.example.com/ok.png", { fetch: f, max: 4096, timeoutMs: 1000 });
  assert.equal(blob.size, 3072);
  assert.equal(blob.type, "image/png");
});

test("the in-page fallback has the same limits: no redirects, capped stream, deadline", async () => {
  const { fetchInPage } = await import("../src/scan.ts");
  const real = globalThis.fetch;
  const inits: RequestInit[] = [];
  try {
    globalThis.fetch = (async (_u: RequestInfo | URL, init: RequestInit = {}) => {
      inits.push(init);
      return streamed(new Uint8Array(1024), 10_000, 0, init.signal).res;
    }) as typeof fetch;
    const big = await fetchInPage("https://cdn.example.com/big.png", 4096, 1000);
    assert.deepEqual(big, { error: "too large" });
    assert.equal(inits[0]!.redirect, "error");
    assert.equal(inits[0]!.credentials, "omit");
    globalThis.fetch = (async (_u: RequestInfo | URL, init: RequestInit = {}) => streamed(new Uint8Array(10), 1000, 20, init.signal).res) as typeof fetch;
    const slow = await fetchInPage("https://cdn.example.com/slow.png", 1 << 20, 150);
    assert.deepEqual(slow, { error: "timed out" });
  } finally {
    globalThis.fetch = real;
  }
});

// --- B1 follow-up (live check, 2026-12-08): the panel's thumbnail <img> followed a public URL's redirect to loopback.
// Thumbnails now come from the service worker under the same policy, as data URLs.
test("thumbnail data URL: image bytes become a data: URL; anything that is not an image is refused", async () => {
  const { mediaDataUrl } = await import("../src/media.ts");
  assert.equal(await mediaDataUrl(new Blob([png], { type: "image/png" })), `data:image/png;base64,${Buffer.from(png).toString("base64")}`);
  for (const type of ["text/html", "", "application/octet-stream"]) {
    await assert.rejects(mediaDataUrl(new Blob([png], { type })), MediaError, type || "(no type)");
  }
});
