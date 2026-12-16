// @vitest-environment node
/**
 * Spec 3A fetcher rules (apps/web/src/assistant-server/fetch-image.ts). Fixtures listen on ::1 and are reached through
 * the injected resolver, address check and dial port; nothing here touches the public internet.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FETCH_CONCURRENCY, FetchRefused, checkImageBytes, fetchPublicImage, headerSize, isBlockedAddress, takeFetchSlot, type FetchDeps } from "@/assistant-server/fetch-image";
import { gif, httpServer, httpsServer, jpeg, listen, makeCerts, png, webpVp8x, type Certs } from "./fixtures";

const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof FetchRefused) return { status: e.status, message: e.message };
    throw e;
  }
  throw new Error("expected a refusal");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof FetchRefused) return e.message;
    throw e;
  }
  throw new Error("expected a refusal");
};

let certs: Certs;
let httpPort = 0, httpsPort = 0, otherPort = 0;
const servers: { close(): void }[] = [];
/** When the server saw each /endless body's connection close, by its tag. */
const endlessClosed = new Map<string, Promise<number>>();
const NAMES = new Set(["img.test", "v6.test"]);
const fixtureResolve = async (host: string) => (NAMES.has(host) ? [{ address: "::1", family: 6 as const }] : []);
/** The real check, except the one fixture address. */
const fixtureBlocked = (ip: string) => (ip === "::1" ? false : isBlockedAddress(ip));
const deps = (over: Partial<FetchDeps> = {}): FetchDeps => ({
  resolve: fixtureResolve,
  isBlocked: fixtureBlocked,
  ca: certs.ca,
  connectPort: (p) => (p === 443 ? httpsPort : httpPort),
  ...over,
});

function routes(scheme: "http" | "https") {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", `${scheme}://img.test`);
    const send = (type: string, body: Uint8Array | string, headers: Record<string, string> = {}) => {
      res.writeHead(200, { "content-type": type, ...headers });
      res.end(body);
    };
    switch (url.pathname) {
      case "/png": return send("image/png", png(4, 3));
      case "/huge": return send("image/png", png(20_000, 20_000));
      case "/html": return send("image/png", "<!doctype html><html><body>not an image</body></html>");
      case "/svg": return send("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
      case "/gzip": return send("image/png", png(), { "content-encoding": "gzip" });
      case "/big": {
        res.writeHead(200, { "content-type": "image/png" }); // no Content-Length: chunked
        const mib = Buffer.alloc(1024 * 1024, 1);
        let sent = 0;
        const pump = () => {
          while (sent < 26) {
            sent += 1;
            if (!res.write(mib)) return void res.once("drain", pump);
          }
          res.end();
        };
        res.on("error", () => {});
        return pump();
      }
      case "/slow": {
        res.writeHead(200, { "content-type": "image/png" });
        res.write(Buffer.from(png()).subarray(0, 8));
        return; // never ends
      }
      case "/redirect": {
        res.writeHead(302, { location: url.searchParams.get("to") ?? "/" });
        return res.end();
      }
      case "/chain": {
        const n = Number(url.searchParams.get("n") ?? 0);
        res.writeHead(302, { location: n > 0 ? `/chain?n=${n - 1}` : "/png" });
        return res.end();
      }
      case "/late": {
        res.writeHead(200, { "content-type": "image/png" });
        setTimeout(() => res.end(png(4, 3)), 400);
        return;
      }
      case "/reset": {
        res.writeHead(200, { "content-type": "image/png", "content-length": "1000" });
        res.write(Buffer.from(png()).subarray(0, 8));
        setTimeout(() => res.socket?.destroy(), 50);
        return;
      }
      case "/status": {
        res.writeHead(404);
        return res.end();
      }
      case "/endless": {
        // A refused status (404) or a redirect, then a body that never ends.
        const status = Number(url.searchParams.get("status") ?? 404);
        res.writeHead(status, status === 404 ? {} : { location: "/png" });
        const timer = setInterval(() => res.write(Buffer.alloc(1024, 1)), 10);
        endlessClosed.set(url.searchParams.get("tag") ?? "", new Promise((done) => res.on("close", () => { clearInterval(timer); done(Date.now()); })));
        res.on("error", () => {});
        return;
      }
    }
    res.writeHead(404);
    res.end();
  };
}

