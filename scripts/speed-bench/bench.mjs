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
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { allowedCodes, BENCH_DIST, benchDist, BenchError, bodyHashOf, checkLabel, createResultDir, curlGet, diffReports, discoveryProblems, existingResultDir, hitCounts, portOpen, prepareSnapshot, r2, readReport, removeTemp, resultDir, resultsRoot, startServer, stopServer, summarize } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const WEB = join(ROOT, "apps/web");
const SYNC = join(ROOT, "apps/sync");
const APP = join(WEB, "src/app");
const RESULTS = join(HERE, "results");
const WEB_PORT = Number(process.env.STASH_BENCH_WEB_PORT ?? 6120);
const SYNC_PORT = Number(process.env.STASH_BENCH_SYNC_PORT ?? 6121);
const LIVE_PORTS = new Set([5340, 5341]);
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const SYNC_URL = `ws://127.0.0.1:${SYNC_PORT}`;
let WARM, HITS; // set from hitCounts() once the CLI starts, so a bad value exits 2 like any other error

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => args.includes(`--${name}`);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };

/** Throws so withServers() always reaches its cleanup; the top level prints it and exits 2. */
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

export function enumerateRoutes() {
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
  let userBoard, userItem, canvas, siteMake;
  try {
    userBoard = one("select board_id id from saves group by board_id order by count(*) desc limit 1")?.id;
    userItem = one("select id from items order by rowid desc limit 1")?.id;
    canvas = one("select c.id from canvases c left join makes m on m.canvas_id=c.id where c.deleted_at is null group by c.id order by count(m.id) desc limit 1")?.id;
    siteMake = one("select id from makes where make_type='site' order by rev desc limit 1")?.id;
  } finally { db.close(); }
  const libBoard = [...lib.boards].sort((a, b) => lib.items.filter((i) => i.boards?.includes(b.id)).length - lib.items.filter((i) => i.boards?.includes(a.id)).length)[0]?.id;
  const tags = new Map();
  for (const it of lib.items) for (const t of it.tags ?? []) tags.set(t, (tags.get(t) ?? 0) + 1);
  const tag = [...tags].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { libBoard, userBoard, libItem: lib.items[0]?.id, userItem, canvas, siteMake, tag };
}

/** Concrete page URLs: each pattern once, dynamic segments filled with real IDs. */
function pageTargets(pages, ids) {
  const out = [];
  const add = (name, path) => path && !path.includes("undefined") && out.push({ kind: "page", name, path });
  for (const p of pages) {
    if (p === "/b/[boardId]") { add("/b/[library board]", `/b/${encodeURIComponent(ids.libBoard)}`); add("/b/[user board]", ids.userBoard && `/b/${encodeURIComponent(ids.userBoard)}`); }
    else if (p === "/i/[itemId]") { add("/i/[library item]", `/i/${encodeURIComponent(ids.libItem)}`); add("/i/[user item]", ids.userItem && `/i/${encodeURIComponent(ids.userItem)}`); }
    else if (p === "/canvas/[canvasId]") add(p, ids.canvas && `/canvas/${encodeURIComponent(ids.canvas)}`);
    else if (p === "/makes/site/[makeId]") add(p, ids.siteMake && `/makes/site/${encodeURIComponent(ids.siteMake)}`);
    else if (p === "/search") { add("/search", "/search"); add("/search?q=[top tag]", ids.tag && `/search?q=${encodeURIComponent(ids.tag)}`); }
    else if (p.includes("[")) process.stderr.write(`speed-bench: no ID rule for ${p}; skipped\n`);
    else add(p, p);
  }
  return out;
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
    if (!webUp) try { const r = await fetch(`${BASE}/favicon.ico`, { redirect: "manual" }); await r.arrayBuffer(); webUp = true; } catch {}
    if (syncUp && webUp) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  die(`servers not ready within ${ms} ms (sync ${syncUp ? "up" : "down"}, web ${webUp ? "up" : "down"})`);
}

