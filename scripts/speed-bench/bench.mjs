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
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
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
const WARM = Number(process.env.STASH_BENCH_WARM ?? 5);
const HITS = Number(process.env.STASH_BENCH_HITS ?? 30);

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => args.includes(`--${name}`);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };

class BenchError extends Error {}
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
  const userBoard = one("select board_id id from saves group by board_id order by count(*) desc limit 1")?.id;
  const userItem = one("select id from items order by rowid desc limit 1")?.id;
  const canvas = one("select c.id from canvases c left join makes m on m.canvas_id=c.id where c.deleted_at is null group by c.id order by count(m.id) desc limit 1")?.id;
  const siteMake = one("select id from makes where make_type='site' order by rev desc limit 1")?.id;
  db.close();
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
  const snap = process.env.STASH_BENCH_SNAPSHOT;
  if (!snap || !existsSync(join(snap, "stash.db"))) die("set STASH_BENCH_SNAPSHOT to a snapshot folder with stash.db and canvas.db");
  const tmp = mkdtempSync(join(tmpdir(), "stash-speed-"));
  for (const f of ["stash.db", "canvas.db"]) if (existsSync(join(snap, f))) cpSync(join(snap, f), join(tmp, f));
  // An empty media store with the layout marker the DB copy expects (packages/data/src/config.ts requireMediaLayout).
  // Media files are not copied: the bench times HTML and JSON responses, not image bytes.
  const db = new DatabaseSync(join(tmp, "stash.db"), { readOnly: true });
  const digest = db.prepare("SELECT receipt_digest d FROM schema_migrations WHERE version='workspace-store-v1'").get()?.d;
  db.close();
  if (!digest) die("snapshot stash.db has no workspace-store-v1 migration");
  mkdirSync(join(tmp, "store/workspaces/personal"), { recursive: true, mode: 0o700 });
  writeFileSync(join(tmp, "store/workspaces/.stash-store-layout"), String(digest), { mode: 0o600 });
  return { tmp, env: benchEnv({ STASH_DB: join(tmp, "stash.db"), STASH_CANVAS_DB: join(tmp, "canvas.db"), STASH_STORE_MEDIA: join(tmp, "store") }) };
}

function startServer(bin, argv, cwd, env, logFile) {
  const child = spawn(bin, argv, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const log = [];
  const keep = (b) => { log.push(b.toString()); if (log.length > 400) log.shift(); };
  child.stdout.on("data", keep); child.stderr.on("data", keep);
  child.saveLog = () => writeFileSync(logFile, log.join(""));
  return child;
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
}

async function waitFor(url, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url, { redirect: "manual" }); await r.arrayBuffer(); return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  die(`server at ${url} did not answer within ${ms} ms`);
}

async function withServers(fn) {
  if (!existsSync(join(WEB, process.env.STASH_NEXT_DIST ?? ".next", "BUILD_ID"))) die("no production build; run `bench.mjs build` first");
  const { tmp, env } = await prepare();
  const procs = [];
  let cleaned = false;
  const cleanup = () => { if (cleaned) return; cleaned = true; procs.forEach(stopServer); rmSync(tmp, { recursive: true, force: true }); };
  process.once("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { cleanup(); process.exit(130); });
  try {
    procs.push(startServer(join(SYNC, "node_modules/.bin/tsx"), ["src/index.ts"], SYNC, env, join(tmp, "sync.log")));
    const web = startServer(join(WEB, "node_modules/.bin/next"), ["start", "--hostname", "127.0.0.1", "--port", String(WEB_PORT)], WEB, env, join(tmp, "web.log"));
    procs.push(web);
    const t0 = Date.now();
    await waitFor(`${BASE}/favicon.ico`);
    const ready = Date.now() - t0;
    return await fn({ env, ready, saveLogs: (dir) => procs.forEach((p, i) => { p.saveLog?.(); try { cpSync(join(tmp, i ? "web.log" : "sync.log"), join(dir, i ? "web.log" : "sync.log")); } catch {} }) });
  } finally { cleanup(); }
}

/* ---------------- measuring ---------------- */

async function curlHit(path, bodyFile) {
  const { stdout } = await run("curl", ["-s", "-o", bodyFile ?? "/dev/null", "-H", "accept: text/html,application/json", "-w", "%{http_code} %{time_starttransfer} %{time_total} %{size_download}", BASE + path]);
  const [code, ttfb, total, size] = stdout.trim().split(" ");
  return { code: Number(code), ttfb: Number(ttfb) * 1000, total: Number(total) * 1000, size: Number(size) };
}

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]; };
const r2 = (x) => Math.round(x * 100) / 100;