beforeAll(async () => {
  certs = makeCerts();
  const a = httpServer(routes("http"));
  const b = httpsServer(certs.good, routes("https"));
  const c = httpsServer(certs.other, routes("https"));
  httpPort = await listen(a);
  httpsPort = await listen(b);
  otherPort = await listen(c);
  for (const s of [a, b, c]) servers.push({ close: () => { s.closeAllConnections(); s.close(); } });
}, 30_000);
afterAll(() => servers.forEach((s) => s.close()));

describe("blocked ranges", () => {
  const BLOCKED = [
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.9.9.9", "169.254.169.254",
    "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.168.1.1", "198.18.0.1", "198.19.255.255", "224.0.0.1", "239.1.1.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "64:ff9b::7f00:1", "64:ff9b::808:808", "2002:7f00:1::", "2002:808:808::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::127.0.0.1", "::a00:1", "ff02::1", "fe80::1%en0",
    // Documentation, 6to4 relay and class E ranges (240/4 and the broadcast address sit inside 224/3).
    "192.0.2.1", "192.88.99.1", "198.51.100.7", "203.0.113.9", "240.0.0.1", "255.255.255.254",
    // IPv6 outside the allowlist: Teredo, local NAT64, ::ffff:0:0:0/96, site-local, discard, documentation, benchmarking,
    // ORCHID, ORCHIDv2, the 3fff::/20 documentation block.
    "2001:0:4136:e378:8000:63bf:80ff:fffe", "64:ff9b:1::7f00:1", "::ffff:0:127.0.0.1", "fec0::1", "100::1", "2001:db8::1", "3fff::1",
    "2001:2::1", "2001:10::1", "2001:20::1",
    // The last address inside 2001::/23 and inside 3fff::/20.
    "2001:1ff:ffff::1", "3fff:fff:ffff::1",
  ];
  const PUBLIC = ["8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "192.0.1.1", "198.17.255.255", "198.20.0.1", "223.255.255.255", "2606:4700::1111", "2a00:1450:4001::1", "2001:4860:4860::8888", "::ffff:8.8.8.8",
    // The first address past 2001::/23 and past 3fff::/20, and one below 3fff::/20 in the same /12.
    "2001:200::1", "3fff:1000::1", "3ff0::1"];
  it.each(BLOCKED)("refuses %s by literal and by resolver", async (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
    const literal = ip.includes(":") ? `[${ip.replace("%", "%25")}]` : ip;
    if (!ip.includes("%")) expect(await refusal(fetchPublicImage(`http://${literal}/x.png`))).toBe("the address is not public");
    expect(await refusal(fetchPublicImage("http://pub.example/x.png", { resolve: async () => [{ address: ip.split("%")[0]!, family: ip.includes(":") ? 6 : 4 }] }))).toBe("the address is not public");
  });
  it.each(PUBLIC)("lets %s through the check", (ip) => expect(isBlockedAddress(ip)).toBe(false));
  it("refuses an IPv4 address with a zone id, by literal check and as a resolver answer", async () => {
    for (const ip of ["1.2.3.4%x", "10.0.0.1%x"]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
      expect(await refusal(fetchPublicImage("http://pub.example/x.png", { resolve: async () => [{ address: ip, family: 4 }] })), ip).toBe("the address is not public");
    }
  });
  it("refuses a name with an empty label before any lookup", async () => {
    for (const host of ["localhost..", "a..b.example", ".a.example", "img.test.."]) {
      let looked = false;
      const msg = await refusal(fetchPublicImage(`http://${host}/x.png`, deps({ resolve: async () => { looked = true; return [{ address: "::1", family: 6 }]; } })));
      expect(msg, host).toBe("the address is not public");
      expect(looked, host).toBe(false);
    }
  });
  it("refuses octal, short, decimal and hex IPv4 literals by their normalised address, and a zone id in a URL as invalid", async () => {
    for (const u of ["http://0177.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f.0.0.1/"]) expect(await refusal(fetchPublicImage(u)), u).toBe("the address is not public");
    expect(await refusal(fetchPublicImage("http://[fe80::1%25en0]/"))).toBe("the address is not a valid http or https URL");
  });
  it("refuses a name with one public and one private record, before connecting", async () => {
    let dialed = false;
    const msg = await refusal(
      fetchPublicImage("http://mixed.example/x.png", {
        resolve: async () => [{ address: "93.184.215.14", family: 4 }, { address: "10.1.2.3", family: 4 }],
        connectPort: () => { dialed = true; return 1; },
      }),
    );
    expect(msg).toBe("the address is not public");
    expect(dialed).toBe(false);
  });
  it("refuses special names before any lookup", async () => {
    for (const host of ["localhost", "a.localhost", "printer.local", "db.internal", "box.tailnet-abc.ts.net", "LOCALHOST.", "intranet"]) {
      let looked = false;
      const msg = await refusal(fetchPublicImage(`http://${host}/x.png`, { resolve: async () => { looked = true; return [{ address: "8.8.8.8", family: 4 }]; } }));
      expect(msg, host).toBe("the address is not public");
      expect(looked, host).toBe(false);
    }
  });
  it("refuses the app's own address with the address message", async () => {
    expect(await refusal(fetchPublicImage("http://127.0.0.1:5590/"))).toBe("the address is not public");
    expect(await refusal(fetchPublicImage("http://2130706433/x.png"))).toBe("the address is not public");
    expect(await refusal(fetchPublicImage("http://0x7f.1/x.png"))).toBe("the address is not public");
  });
});

