// @vitest-environment node
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FETCH_CONCURRENCY, FetchRefused, checkImageBytes, fetchPublicImage, headerSize, isBlockedAddress, takeFetchSlot, type FetchDeps } from "@/assistant-server/fetch-image";
import { gif, httpServer, httpsServer, jpeg, listen, makeCerts, png, webpVp8x, type Certs } from "./fixtures";

const refused = async (p: Promise<unknown>) => { try { await p; } catch (e) { if (e instanceof FetchRefused) return { status: e.status, message: e.message }; throw e; } throw new Error("expected a refusal"); };
const refusal = async (p: Promise<unknown>) => (await refused(p)).message;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let certs: Certs, httpPort = 0, httpsPort = 0, otherPort = 0;
const servers: { close(): void }[] = [], endlessClosed = new Map<string, Promise<number>>();
const fixtureResolve = async (h: string) => (h === "img.test" || h === "v6.test" ? [{ address: "::1", family: 6 as const }] : []);
const fixtureBlocked = (ip: string) => (ip === "::1" ? false : isBlockedAddress(ip));
const deps = (over: Partial<FetchDeps> = {}): FetchDeps => ({ resolve: fixtureResolve, isBlocked: fixtureBlocked, ca: certs.ca, connectPort: (p) => (p === 443 ? httpsPort : httpPort), ...over });