async function benchRoute(t, bodyDir) {
  for (let i = 0; i < WARM; i++) await curlHit(t.path);
  const ttfb = [], total = [];
  let last;
  for (let i = 0; i < HITS; i++) { last = await curlHit(t.path); ttfb.push(last.ttfb); total.push(last.total); }
  let bodyHash = null;
  if (bodyDir) {
    const f = join(bodyDir, createHash("sha1").update(t.path).digest("hex").slice(0, 12) + ".body");
    await curlHit(t.path, f);
    // Pages: compare the visible markup only. Scripts carry build IDs and the RSC payload, which change per build.
    const body = t.kind === "page" ? readFileSync(f, "utf8").replace(/<script\b[\s\S]*?<\/script>/g, "").replace(/<link\b[^>]*>/g, "") : readFileSync(f);
    bodyHash = createHash("sha256").update(body).digest("hex");
  }
  return { ...t, code: last.code, bytes: last.size, p50: r2(pct(ttfb, 50)), p95: r2(pct(ttfb, 95)), min: r2(Math.min(...ttfb)), max: r2(Math.max(...ttfb)), totalP50: r2(pct(total, 50)), samples: ttfb.map(r2), bodyHash };
}

/* ---------------- browser ---------------- */

async function chromium() {
  const req = createRequire(join(ROOT, "packages/maker/package.json"));
  const { chromium: c } = req("playwright-core");
  return c.launch({ headless: true, executablePath: process.env.STASH_CHROMIUM_PATH || undefined });
}

async function discover(pages) {
  const browser = await chromium();
  const found = {};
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
      await page.goto(BASE + t.path, { waitUntil: "networkidle", timeout: 30000 }).catch((e) => process.stderr.write(`speed-bench: ${t.name}: ${e.message.split("\n")[0]}\n`));
      await page.waitForTimeout(1500);
      found[t.name] = [...calls].sort();
      found[`media:${t.name}`] = [...media].sort();
      // Other same-origin first-load GETs (not timed), by path prefix only, so a gap in coverage shows up.
      if (other.size) found[`other:${t.name}`] = [...other].sort().map(([seg, n]) => `/${seg}/… ×${n}`);
      await ctx.close();
    }
  } finally { await browser.close(); }
  return found;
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
  const env = benchEnv();
  const child = spawn(join(WEB, "node_modules/.bin/next"), ["build"], { cwd: WEB, env, stdio: "inherit" });
  const code = await new Promise((ok) => child.on("exit", ok));
  process.exit(code ?? 1);
}

async function cmdDiscover() {
  mkdirSync(RESULTS, { recursive: true });
  const { pages } = enumerateRoutes();
  await withServers(async ({ env }) => {
    const ids = readIds(dirname(env.STASH_DB));
    const targets = pageTargets(pages, ids);
    const found = await discover(targets);
    writeFileSync(join(RESULTS, "first-load-api.json"), JSON.stringify(found, null, 2));
    for (const [k, v] of Object.entries(found)) console.log(k.startsWith("other:") ? `${k}: ${v.join(", ")}` : `${k}: ${v.length} URL(s)`);
  });
}