describe("URL rules", () => {
  it("refuses port 8080, userinfo, non-http schemes and long addresses", async () => {
    expect(await refusal(fetchPublicImage("http://img.test:8080/png", deps()))).toBe("only ports 80 and 443");
    expect(await refusal(fetchPublicImage("http://user:pw@img.test/png", deps()))).toBe("the address may not carry a user name or password");
    expect(await refusal(fetchPublicImage("file:///etc/passwd", deps()))).toBe("only http and https addresses");
    expect(await refusal(fetchPublicImage("ftp://img.test/x.png", deps()))).toBe("only http and https addresses");
    expect(await refusal(fetchPublicImage(`http://img.test/${"a".repeat(2050)}`, deps()))).toBe("the address is longer than 2,048 characters");
  });
});

describe("fixture fetches", () => {
  it("fetches a PNG over http", async () => {
    const out = await fetchPublicImage("http://img.test/png", deps());
    expect(out).toMatchObject({ ext: "png", width: 4, height: 3 });
  });
  it("sends Accept image/*, identity encoding, a fixed UA and no cookie or referrer", async () => {
    let seen: http.IncomingHttpHeaders = {};
    const s = httpServer((req, res) => { seen = req.headers; res.writeHead(200); res.end(png()); });
    const port = await listen(s);
    await fetchPublicImage("http://img.test/png", deps({ connectPort: () => port }));
    s.close();
    expect(seen).toMatchObject({ accept: "image/*", "accept-encoding": "identity", host: "img.test" });
    expect(seen["user-agent"]).toMatch(/^StashHouse-Assistant\//);
    expect(seen.cookie).toBeUndefined();
    expect(seen.referer).toBeUndefined();
  });
  it("succeeds over HTTPS to an IPv6-only name with a valid certificate", async () => {
    const out = await fetchPublicImage("https://img.test/png", deps());
    expect(out.ext).toBe("png");
  });
  it("refuses a certificate for another name", async () => {
    expect(await refusal(fetchPublicImage("https://img.test/png", deps({ connectPort: () => otherPort })))).toBe("the site's certificate is not valid for its name");
  });
  it("refuses a certificate it has no CA for (no custom CA outside tests)", async () => {
    expect(await refusal(fetchPublicImage("https://img.test/png", deps({ ca: undefined })))).toBe("the site's certificate is not valid for its name");
  });
  it("refuses redirects to 127.0.0.1, 169.254.169.254, the tailnet and file:", async () => {
    for (const to of ["http://127.0.0.1/png", "http://169.254.169.254/latest/meta-data/", "http://box.tail1234.ts.net/png", "http://100.100.100.100/png"])
      // A short deadline: with a range missing, the dial times out and the test fails on the message, not on its timeout.
      expect(await refusal(fetchPublicImage(`http://img.test/redirect?to=${encodeURIComponent(to)}`, deps({ deadlineMs: 1500 }))), to).toBe("the address is not public");
    expect(await refusal(fetchPublicImage(`http://img.test/redirect?to=${encodeURIComponent("file:///etc/passwd")}`, deps()))).toBe("only http and https addresses");
  });
  it("resolves each hop once and connects to the first answer of that hop, across a redirect to a second name", async () => {
    // Each name gives two answers on its first lookup and the other order on any later one, so a second lookup or a
    // dial to any answer but the first would show up in `dialed`.
    const answers: Record<string, string[][]> = { "img.test": [["::1", "127.0.0.1"], ["127.0.0.1"]], "second.test": [["127.0.0.1", "::1"], ["::1"]] };
    const lookups: string[] = [];
    const answer = async (host: string) => {
      const n = lookups.filter((h) => h === host).length;
      lookups.push(host);
      return (answers[host]![Math.min(n, 1)]!).map((address) => ({ address, family: (address.includes(":") ? 6 : 4) as 4 | 6 }));
    };
    const dialed: string[] = [];
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const host = (req.headers.host ?? "").split(":")[0]!;
      dialed.push(`${host} ${req.socket.localAddress}`);
      if (host === "img.test") res.writeHead(302, { location: "http://second.test/png" }).end();
      else res.writeHead(200).end(png());
    };
    // The same port on both loopback addresses: the address a hop dials is the one that answers it.
    const v6 = httpServer(handler);
    const port = await listen(v6);
    const v4 = httpServer(handler);
    await new Promise<void>((ok) => v4.listen(port, "127.0.0.1", ok));
    try {
      const isBlocked = (ip: string) => (ip === "::1" || ip === "127.0.0.1" ? false : isBlockedAddress(ip));
      const out = await fetchPublicImage("http://img.test/start", deps({ resolve: answer, isBlocked, connectPort: () => port }));
      expect(out.ext).toBe("png");
    } finally {
      v6.close();
      v4.close();
    }
    expect(lookups).toEqual(["img.test", "second.test"]);
    expect(dialed).toEqual(["img.test ::1", "second.test 127.0.0.1"]);
  });
  it("refuses a redirect to another port", async () => {
    expect(await refusal(fetchPublicImage(`http://img.test/redirect?to=${encodeURIComponent("http://img.test:8080/x.png")}`, deps()))).toBe("only ports 80 and 443");
  });
  it("keeps one deadline over the whole fetch: lookups, two redirects and a late body together pass it", async () => {
    const slowResolve = async (host: string) => { await sleep(150); return fixtureResolve(host); };
    const url = `http://img.test/redirect?to=${encodeURIComponent(`/redirect?to=${encodeURIComponent("/late")}`)}`;
    // Each step is shorter than 700 ms; the three lookups (450 ms) and the body (400 ms) together are not.
    expect(await refused(fetchPublicImage(url, deps({ resolve: slowResolve, deadlineMs: 700 })))).toEqual({ status: 504, message: "timed out after 15 seconds" });
    expect((await fetchPublicImage(url, deps({ resolve: slowResolve, deadlineMs: 3000 }))).ext).toBe("png");
  });
  it("a body cut by the server gives the fixed text, with the detail only in the server log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await refused(fetchPublicImage("http://img.test/reset?token=secret-ish", deps()))).toEqual({ status: 502, message: "the download failed" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-ish");
    } finally {
      warn.mockRestore();
    }
  });
  it("refuses https to http, and allows 3 redirects but not 4", async () => {
    expect(await refusal(fetchPublicImage(`https://img.test/redirect?to=${encodeURIComponent("http://img.test/png")}`, deps()))).toBe("a redirect from https to http is refused");
    expect((await fetchPublicImage("http://img.test/chain?n=2", deps())).ext).toBe("png");
    expect(await refusal(fetchPublicImage("http://img.test/chain?n=3", deps()))).toBe("more than 3 redirects");
  });
  it("refuses 26 MiB with no Content-Length", async () => {
    expect(await refusal(fetchPublicImage("http://img.test/big", deps()))).toBe("larger than 25 MB");
  });
  it("refuses a slow body past the deadline", async () => {
    expect(await refusal(fetchPublicImage("http://img.test/slow", deps({ deadlineMs: 400 })))).toBe("timed out after 15 seconds");
  });
  it("refuses gzip, HTML with an image type, SVG, a 20,000 px PNG and a non-200 answer", async () => {
    expect(await refusal(fetchPublicImage("http://img.test/gzip", deps()))).toBe("compressed responses are refused (Content-Encoding)");
    expect(await refusal(fetchPublicImage("http://img.test/html", deps()))).toBe("not an image (PNG, JPEG, WebP, GIF or AVIF)");
    expect(await refusal(fetchPublicImage("http://img.test/svg", deps()))).toBe("not an image (PNG, JPEG, WebP, GIF or AVIF)");
    expect(await refusal(fetchPublicImage("http://img.test/huge", deps()))).toBe("the image is larger than 16,384 px a side or 100 megapixels");
    expect(await refusal(fetchPublicImage("http://img.test/status", deps()))).toBe("the server answered 404, not 200");
  });
  it("stops reading the endless body of a refused status or a redirect once the fetch settles", async () => {
    const closedSoon = async (tag: string) => {
      const closed = endlessClosed.get(tag);
      expect(closed).toBeDefined();
      return Promise.race([closed!.then(() => true), sleep(1000).then(() => false)]);
    };
    expect(await refusal(fetchPublicImage("http://img.test/endless?status=404&tag=a", deps()))).toBe("the server answered 404, not 200");
    expect(await closedSoon("a")).toBe(true);
    expect((await fetchPublicImage("http://img.test/endless?status=302&tag=b", deps())).ext).toBe("png");
    expect(await closedSoon("b")).toBe(true);
  });
});