async function withServers(fn) {
  if (!existsSync(join(benchDist(WEB), "BUILD_ID"))) die("no production build; run `bench.mjs build` first");
  const { tmp, env } = await prepare();
  const procs = [];
  let cleaned = false;
  const cleanup = () => { if (cleaned) return; cleaned = true; procs.forEach(stopServer); removeTemp(tmp); };
  process.once("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { cleanup(); process.exit(130); });
  try {
    procs.push(startServer("sync", join(SYNC, "node_modules/.bin/tsx"), ["src/index.ts"], SYNC, env, join(tmp, "sync.log")));
    procs.push(startServer("web", join(WEB, "node_modules/.bin/next"), ["start", "--hostname", "127.0.0.1", "--port", String(WEB_PORT)], WEB, env, join(tmp, "web.log")));
    const t0 = Date.now();
    await waitReady(procs);
    const ready = Date.now() - t0;
    return await fn({ env, ready, serverProblems: () => procs.map((p) => p.problem()).filter(Boolean), saveLogs: (dir) => procs.forEach((p, i) => { p.saveLog?.(); try { cpSync(join(tmp, i ? "web.log" : "sync.log"), join(dir, i ? "web.log" : "sync.log")); } catch {} }) });
  } finally { cleanup(); }
}

/* ---------------- measuring ---------------- */

const curlHit = (path, bodyFile) => curlGet(BASE + path, bodyFile);

async function benchRoute(t, bodyDir, cold) {
  const warm = [cold];
  for (let i = 0; i < WARM; i++) warm.push(await curlHit(t.path));
  const timed = [];
  for (let i = 0; i < HITS; i++) timed.push(await curlHit(t.path));
  const capture = [];
  let bodyHash = null;
  if (bodyDir) {
    const f = join(bodyDir, createHash("sha1").update(t.path).digest("hex").slice(0, 12) + ".body");
    const hit = await curlHit(t.path, f);
    capture.push(hit);
    bodyHash = bodyHashOf(hit, f, t.kind, allowedCodes(t.path, process.env));
  }
  // Every hit's status counts, the cold hit included: one unexpected status fails the route.
  return { ...summarize(t, { warm, timed, capture }, allowedCodes(t.path, process.env)), bodyHash, cold: r2(cold.ttfb) };
}

/* ---------------- browser ---------------- */

async function chromium() {
  const req = createRequire(join(ROOT, "packages/maker/package.json"));
  const { chromium: c } = req("playwright-core");
  return c.launch({ headless: true, executablePath: process.env.STASH_CHROMIUM_PATH || undefined });
}

async function discover(pages) {
  const browser = await chromium();
  const found = {}, navs = [];
  try {
    for (const t of pages) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const calls = new Set(), media = new Set(), other = new Map();
      page.on("request", (r) => {
        const u = new URL(r.url());
        if (r.method() !== "GET" || u.origin !== BASE) return;
        if (u.pathname.startsWith("/api/")) calls.add(u.pathname + u.search);
        else if (/^\/(media\/library|export\/font)\//.test(u.pathname)) media.add(u.pathname + u.search);
        else if (!u.pathname.startsWith("/_next/") && u.pathname !== new URL(BASE + t.path).pathname) other.set(u.pathname.split("/")[1], (other.get(u.pathname.split("/")[1]) ?? 0) + 1);
      });
      // The document load and its status are strict. Waiting for network idle is best effort: some pages keep
      // a connection open (the site preview), so a timeout there is noted and the calls seen so far are kept.
      try {
        const res = await page.goto(BASE + t.path, { waitUntil: "load", timeout: 30000 });
        navs.push({ name: t.name, path: t.path, status: res?.status() ?? null });
        await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => { found[`note:${t.name}`] = ["network not idle within 15 s; calls after that are not recorded"]; });
      } catch (e) { navs.push({ name: t.name, path: t.path, error: e.message.split("\n")[0] }); }
      await page.waitForTimeout(1500);
      found[t.name] = [...calls].sort();
      found[`media:${t.name}`] = [...media].sort();
      // Other same-origin first-load GETs (not timed), by path prefix only, so a gap in coverage shows up.
      if (other.size) found[`other:${t.name}`] = [...other].sort().map(([seg, n]) => `/${seg}/… ×${n}`);
      await ctx.close();
    }
  } finally { await browser.close(); }
  return { found, navs };
}

async function vitals(targets) {
  const browser = await chromium();
  const out = [];
  try {
    for (const t of targets) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      await page.addInitScript(() => {
        globalThis.__lcp = 0;
        new PerformanceObserver((l) => { for (const e of l.getEntries()) globalThis.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
      });
      await page.goto(BASE + t.path, { waitUntil: "networkidle", timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1000);
      const m = await page.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0];
        const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
        const scripts = performance.getEntriesByType("resource").filter((r) => r.initiatorType === "script" || /\.js(\?|$)/.test(r.name));
        return { ttfb: nav?.responseStart ?? null, fcp, lcp: globalThis.__lcp || null, jsFiles: scripts.length, jsEncodedBytes: scripts.reduce((s, r) => s + (r.encodedBodySize || 0), 0), jsDecodedBytes: scripts.reduce((s, r) => s + (r.decodedBodySize || 0), 0), htmlEncodedBytes: nav?.encodedBodySize ?? null };
      });
      out.push({ name: t.name, ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "number" ? r2(v) : v])) });
      await ctx.close();
    }
  } finally { await browser.close(); }
  return out;
}

