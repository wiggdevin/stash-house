#!/usr/bin/env node
/**
 * Server response-time bench for the production web build (see README.md).
 *
 *   node scripts/speed-bench/bench.mjs build              next build with the bench sync URL baked in
 *   node scripts/speed-bench/bench.mjs discover           headless first load of every page; records its GET /api calls
 *   node scripts/speed-bench/bench.mjs run --label NAME   cold hit, 5 warm-up + 30 timed hits per route, optional --vitals
 *   node scripts/speed-bench/bench.mjs diff A B           compare two runs (p50/p95 table and API body equality)
 *
 * Every run copies the snapshot databases into a fresh temp dir, starts its own web and sync
 * servers on the bench ports, and stops them by PID before it exits. Results and response
 * bodies go to scripts/speed-bench/results/ (gitignored: they hold library data).
 *
 * This file holds the real servers, curl, browser and lookups; the commands and the pass/fail rule
 * live in modes.mjs and lib.mjs.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BENCH_DIST, benchDist, BenchError, checkGeneratedFile, checkTree, curlGet, medianVitals, portOpen, prepareSnapshot, r2, removeTemp, startServer, stopServer } from "./lib.mjs";
import { main } from "./modes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const WEB = join(ROOT, "apps/web");
const SYNC = join(ROOT, "apps/sync");
const APP = join(WEB, "src/app");
const RESULTS = join(HERE, "results");
const WEB_PORT = Number(process.env.STASH_BENCH_WEB_PORT ?? 6120);
const SYNC_PORT = Number(process.env.STASH_BENCH_SYNC_PORT ?? 6121);
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const SYNC_URL = `ws://127.0.0.1:${SYNC_PORT}`;
/** Fresh-context browser loads per page under --vitals; each number is their median. */
const VITAL_LOADS = Math.max(1, Math.trunc(Number(process.env.STASH_BENCH_VITALS ?? 5)) || 5);

/** Throws so withServers() always reaches its cleanup; main() prints it and returns 2. */
function die(msg) { throw new BenchError(msg); }

function benchEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (k.startsWith("STASH_") && !(k in extra) && !["STASH_DATA_HOME", "STASH_CHROMIUM_PATH", "STASH_ENABLE_BYOA"].includes(k) && !k.startsWith("STASH_BENCH_")) delete env[k];
  return {
    ...env,
    NODE_ENV: "production",
    STASH_AUTH_MODE: "open",
    STASH_GEN_PROVIDER: "mock",
    STASH_WEB_PORT: String(WEB_PORT),
    STASH_SYNC_PORT: String(SYNC_PORT),
    STASH_SYNC_URL: SYNC_URL,
    NEXT_PUBLIC_STASH_SYNC_URL: SYNC_URL,
    STASH_SYNC_ORIGINS: `${BASE},http://localhost:${WEB_PORT}`,
    NEXT_TELEMETRY_DISABLED: "1",
    // The bench's own build folder, checked by benchDist() before every build and start (never the shared .next).
    STASH_NEXT_DIST: BENCH_DIST,
    ...extra,
  };
}

/* ---------------- route enumeration ---------------- */

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

/** URL pattern for an app-router file, or null for slots and interceptors that never render on their own. */
function patternFor(file) {
  const segs = relative(APP, dirname(file)).split(sep).filter(Boolean);
  if (segs.some((s) => s.startsWith("@") || s.startsWith("(."))) return null;
  return "/" + segs.filter((s) => !(s.startsWith("(") && s.endsWith(")"))).join("/");
}

function enumerateRoutes() {
  const files = walk(APP);
  const pages = files.filter((f) => f.endsWith("/page.tsx")).map(patternFor).filter((p) => p !== null).sort();
  const gets = files.filter((f) => f.endsWith("/route.ts"))
    .filter((f) => /export\s+(?:async\s+)?(?:function|const)\s+GET\b|export\s*\{[^}]*\bGET\b/.test(readFileSync(f, "utf8")))
    .map(patternFor).filter((p) => p !== null).sort();
  return { pages, gets };
}

/* ---------------- runtime IDs (never committed) ---------------- */