describe("header sizes", () => {
  it("reads PNG, GIF, JPEG and WebP sizes and applies the side and pixel caps", () => {
    expect(headerSize(png(640, 480), "png")).toEqual({ width: 640, height: 480 });
    expect(headerSize(gif(30, 20), "gif")).toEqual({ width: 30, height: 20 });
    expect(headerSize(jpeg(1200, 800), "jpg")).toEqual({ width: 1200, height: 800 });
    expect(headerSize(webpVp8x(5000, 3000), "webp")).toEqual({ width: 5000, height: 3000 });
    expect(checkImageBytes(gif(16_384, 6_000)).width).toBe(16_384);
    expect(() => checkImageBytes(gif(16_385, 1))).toThrow("16,384");
    expect(() => checkImageBytes(png(12_000, 9_000))).toThrow("100 megapixels");
  });
});

describe("load", () => {
  it("allows 2 fetches at once per token and 4 per process", () => {
    const a1 = takeFetchSlot("cr_a"), a2 = takeFetchSlot("cr_a");
    expect(a1 && a2).toBeTruthy();
    expect(takeFetchSlot("cr_a")).toBeNull();
    const b1 = takeFetchSlot("cr_b"), b2 = takeFetchSlot("cr_b");
    expect(takeFetchSlot("cr_c")).toBeNull();
    a1!();
    a1!();
    const a3 = takeFetchSlot("cr_a");
    expect(a3).toBeTruthy();
    for (const r of [a2, a3, b1, b2]) r!();
    expect(FETCH_CONCURRENCY).toEqual({ perToken: 2, perProcess: 4 });
  });
});