/* ---------------- commands ---------------- */

function table(rows, cols) {
  const head = `| ${cols.join(" | ")} |\n|${cols.map(() => "---").join("|")}|\n`;
  return head + rows.map((r) => `| ${cols.map((c) => r[c] ?? "").join(" | ")} |`).join("\n") + "\n";
}

async function cmdBuild() {
  // Next empties its build folder first, so build only into the verified bench folder.
  benchDist(WEB, { create: true });
  const env = benchEnv();
  const child = spawn(join(WEB, "node_modules/.bin/next"), ["build"], { cwd: WEB, env, stdio: "inherit" });
  const code = await new Promise((ok) => child.on("exit", ok));
  process.exit(code ?? 1);
}

async function cmdDiscover() {
  mkdirSync(RESULTS, { recursive: true });
  resultsRoot(RESULTS);
  const { pages } = enumerateRoutes();
  await withServers(async ({ env, serverProblems }) => {
    const ids = readIds(dirname(env.STASH_DB));
    const targets = pageTargets(pages, ids);
    if (!targets.length) die("no pages to discover");
    const { found, navs } = await discover(targets);
    // A failed page load would record an empty or partial call list; keep the last good discovery file instead.
    const problems = [...discoveryProblems(navs, env), ...serverProblems()];
    if (problems.length) die(`discovery failed; ${basename(RESULTS)}/first-load-api.json left unchanged:\n  ${problems.join("\n  ")}`);
    // Write beside it and rename, so a link at the target is replaced rather than written through.
    const out = join(resultsRoot(RESULTS), "first-load-api.json"), part = `${out}.${process.pid}.part`;
    writeFileSync(part, JSON.stringify(found, null, 2), { flag: "wx" });
    renameSync(part, out);
    for (const [k, v] of Object.entries(found)) console.log(/^(other|note):/.test(k) ? `${k}: ${v.join(", ")}` : `${k}: ${v.length} URL(s)`);
  });
}