const routes = (scheme: "http" | "https") => (req: http.IncomingMessage, res: http.ServerResponse) => {
  const url = new URL(req.url ?? "/", `${scheme}://img.test`);
  const send = (type: string, body: Uint8Array | string, h: Record<string, string> = {}) => { res.writeHead(200, { "content-type": type, ...h }).end(body); };
  switch (url.pathname) {
    case "/png": return send("image/png", png(4, 3));
    case "/huge": return send("image/png", png(20_000, 20_000));
    case "/html": return send("image/png", "<!doctype html><html><body>not an image</body></html>");
    case "/svg": return send("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
    case "/gzip": return send("image/png", png(), { "content-encoding": "gzip" });
    case "/big": {
      res.writeHead(200, { "content-type": "image/png" });
      const mib = Buffer.alloc(1024 * 1024, 1); let sent = 0;
      const pump = () => { while (sent < 26) { sent++; if (!res.write(mib)) return void res.once("drain", pump); } res.end(); };
      res.on("error", () => {}); return pump();
    }
    case "/slow": res.writeHead(200, { "content-type": "image/png" }); res.write(Buffer.from(png()).subarray(0, 8)); return;
    case "/redirect": return void res.writeHead(302, { location: url.searchParams.get("to") ?? "/" }).end();
    case "/chain": { const n = Number(url.searchParams.get("n") ?? 0); return void res.writeHead(302, { location: n > 0 ? `/chain?n=${n - 1}` : "/png" }).end(); }
    case "/late": res.writeHead(200, { "content-type": "image/png" }); setTimeout(() => res.end(png(4, 3)), 400); return;
    case "/reset": res.writeHead(200, { "content-type": "image/png", "content-length": "1000" }); res.write(Buffer.from(png()).subarray(0, 8)); setTimeout(() => res.socket?.destroy(), 50); return;
    case "/endless": {
      const status = Number(url.searchParams.get("status") ?? 404);
      res.writeHead(status, status === 404 ? {} : { location: "/png" });
      const timer = setInterval(() => res.write(Buffer.alloc(1024, 1)), 10);
      endlessClosed.set(url.searchParams.get("tag") ?? "", new Promise((done) => res.on("close", () => { clearInterval(timer); done(Date.now()); })));
      res.on("error", () => {}); return;
    }
    default: res.writeHead(404).end();
  }
};

beforeAll(async () => {
  certs = makeCerts();
  const [a, b, c] = [httpServer(routes("http")), httpsServer(certs.good, routes("https")), httpsServer(certs.other, routes("https"))];
  [httpPort, httpsPort, otherPort] = await Promise.all([listen(a), listen(b), listen(c)]);
  for (const s of [a, b, c]) servers.push({ close: () => { s.closeAllConnections(); s.close(); } });
}, 30_000);
afterAll(() => servers.forEach((s) => s.close()));

describe("blocked ranges & URL rules", () => {
  const BLOCKED = [
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.9.9.9", "169.254.169.254",
    "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.168.1.1", "198.18.0.1", "198.19.255.255", "224.0.0.1", "239.1.1.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "64:ff9b::7f00:1", "64:ff9b::808:808", "2002:7f00:1::", "2002:808:808::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::127.0.0.1", "::a00:1", "ff02::1", "fe80::1%en0",
    "192.0.2.1", "192.88.99.1", "198.51.100.7", "203.0.113.9", "240.0.0.1", "255.255.255.254", "2001:0:4136:e378:8000:63bf:80ff:fffe",
    "64:ff9b:1::7f00:1", "::ffff:0:127.0.0.1", "fec0::1", "100::1", "2001:db8::1", "3fff::1", "2001:2::1", "2001:10::1", "2001:20::1", "2001:1ff:ffff::1", "3fff:fff:ffff::1",
  ];
  const PUBLIC = ["8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "192.0.1.1", "198.17.255.255", "198.20.0.1", "223.255.255.255", "2606:4700::1111", "2a00:1450:4001::1", "2001:4860:4860::8888", "::ffff:8.8.8.8", "2001:200::1", "3fff:1000::1", "3ff0::1"];

  it.each(BLOCKED)("refuses %s by literal and resolver", async (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
    if (!ip.includes("%")) expect(await refusal(fetchPublicImage(`http://${ip.includes(":") ? `[${ip}]` : ip}/x.png`))).toBe("the address is not public");
    expect(await refusal(fetchPublicImage("http://pub.example/x.png", { resolve: async () => [{ address: ip.split("%")[0]!, family: ip.includes(":") ? 6 : 4 }] }))).toBe("the address is not public");
  });
  it.each(PUBLIC)("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));

  it("refuses special hosts, empty labels, IPv4 zone ids, mixed records, alt IP forms, and bad URLs", async () => {
    for (const ip of ["1.2.3.4%x", "10.0.0.1%x"]) expect([isBlockedAddress(ip), await refusal(fetchPublicImage("http://pub.example/x.png", { resolve: async () => [{ address: ip, family: 4 }] }))]).toEqual([true, "the address is not public"]);
    for (const host of ["localhost..", "a..b.example", ".a.example", "img.test..", "localhost", "a.localhost", "printer.local", "db.internal", "box.tailnet-abc.ts.net", "LOCALHOST.", "intranet"]) {
      let looked = false;
      expect([await refusal(fetchPublicImage(`http://${host}/x.png`, deps({ resolve: async () => { looked = true; return [{ address: "8.8.8.8", family: 4 }]; } }))), looked], host).toEqual(["the address is not public", false]);
    }
    for (const u of ["http://0177.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f.0.0.1/", "http://127.0.0.1:5590/", "http://0x7f.1/x.png"]) expect(await refusal(fetchPublicImage(u)), u).toBe("the address is not public");
    let dialed = false;
    expect([await refusal(fetchPublicImage("http://mixed.example/x.png", { resolve: async () => [{ address: "93.184.215.14", family: 4 }, { address: "10.1.2.3", family: 4 }], connectPort: () => { dialed = true; return 1; } })), dialed]).toEqual(["the address is not public", false]);
    for (const [u, msg] of [
      ["http://[fe80::1%25en0]/", "the address is not a valid http or https URL"], ["http://img.test:8080/png", "only ports 80 and 443"],
      ["http://user:pw@img.test/png", "the address may not carry a user name or password"], ["file:///etc/passwd", "only http and https addresses"],
      ["ftp://img.test/x.png", "only http and https addresses"], [`http://img.test/${"a".repeat(2050)}`, "the address is longer than 2,048 characters"],
    ] as const) expect(await refusal(fetchPublicImage(u, deps())), u).toBe(msg);
  });
});

describe("fixture fetches, headers, redirects, sizes, slots, and proxy bypass", () => {
  it("fetches HTTP/HTTPS PNG, checks headers, TLS, redirects, caps, deadlines, DNS pin, header sizes, and slots", async () => {
    expect(await fetchPublicImage("http://img.test/png", deps())).toMatchObject({ ext: "png", width: 4, height: 3 });
    expect((await fetchPublicImage("https://img.test/png", deps())).ext).toBe("png");
    let seen: http.IncomingHttpHeaders = {};
    const hdrSrv = httpServer((req, res) => { seen = req.headers; res.writeHead(200).end(png()); }), pHdr = await listen(hdrSrv);
    await fetchPublicImage("http://img.test/png", deps({ connectPort: () => pHdr })); hdrSrv.close();
    expect(seen).toMatchObject({ accept: "image/*", "accept-encoding": "identity", host: "img.test" });
    expect([seen["user-agent"]?.startsWith("StashHouse-Assistant/"), seen.cookie, seen.referer]).toEqual([true, undefined, undefined]);

    for (const [u, d, msg] of [
      ["https://img.test/png", deps({ connectPort: () => otherPort }), "the site's certificate is not valid for its name"],
      ["https://img.test/png", deps({ ca: undefined }), "the site's certificate is not valid for its name"],
      ["http://img.test/redirect?to=" + encodeURIComponent("http://127.0.0.1/png"), deps({ deadlineMs: 1500 }), "the address is not public"],
      ["http://img.test/redirect?to=" + encodeURIComponent("http://169.254.169.254/latest/meta-data/"), deps({ deadlineMs: 1500 }), "the address is not public"],
      ["http://img.test/redirect?to=" + encodeURIComponent("http://box.tail1234.ts.net/png"), deps({ deadlineMs: 1500 }), "the address is not public"],
      ["http://img.test/redirect?to=" + encodeURIComponent("http://100.100.100.100/png"), deps({ deadlineMs: 1500 }), "the address is not public"],
      ["http://img.test/redirect?to=" + encodeURIComponent("file:///etc/passwd"), deps(), "only http and https addresses"],
      ["http://img.test/redirect?to=" + encodeURIComponent("http://img.test:8080/x.png"), deps(), "only ports 80 and 443"],
      ["https://img.test/redirect?to=" + encodeURIComponent("http://img.test/png"), deps(), "a redirect from https to http is refused"],
      ["http://img.test/chain?n=3", deps(), "more than 3 redirects"], ["http://img.test/big", deps(), "larger than 25 MB"],
      ["http://img.test/slow", deps({ deadlineMs: 400 }), "timed out after 15 seconds"], ["http://img.test/gzip", deps(), "compressed responses are refused (Content-Encoding)"],
      ["http://img.test/html", deps(), "not an image (PNG, JPEG, WebP, GIF or AVIF)"], ["http://img.test/svg", deps(), "not an image (PNG, JPEG, WebP, GIF or AVIF)"],
      ["http://img.test/huge", deps(), "the image is larger than 16,384 px a side or 100 megapixels"], ["http://img.test/status", deps(), "the server answered 404, not 200"],
    ] as const) expect(await refusal(fetchPublicImage(u, d)), u).toBe(msg);
    expect((await fetchPublicImage("http://img.test/chain?n=2", deps())).ext).toBe("png");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect([await refused(fetchPublicImage("http://img.test/reset?token=secret-ish", deps())), warn.mock.calls.length, JSON.stringify(warn.mock.calls).includes("secret-ish")]).toEqual([{ status: 502, message: "the download failed" }, 1, false]);
    } finally { warn.mockRestore(); }
    const slowResolve = async (h: string) => { await sleep(150); return fixtureResolve(h); };
    const chained = `http://img.test/redirect?to=${encodeURIComponent("/redirect?to=" + encodeURIComponent("/late"))}`;
    expect([await refused(fetchPublicImage(chained, deps({ resolve: slowResolve, deadlineMs: 700 }))), (await fetchPublicImage(chained, deps({ resolve: slowResolve, deadlineMs: 3000 }))).ext]).toEqual([{ status: 504, message: "timed out after 15 seconds" }, "png"]);
    const closedSoon = (tag: string) => Promise.race([endlessClosed.get(tag)!.then(() => true), sleep(1000).then(() => false)]);
    expect([await refusal(fetchPublicImage("http://img.test/endless?status=404&tag=a", deps())), await closedSoon("a"), (await fetchPublicImage("http://img.test/endless?status=302&tag=b", deps())).ext, await closedSoon("b")]).toEqual(["the server answered 404, not 200", true, "png", true]);

    const answers: Record<string, string[][]> = { "img.test": [["::1", "127.0.0.1"], ["127.0.0.1"]], "second.test": [["127.0.0.1", "::1"], ["::1"]] };
    const lookups: string[] = [], dialed: string[] = [];
    const answer = async (h: string) => { const n = lookups.filter((x) => x === h).length; lookups.push(h); return answers[h]![Math.min(n, 1)]!.map((address) => ({ address, family: (address.includes(":") ? 6 : 4) as 4 | 6 })); };
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => { const h = (req.headers.host ?? "").split(":")[0]!; dialed.push(`${h} ${req.socket.localAddress}`); if (h === "img.test") res.writeHead(302, { location: "http://second.test/png" }).end(); else res.writeHead(200).end(png()); };
    const v6 = httpServer(handler), port = await listen(v6), v4 = httpServer(handler);
    await new Promise<void>((ok) => v4.listen(port, "127.0.0.1", ok));
    try { expect((await fetchPublicImage("http://img.test/start", deps({ resolve: answer, isBlocked: (ip) => (ip === "::1" || ip === "127.0.0.1" ? false : isBlockedAddress(ip)), connectPort: () => port }))).ext).toBe("png"); }
    finally { v6.close(); v4.close(); }
    expect([lookups, dialed, headerSize(png(640, 480), "png"), headerSize(gif(30, 20), "gif"), headerSize(jpeg(1200, 800), "jpg"), headerSize(webpVp8x(5000, 3000), "webp"), checkImageBytes(gif(16_384, 6_000)).width])
      .toEqual([["img.test", "second.test"], ["img.test ::1", "second.test 127.0.0.1"], { width: 640, height: 480 }, { width: 30, height: 20 }, { width: 1200, height: 800 }, { width: 5000, height: 3000 }, 16_384]);
    expect(() => checkImageBytes(gif(16_385, 1))).toThrow("16,384"); expect(() => checkImageBytes(png(12_000, 9_000))).toThrow("100 megapixels");

    const a1 = takeFetchSlot("cr_a"), a2 = takeFetchSlot("cr_a"), b1 = takeFetchSlot("cr_b"), b2 = takeFetchSlot("cr_b");
    expect([Boolean(a1 && a2), takeFetchSlot("cr_a"), takeFetchSlot("cr_c"), FETCH_CONCURRENCY]).toEqual([true, null, null, { perToken: 2, perProcess: 4 }]);
    a1!(); a1!(); const a3 = takeFetchSlot("cr_a"); expect(Boolean(a3)).toBe(true);
    for (const r of [a2, a3, b1, b2]) r!();
  });

  it("ignores HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NODE_USE_ENV_PROXY", async () => {
    let proxied = 0;
    const proxy = httpServer((_req, res) => { proxied++; res.writeHead(502).end(); });
    proxy.on("connect", (_req, s) => { proxied++; s.destroy(); });
    const proxyPort = await listen(proxy), script = join(mkdtempSync(join(tmpdir(), "stash-asst-proxy-")), "child.mts"), fetcher = resolve(__dirname, "../../src/assistant-server/fetch-image.ts");
    writeFileSync(script, `import http from "node:http"; import https from "node:https"; import { fetchPublicImage } from ${JSON.stringify(fetcher)};
const deps = { resolve: async () => [{ address: "::1", family: 6 }], isBlocked: (ip) => ip !== "::1", ca: ${JSON.stringify(certs.ca)}, connectPort: (p) => (p === 443 ? ${httpsPort} : ${httpPort}) };
const viaGlobal = await new Promise((ok) => { const r = http.get("http://img.test/png", (res) => { res.resume(); ok(res.statusCode); }); r.on("error", () => ok("error")); });
const viaGlobalHttps = await new Promise((ok) => { const r = https.get("https://img.test/png", { ca: deps.ca }, (res) => { res.resume(); ok(res.statusCode); }); r.on("error", () => ok("error")); });
const out = await fetchPublicImage("http://img.test/png", deps).then((o) => o.ext, (e) => "refused: " + e.message);
const outHttps = await fetchPublicImage("https://img.test/png", deps).then((o) => o.ext, (e) => "refused: " + e.message);
console.log(JSON.stringify({ viaGlobal, viaGlobalHttps, out, outHttps }));`);
    const proxyUrl = `http://[::1]:${proxyPort}`, tsx = resolve(__dirname, "../../../../packages/agent/node_modules/.bin/tsx");
    const run = await new Promise<{ status: number; stdout: string; stderr: string }>((ok) =>
      execFile(tsx, [script], { cwd: resolve(__dirname, "../.."), env: { PATH: process.env.PATH, HOME: process.env.HOME, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NO_PROXY: "", NODE_USE_ENV_PROXY: "1" } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 60_000 }, (err, stdout, stderr) => ok({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr })),
    );
    proxy.closeAllConnections(); proxy.close();
    expect([run.status, JSON.parse(run.stdout.trim().split("\n").at(-1)!), proxied], run.stderr).toEqual([0, { viaGlobal: 502, viaGlobalHttps: "error", out: "png", outHttps: "png" }, 2]);
  }, 90_000);
});
