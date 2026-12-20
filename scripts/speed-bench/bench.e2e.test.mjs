// Run with: node --test scripts/speed-bench/bench.e2e.test.mjs
// The review's reproductions against the real CLI: a scratch copy of the bench beside fixture web and sync
// servers (no Next, no library), real curl and real headless Chromium. Synthetic data only. Skipped when
// Playwright's Chromium is not installed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { benchDist } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");

let playwrightDir = null, chromiumOk = false;
try {
  const req = createRequire(join(REPO, "packages/maker/package.json"));
  playwrightDir = dirname(req.resolve("playwright-core/package.json"));
  const exe = process.env.STASH_CHROMIUM_PATH || req("playwright-core").chromium.executablePath();
  chromiumOk = !!exe && existsSync(exe);
} catch {}

const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });

const WEB_FIXTURE = (cfg) => `#!${process.execPath}
const http = require("http"), net = require("net"), fs = require("fs");
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfg)}, "utf8"));
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const tellSync = (m) => { const s = net.connect(Number(process.env.STASH_SYNC_PORT), "127.0.0.1", () => s.end(m + "\\n")); s.on("error", () => {}); };
const send = (res, status, type, body) => { res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) }); res.end(body); };
http.createServer((req, res) => {
  const browser = /HeadlessChrome/.test(req.headers["user-agent"] || "");
  const path = new URL(req.url, "http://x").pathname;
  if (browser && path === "/" && cfg.onBrowser) tellSync(cfg.onBrowser);
  if (path === "/favicon.ico") return send(res, 200, "image/x-icon", "");
  if (path === "/" && cfg.redirectRoot) { res.writeHead(302, { location: "/elsewhere", "content-length": 0 }); return res.end(); }
  if (path === "/" && cfg.scriptRedirect) return send(res, 200, "text/html", "<html><body><script>location.replace('/elsewhere')</script></body></html>");
  if (path === "/") return send(res, browser && cfg.browserStatus ? cfg.browserStatus : 200, "text/html", "<html><body><h1>fixture</h1><script>fetch('/api/items')</script></body></html>");
  if (path === "/elsewhere") return send(res, 200, "text/html", "<html><body>elsewhere</body></html>");
  if (path === "/api/items") return send(res, 200, "application/json", '{"items":[]}');
  send(res, 404, "text/plain", "");
}).listen(port, "127.0.0.1");
`;

const SYNC_FIXTURE = `#!${process.execPath}
const net = require("net");
const srv = net.createServer((s) => s.on("data", (d) => { const m = d.toString().trim(); if (m === "exit") process.exit(9); if (m === "close") srv.close(); }));
srv.listen(Number(process.env.STASH_SYNC_PORT), "127.0.0.1");
setInterval(() => {}, 1000);
`;