describe("proxy environment", () => {
  it("ignores HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY and NODE_USE_ENV_PROXY, for http and https", async () => {
    let proxied = 0;
    const proxy = httpServer((_req, res) => { proxied += 1; res.writeHead(502); res.end(); });
    proxy.on("connect", (_req, socket) => { proxied += 1; socket.destroy(); });
    const proxyPort = await listen(proxy);
    const dir = mkdtempSync(join(tmpdir(), "stash-asst-proxy-"));
    const script = join(dir, "child.mts");
    const fetcher = resolve(__dirname, "../../src/assistant-server/fetch-image.ts");
    writeFileSync(
      script,
      `import http from "node:http";
import { fetchPublicImage } from ${JSON.stringify(fetcher)};
import https from "node:https";
const deps = { resolve: async () => [{ address: "::1", family: 6 }], isBlocked: (ip) => ip !== "::1", ca: ${JSON.stringify(certs.ca)}, connectPort: (p) => (p === 443 ? ${httpsPort} : ${httpPort}) };
// Control: the global agents do use the proxy in this environment.
const viaGlobal = await new Promise((ok) => { const r = http.get("http://img.test/png", (res) => { res.resume(); ok(res.statusCode); }); r.on("error", () => ok("error")); });
const viaGlobalHttps = await new Promise((ok) => { const r = https.get("https://img.test/png", { ca: deps.ca }, (res) => { res.resume(); ok(res.statusCode); }); r.on("error", () => ok("error")); });
const out = await fetchPublicImage("http://img.test/png", deps).then((o) => o.ext, (e) => "refused: " + e.message);
const outHttps = await fetchPublicImage("https://img.test/png", deps).then((o) => o.ext, (e) => "refused: " + e.message);
console.log(JSON.stringify({ viaGlobal, viaGlobalHttps, out, outHttps }));
`,
    );
    const proxyUrl = `http://[::1]:${proxyPort}`;
    const tsx = resolve(__dirname, "../../../../packages/agent/node_modules/.bin/tsx");
    // Async: the fixture servers live in this process and must keep answering while the child runs.
    const run = await new Promise<{ status: number; stdout: string; stderr: string }>((ok) =>
      execFile(
        tsx,
        [script],
        {
          cwd: resolve(__dirname, "../.."),
          env: { PATH: process.env.PATH, HOME: process.env.HOME, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NO_PROXY: "", NODE_USE_ENV_PROXY: "1" } as unknown as NodeJS.ProcessEnv,
          encoding: "utf8",
          timeout: 60_000,
        },
        (error, stdout, stderr) => ok({ status: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      ),
    );
    proxy.closeAllConnections();
    proxy.close();
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout.trim().split("\n").at(-1)!);
    expect(result.out).toBe("png");
    expect(result.outHttps).toBe("png");
    // The control requests went through the proxy (502 from it for http, a CONNECT it cut for https); the fetcher's did not.
    expect(result.viaGlobal).toBe(502);
    expect(result.viaGlobalHttps).toBe("error");
    expect(proxied).toBe(2);
  }, 90_000);
});