function readIds(dbDir) {
  const home = process.env.STASH_DATA_HOME;
  if (!home || !existsSync(join(home, "library.json"))) die("set STASH_DATA_HOME to the read-only library folder");
  const lib = JSON.parse(readFileSync(join(home, "library.json"), "utf8"));
  const db = new DatabaseSync(join(dbDir, "stash.db"), { readOnly: true });
  const one = (sql) => db.prepare(sql).get();
  let userBoard, userItem, canvas, siteMake, inspiration, motion;
  // A feature whose table this database does not hold yet has no page to time.
  const optional = (sql) => { try { return one(sql)?.id; } catch (e) { if (/no such table/.test(String(e?.message))) return undefined; throw e; } };
  try {
    userBoard = one("select board_id id from saves group by board_id order by count(*) desc limit 1")?.id;
    userItem = one("select id from items order by rowid desc limit 1")?.id;
    canvas = one("select c.id from canvases c left join makes m on m.canvas_id=c.id where c.deleted_at is null group by c.id order by count(m.id) desc limit 1")?.id;
    siteMake = one("select id from makes where make_type='site' order by rev desc limit 1")?.id;
    inspiration = optional("select id from inspiration_collections order by updated_at desc limit 1");
    motion = optional("select id from motion_projects order by updated_at desc limit 1");
  } finally { db.close(); }
  const libBoard = [...lib.boards].sort((a, b) => lib.items.filter((i) => i.boards?.includes(b.id)).length - lib.items.filter((i) => i.boards?.includes(a.id)).length)[0]?.id;
  const tags = new Map();
  for (const it of lib.items) for (const t of it.tags ?? []) tags.set(t, (tags.get(t) ?? 0) + 1);
  const tag = [...tags].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { libBoard, userBoard, libItem: lib.items[0]?.id, userItem, canvas, siteMake, inspiration, motion, tag };
}

/* ---------------- servers ---------------- */

const portFree = (port) => new Promise((ok) => {
  const s = net.connect({ port, host: "127.0.0.1" });
  s.once("connect", () => { s.destroy(); ok(false); });
  s.once("error", () => ok(true));
});

async function prepare() {
  for (const p of [WEB_PORT, SYNC_PORT]) if (!(await portFree(p))) die(`port ${p} is in use`);
  // Copies both DBs and adds an empty media store with its layout marker; removes the copy itself on any error.
  // Media files are not copied: the bench times HTML and JSON responses, not image bytes.
  const tmp = prepareSnapshot(process.env.STASH_BENCH_SNAPSHOT);
  return { tmp, env: benchEnv({ STASH_DB: join(tmp, "stash.db"), STASH_CANVAS_DB: join(tmp, "canvas.db"), STASH_STORE_MEDIA: join(tmp, "store") }) };
}