async function cmdRun() {
  const label = opt("label") ?? die("--label is required");
  const dir = join(RESULTS, label);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "bodies"), { recursive: true });
  const { pages, gets } = enumerateRoutes();
  const firstLoad = existsSync(join(RESULTS, "first-load-api.json")) ? JSON.parse(readFileSync(join(RESULTS, "first-load-api.json"), "utf8")) : die("run `bench.mjs discover` first");
  const only = opt("only");
  await withServers(async ({ env, ready, saveLogs }) => {
    const ids = readIds(dirname(env.STASH_DB));
    const pageT = pageTargets(pages, ids);
    const apiPaths = [...new Set(Object.entries(firstLoad).filter(([k]) => !k.startsWith("media:") && !k.startsWith("other:")).flatMap(([, v]) => v))].sort();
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
    const timed = [...apiPaths, ...mediaT.map((t) => t.path)].map((p) => p.split("?")[0]);
    const patternRe = (g) => new RegExp("^" + g.replace(/\[\[\.\.\.[^\]]+\]\]/g, ".*").replace(/\[\.\.\.[^\]]+\]/g, ".+").replace(/\[[^\]]+\]/g, "[^/]+") + "$");
    const isTimed = (g) => { const re = patternRe(g); return timed.some((p) => re.test(p)); };
    let targets = [...pageT, ...apiT, ...mediaT];
    if (only) targets = targets.filter((t) => t.name.includes(only) || t.path.includes(only));
    const cold = {};
    for (const t of targets) cold[t.name] = r2((await curlHit(t.path)).ttfb);
    const results = [];
    for (const t of targets) { const r = await benchRoute(t, join(dir, "bodies")); r.cold = cold[t.name]; results.push(r); process.stdout.write(`${r.kind.padEnd(4)} ${r.name.padEnd(48)} ${String(r.code).padEnd(4)} p50 ${String(r.p50).padStart(8)}  p95 ${String(r.p95).padStart(8)}  cold ${r.cold}\n`); }
    const vit = flag("vitals") ? await vitals(pageT.filter((t) => t.path === "/" || t.path.startsWith("/canvas/"))) : null;
    saveLogs(dir);
    const report = { label, at: new Date().toISOString(), node: process.version, warm: WARM, hits: HITS, serverReadyMs: ready, notBenched: gets.filter((g) => !isTimed(g)), results, vitals: vit };
    writeFileSync(join(dir, "results.json"), JSON.stringify(report, null, 2));
    const md = table(results.map((r) => ({ ...r, route: r.name, ok: r.p50 < 15 ? "yes" : "no" })), ["kind", "route", "code", "p50", "p95", "cold", "totalP50", "bytes", "ok"]);
    writeFileSync(join(dir, "table.md"), md);
    console.log("\n" + md);
    if (vit) console.log(table(vit, ["name", "ttfb", "fcp", "lcp", "jsFiles", "jsEncodedBytes", "jsDecodedBytes", "htmlEncodedBytes"]));
  });
}

function cmdDiff() {
  const [a, b] = [args[1], args[2]].map((l) => JSON.parse(readFileSync(join(RESULTS, l, "results.json"), "utf8")));
  const byName = new Map(a.results.map((r) => [r.name, r]));
  const rows = b.results.map((r) => {
    const o = byName.get(r.name);
    const d = o ? r.p50 - o.p50 : null;
    return { route: r.name, [`${a.label} p50`]: o?.p50, [`${b.label} p50`]: r.p50, [`${a.label} p95`]: o?.p95, [`${b.label} p95`]: r.p95, "Δp50": d === null ? "" : r2(d), "Δ%": o ? r2((d / o.p50) * 100) : "", body: !o?.bodyHash || !r.bodyHash ? "" : o.bodyHash === r.bodyHash ? "same" : "DIFFERENT" };
  });
  console.log(table(rows, Object.keys(rows[0])));
}

try {
  if (LIVE_PORTS.has(WEB_PORT) || LIVE_PORTS.has(SYNC_PORT)) die("refusing the live ports 5340/5341");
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