describe("CLI replays of the review's cases", { skip: chromiumOk ? false : "Playwright Chromium not installed" }, () => {
  const fx = mkdtempSync(join(tmpdir(), "speed-bench-e2e-"));
  const cfgFile = join(fx, "fixture.json");
  const bench = join(fx, "scripts/speed-bench/bench.mjs");
  const results = join(fx, "scripts/speed-bench/results");
  const firstLoad = join(results, "first-load-api.json");
  let env;
  after(() => rmSync(fx, { recursive: true, force: true }));

  before(async () => {
    mkdirSync(dirname(bench), { recursive: true });
    for (const f of ["bench.mjs", "lib.mjs", "modes.mjs"]) copyFileSync(join(HERE, f), join(dirname(bench), f));
    const web = join(fx, "apps/web");
    mkdirSync(join(web, "src/app/api/items"), { recursive: true });
    writeFileSync(join(web, "src/app/page.tsx"), "export default function Page() { return null; }\n");
    writeFileSync(join(web, "src/app/api/items/route.ts"), "export async function GET() {}\n");
    const bin = (file, body) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); chmodSync(file, 0o755); };
    bin(join(web, "node_modules/.bin/next"), WEB_FIXTURE(cfgFile));
    bin(join(fx, "apps/sync/node_modules/.bin/tsx"), SYNC_FIXTURE);
    writeFileSync(join(benchDist(web, { create: true }), "BUILD_ID"), "fixture");
    mkdirSync(join(fx, "packages/maker/node_modules"), { recursive: true });
    writeFileSync(join(fx, "packages/maker/package.json"), '{"name":"maker-fixture"}');
    symlinkSync(playwrightDir, join(fx, "packages/maker/node_modules/playwright-core"));
    mkdirSync(join(fx, "data"));
    writeFileSync(join(fx, "data/library.json"), JSON.stringify({ version: 1, boards: [], items: [] }));
    mkdirSync(join(fx, "snap"));
    const db = new DatabaseSync(join(fx, "snap/stash.db"));
    db.exec(`CREATE TABLE schema_migrations(version TEXT, receipt_digest TEXT); INSERT INTO schema_migrations VALUES ('workspace-store-v1', 'd1');
      CREATE TABLE saves(board_id TEXT); CREATE TABLE items(id TEXT); CREATE TABLE canvases(id TEXT, deleted_at TEXT); CREATE TABLE makes(id TEXT, canvas_id TEXT, make_type TEXT, rev INTEGER);`);
    db.close();
    writeFileSync(join(fx, "snap/canvas.db"), "");
    mkdirSync(results);
    writeFileSync(firstLoad, JSON.stringify({ "/": ["/api/items"], "media:/": [] }));
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("STASH_") || k === "STASH_CHROMIUM_PATH"));
    env = { ...base, STASH_BENCH_WEB_PORT: String(await freePort()), STASH_BENCH_SYNC_PORT: String(await freePort()), STASH_BENCH_SNAPSHOT: join(fx, "snap"), STASH_DATA_HOME: join(fx, "data"), STASH_BENCH_WARM: "0", STASH_BENCH_HITS: "1" };
  });

  const cli = (cfg, ...args) => {
    writeFileSync(cfgFile, JSON.stringify(cfg));
    return new Promise((ok) => execFile(process.execPath, [bench, ...args], { env, timeout: 120000 }, (err, stdout, stderr) => ok({ code: err ? err.code : 0, stdout, stderr })));
  };
  const report = (label) => JSON.parse(readFileSync(join(results, label, "results.json"), "utf8"));

  it("a healthy run with vitals passes (control)", async () => {
    const r = await cli({}, "run", "--label", "normal", "--vitals");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(report("normal").serverProblems, []);
    assert.ok(report("normal").vitals[0].ttfb != null);
  });

  it("sync exiting during vitals fails the run, and diff rejects that report", async () => {
    const r = await cli({ onBrowser: "exit" }, "run", "--label", "lateSync", "--vitals");
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /\[server-exit\] servers: sync exited early \(9\)/);
    assert.deepEqual(report("lateSync").results.map((x) => x.ok), ["yes", "yes"], "the timed rows themselves passed");
    for (const pair of [["normal", "lateSync"], ["lateSync", "normal"], ["lateSync", "lateSync"]]) {
      const d = await cli({}, "diff", ...pair);
      assert.equal(d.code, 1, `diff ${pair}: ${d.stderr}`);
      assert.match(d.stderr, /\[server-exit\]/);
    }
    assert.equal((await cli({}, "diff", "normal", "normal")).code, 0);
  });

  it("sync that stops listening during vitals fails the run", async () => {
    const r = await cli({ onBrowser: "close" }, "run", "--label", "syncClosed", "--vitals");
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /\[server-down\] servers: sync not accepting connections/);
  });

  it("vitals of a browser-only 500 fail the run and keep no timings", async () => {
    const r = await cli({ browserStatus: 500 }, "run", "--label", "vit500", "--vitals");
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /\[status\] vitals \/: status 500/);
    const v = report("vit500").vitals[0];
    assert.equal(v.status, 500);
    assert.equal(v.fcp, undefined);
    assert.equal(v.lcp, undefined);
  });

  it("a redirected page fails discovery and leaves the discovery file unchanged", async () => {
    const before = readFileSync(firstLoad, "utf8");
    const r = await cli({ redirectRoot: true }, "discover");
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /\[redirect\] \/: redirected: 302 \/ → 200 \/elsewhere/);
    assert.equal(readFileSync(firstLoad, "utf8"), before);
  });

  it("a page that navigates itself away by script fails discovery", async () => {
    const before = readFileSync(firstLoad, "utf8");
    const r = await cli({ scriptRedirect: true }, "discover");
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /\[redirect\] \/: page navigated itself to \/elsewhere/);
    assert.equal(readFileSync(firstLoad, "utf8"), before);
  });

  it("a clean discovery records the page's API call (control)", async () => {
    const r = await cli({}, "discover");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(firstLoad, "utf8"))["/"], ["/api/items"]);
  });
});