/** Both servers must be up: sync accepting connections, web answering, neither exited. */
async function waitReady(procs, ms = 60000) {
  const end = Date.now() + ms;
  let syncUp = false, webUp = false;
  while (Date.now() < end) {
    const bad = procs.map((p) => p.problem()).filter(Boolean);
    if (bad.length) die(`server failed to start: ${bad.join("; ")}`);
    syncUp ||= await portOpen(SYNC_PORT);
    webUp ||= await webAnswers();
    if (syncUp && webUp) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  die(`servers not ready within ${ms} ms (sync ${syncUp ? "up" : "down"}, web ${webUp ? "up" : "down"})`);
}

async function webAnswers() {
  try { const r = await fetch(`${BASE}/favicon.ico`, { redirect: "manual", signal: AbortSignal.timeout(5000) }); await r.arrayBuffer(); return true; } catch { return false; }
}

/**
 * Starts both servers, runs fn, probes both once more, then stops them and waits for them to exit.
 * Server problems are read only after that: any exit before the stop request (recorded the moment it
 * happens, so an exit during the final probes counts) or a start error, plus either final probe failing.
 * Returns { value, serverProblems }.
 */
async function withServers(fn) {
  const dist = benchDist(WEB);
  if (!existsSync(join(dist, "BUILD_ID"))) die("no production build; run `bench.mjs build` first");
  // next start writes into its build folder too; refuse anything it could write through.
  checkTree(dist, { packagesDir: join(ROOT, "node_modules") });
  const { tmp, env } = await prepare();
  const procs = [];
  let cleaned = false, logDir = null;
  const cleanup = () => { if (cleaned) return; cleaned = true; procs.forEach((p) => stopServer(p)); removeTemp(tmp); };
  process.once("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { cleanup(); process.exit(130); });
  let value;
  const probes = [];
  try {
    procs.push(startServer("sync", join(SYNC, "node_modules/.bin/tsx"), ["src/index.ts"], SYNC, env, join(tmp, "sync.log")));
    procs.push(startServer("web", join(WEB, "node_modules/.bin/next"), ["start", "--hostname", "127.0.0.1", "--port", String(WEB_PORT)], WEB, env, join(tmp, "web.log")));
    const t0 = Date.now();
    await waitReady(procs);
    value = await fn({ env, ready: Date.now() - t0, keepLogs: (dir) => { logDir = dir; } });
    if (!(await portOpen(SYNC_PORT))) probes.push("sync not accepting connections at the end of the run");
    if (!(await webAnswers())) probes.push("web not answering at the end of the run");
  } finally {
    await Promise.all(procs.map((p) => stopServer(p)));
    if (logDir) for (const p of procs) { try { p.saveLog(); cpSync(join(tmp, `${p.benchName}.log`), join(logDir, `${p.benchName}.log`)); } catch {} }
    cleanup();
  }
  return { value, serverProblems: [...procs.map((p) => p.problem()).filter(Boolean), ...probes] };
}

/* ---------------- browser ---------------- */

async function chromium() {
  const req = createRequire(join(ROOT, "packages/maker/package.json"));
  const { chromium: c } = req("playwright-core");
  return c.launch({ headless: true, executablePath: process.env.STASH_CHROMIUM_PATH || undefined });
}

/**
 * The one navigation helper for discovery and vitals. The document load is strict; the record keeps every
 * document response in the redirect chain (goto returns only the last), so a redirect is never mistaken
 * for the page itself.
 */
async function navigate(page, t) {
  const nav = { name: t.name, path: t.path, status: null, chain: [] };
  try {
    const res = await page.goto(BASE + t.path, { waitUntil: "load", timeout: 30000 });
    if (!res) { nav.error = "no document response"; return nav; }
    const reqs = [];
    for (let r = res.request(); r; r = r.redirectedFrom()) reqs.unshift(r);
    for (const r of reqs) { const u = new URL(r.url()); nav.chain.push({ path: u.pathname + u.search, status: (await r.response())?.status() ?? null }); }
    nav.status = res.status();
  } catch (e) { nav.error = e.message.split("\n")[0]; }
  return nav;
}

/**
 * Records every main-frame document response from before the first request to the last measurement:
 * HTTP redirect hops, script or meta-refresh redirects and reloads (to the same URL too). A page that
 * passes has exactly one, and it has an expected status.
 */
function watchDocuments(page) {
  // Keyed by request, so a navigation that started but has no response yet still shows (status null).
  const docs = new Map();
  const main = (q) => { try { return q.isNavigationRequest() && q.frame() === page.mainFrame(); } catch { return false; } };
  const where = (url) => { const u = new URL(url); return u.origin === BASE ? u.pathname + u.search : u.origin + u.pathname; };
  page.on("request", (q) => { if (main(q)) docs.set(q, { path: where(q.url()), status: null }); });
  page.on("response", (r) => { const q = r.request(); if (main(q)) docs.set(q, { path: where(r.url()), status: r.status() }); });
  return docs;
}

/** Closes a load record: the documents seen so far, and where the page ended up if not where it was sent. */
function settle(nav, page, docs, t) {
  const now = new URL(page.url()), asked = new URL(BASE + t.path);
  const out = { ...nav, docs: [...docs.values()] };
  // A client-side route change (pushState) loads no document; the page's own URL still shows it.
  if (now.origin + now.pathname !== asked.origin + asked.pathname) out.landed = now.origin === asked.origin ? now.pathname : now.origin;
  return out;
}

async function openBrowser() {
  const browser = await chromium();
  return {
    close: () => browser.close(),
    async load(t, kind) {
      if (kind !== "vitals") return this.once(t, kind);
      const loads = [];
      for (let i = 0; i < VITAL_LOADS; i++) loads.push(await this.once(t, kind));
      return medianVitals(loads, BASE);
    },
    async once(t, kind) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      try {
        const page = await ctx.newPage();
        const docs = watchDocuments(page);
        const calls = new Set(), media = new Set(), other = new Map();
        if (kind === "discover") page.on("request", (r) => {
          const u = new URL(r.url());
          if (r.method() !== "GET" || u.origin !== BASE) return;
          if (u.pathname.startsWith("/api/")) calls.add(u.pathname + u.search);
          else if (/^\/(media\/library|export\/font)\//.test(u.pathname)) media.add(u.pathname + u.search);
          else if (!u.pathname.startsWith("/_next/") && u.pathname !== new URL(BASE + t.path).pathname) other.set(u.pathname.split("/")[1], (other.get(u.pathname.split("/")[1]) ?? 0) + 1);
        });
        else await page.addInitScript(() => {
          globalThis.__lcp = 0;
          new PerformanceObserver((l) => { for (const e of l.getEntries()) globalThis.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
        });
        const nav = await navigate(page, t);
        if (nav.error) return settle(nav, page, docs, t);
        // Network idle is best effort: some pages keep a connection open (the site preview).
        let note;
        await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => { note = "network not idle within 15 s; calls after that are not recorded"; });
        if (kind === "discover") {
          await page.waitForTimeout(1500);
          // Other same-origin first-load GETs (not timed), by path prefix only, so a gap in coverage shows up.
          return { ...settle(nav, page, docs, t), calls: [...calls], media: [...media], other: [...other].sort().map(([seg, n]) => `/${seg}/… ×${n}`), ...(note ? { note } : {}) };
        }
        await page.waitForTimeout(1000);
        const m = await page.evaluate(() => {
          const n = performance.getEntriesByType("navigation")[0];
          const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
          const scripts = performance.getEntriesByType("resource").filter((r) => r.initiatorType === "script" || /\.js(\?|$)/.test(r.name));
          return { ttfb: n?.responseStart ?? null, fcp, lcp: globalThis.__lcp || null, load: n?.loadEventEnd || null, jsFiles: scripts.length, jsEncodedBytes: scripts.reduce((s, r) => s + (r.encodedBodySize || 0), 0), jsDecodedBytes: scripts.reduce((s, r) => s + (r.decodedBodySize || 0), 0), htmlEncodedBytes: n?.encodedBodySize ?? null };
        }).catch((e) => ({ error: `measure failed: ${e.message.split("\n")[0]}` }));
        return { ...settle(nav, page, docs, t), ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "number" ? r2(v) : v])) };
      } finally { await ctx.close(); }
    },
  };
}

/* ---------------- build ---------------- */

async function build() {
  // Next also rewrites these two files in apps/web; check them before touching the current build.
  for (const f of ["next-env.d.ts", "tsconfig.json"]) checkGeneratedFile(join(WEB, f));
  // Build only into the verified bench folder, emptied first so nothing left in it (a link, a hard-linked
  // file) can send Next's writes elsewhere.
  benchDist(WEB, { create: true, fresh: true });
  const child = spawn(join(WEB, "node_modules/.bin/next"), ["build"], { cwd: WEB, env: benchEnv(), stdio: "inherit" });
  const code = await new Promise((ok) => child.on("exit", ok));
  return code ?? 1;
}

process.exitCode = await main(process.argv.slice(2), {
  env: process.env, results: RESULTS, webPort: WEB_PORT, syncPort: SYNC_PORT,
  routes: enumerateRoutes, ids: readIds, withServers, openBrowser, build,
  hit: (path, bodyFile) => curlGet(BASE + path, bodyFile),
  out: (s) => console.log(s), err: (s) => process.stderr.write(s), warn: (s) => process.stderr.write(`speed-bench: ${s}\n`),
});