async function cmdRun() {
  // Validate everything before creating the results folder; an existing folder is never reused or removed.
  const label = opt("label") ?? die("--label is required");
  const dir = resultDir(RESULTS, label);
  const { pages, gets } = enumerateRoutes();
  const firstLoadFile = join(RESULTS, "first-load-api.json");
  if (existsSync(firstLoadFile) && !lstatSync(firstLoadFile).isFile()) die("first-load-api.json must be a regular file");
  const firstLoad = existsSync(firstLoadFile) ? JSON.parse(readFileSync(join(RESULTS, "first-load-api.json"), "utf8")) : die("run `bench.mjs discover` first");
  const only = opt("only");
  let failed = [];
  await withServers(async ({ env, ready, saveLogs, serverProblems }) => {
    const ids = readIds(dirname(env.STASH_DB));
    const pageT = pageTargets(pages, ids);
    const apiPaths = [...new Set(Object.entries(firstLoad).filter(([k]) => !/^(media|other|note):/.test(k)).flatMap(([, v]) => v))].sort();
    // One representative first-load media file and font file (the first seen of each); the rest serve the same handler.
    const mediaSeen = Object.entries(firstLoad).filter(([k]) => k.startsWith("media:")).flatMap(([, v]) => v);
    const mediaT = ["/media/library/", "/export/font/"].map((pre) => mediaSeen.find((p) => p.startsWith(pre))).filter(Boolean)
      .map((p) => ({ kind: "file", name: p.startsWith("/media/") ? "/media/library/[first-load image]" : "/export/font/[first-load font]", path: p }));
    const seen = new Map();
    const apiT = apiPaths.map((p) => {
      const base = p.replace(/=[^&]*/g, "=…").replace(/\/(items|boards|makes)\/(?!reorder\b)[^/?]+/g, "/$1/[id]");
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return { kind: "api", name: n > 1 ? `${base} #${n}` : base, path: p };
    });
    let targets = [...pageT, ...apiT, ...mediaT];
    if (only) targets = targets.filter((t) => t.name.includes(only) || t.path.includes(only));
    if (!targets.length) die(only ? `--only ${JSON.stringify(only)} matches no route` : "no routes to time");
    // notBenched lists GET handlers this run did not time (after --only).
    const timed = targets.filter((t) => t.kind !== "page").map((t) => t.path.split("?")[0]);
    const patternRe = (g) => new RegExp("^" + g.replace(/\[\[\.\.\.[^\]]+\]\]/g, ".*").replace(/\[\.\.\.[^\]]+\]/g, ".+").replace(/\[[^\]]+\]/g, "[^/]+") + "$");
    const isTimed = (g) => { const re = patternRe(g); return timed.some((p) => re.test(p)); };
    createResultDir(dir);
    const cold = {};
    for (const t of targets) cold[t.name] = await curlHit(t.path);
    const results = [];
    for (const t of targets) {
      // An error on one route is recorded as a failed route; the report for the others is still written.
      let r;
      try { r = await benchRoute(t, join(dir, "bodies"), cold[t.name]); }
      catch (e) { r = { ...summarize(t, { warm: [cold[t.name]], timed: [], error: String(e?.message ?? e).split("\n")[0] }), bodyHash: null, cold: r2(cold[t.name].ttfb) }; }
      results.push(r); process.stdout.write(`${r.kind.padEnd(4)} ${r.name.padEnd(48)} ${String(r.code).padEnd(4)} p50 ${String(r.p50).padStart(8)}  p95 ${String(r.p95).padStart(8)}  cold ${r.cold}${r.failed ? `  FAILED: ${r.errors.join("; ")}` : ""}\n`);
    }
    // Same rule as the table's ok column, plus any server that exited or failed during the run.
    failed = [...results.filter((r) => r.ok === "FAIL").map((r) => r.name), ...serverProblems()];
    let vit = null;
    if (flag("vitals")) try { vit = await vitals(pageT.filter((t) => t.path === "/" || t.path.startsWith("/canvas/"))); } catch (e) { vit = [{ name: "error", error: String(e?.message ?? e).split("\n")[0] }]; }
    saveLogs(dir);
    const report = { label, at: new Date().toISOString(), node: process.version, warm: WARM, hits: HITS, only: only ?? null, serverProblems: serverProblems(), serverReadyMs: ready, notBenched: gets.filter((g) => !isTimed(g)), results, vitals: vit };
    writeFileSync(join(dir, "results.json"), JSON.stringify(report, null, 2));
    const md = table(results.map((r) => ({ ...r, route: r.name })), ["kind", "route", "code", "p50", "p95", "cold", "totalP50", "bytes", "ok"]);
    writeFileSync(join(dir, "table.md"), md);
    console.log("\n" + md);
    if (vit) console.log(table(vit, ["name", "ttfb", "fcp", "lcp", "jsFiles", "jsEncodedBytes", "jsDecodedBytes", "htmlEncodedBytes"]));
  });
  if (failed.length) { process.stderr.write(`speed-bench: run failed: ${failed.join(", ")}\n`); process.exitCode = 1; }
}

function cmdDiff() {
  const [a, b] = [args[1], args[2]].map((l) => readReport(resultDirOf(l)));
  const { rows, problems, ok } = diffReports(a, b);
  if (rows.length) console.log(table(rows, Object.keys(rows[0])));
  if (!ok) { process.stderr.write(`speed-bench: runs do not compare cleanly:\n${problems.map((p) => `  ${p}`).join("\n")}\n`); process.exitCode = 1; }
}

/** Existing results folder for a label, with the same name rules as a new one. */
function resultDirOf(label) {
  if (!label) die("usage: bench.mjs diff A B");
  return existingResultDir(RESULTS, checkLabel(label));
}

try {
  if (LIVE_PORTS.has(WEB_PORT) || LIVE_PORTS.has(SYNC_PORT)) die("refusing the live ports 5340/5341");
  if (process.env.STASH_NEXT_DIST !== undefined) die(`unset STASH_NEXT_DIST: the bench always builds into its own checked folder apps/web/${BENCH_DIST}`);
  ({ warm: WARM, hits: HITS } = hitCounts());
  if (cmd === "build") await cmdBuild();
  else if (cmd === "discover") await cmdDiscover();
  else if (cmd === "run") await cmdRun();
  else if (cmd === "diff") cmdDiff();
  else if (cmd === "routes") console.log(JSON.stringify(enumerateRoutes(), null, 2));
  else die("usage: bench.mjs build | discover | run --label NAME [--vitals] [--only TEXT] | diff A B | routes");
} catch (e) {
  process.stderr.write(`speed-bench: ${e instanceof BenchError ? e.message : e?.stack ?? e}\n`);
  process.exitCode = 2;
}
