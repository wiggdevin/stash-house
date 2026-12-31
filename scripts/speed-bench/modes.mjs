/**
 * The bench's commands, with every outside effect (servers, HTTP hits, the browser, route and ID lookup)
 * passed in as `deps`. bench.mjs supplies the real ones; modes.test.mjs supplies fakes, so the tests run
 * each mode's own code and its exit code.
 *
 * Exit codes come from one place: run and discover build a report, judge() lists its failures, and exitFor()
 * turns any failure into exit 1. diff judges both saved reports the same way. Setup errors are exit 2.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { allowedCodes, BENCH_DIST, BenchError, bodyHashOf, checkLabel, codeOk, createResultDir, ensureResultsRoot, existingResultDir, exitFor, formatFailures, hitCounts, judge, judgeDiff, loadProblems, r2, readReport, resultDir, resultsRoot, summarize } from "./lib.mjs";

const fail = (msg) => { throw new BenchError(msg); };
const LIVE_PORTS = new Set([5340, 5341]);
const USAGE = "usage: bench.mjs build | discover | run --label NAME [--vitals] [--only TEXT] | diff A B | routes";

/** Concrete page URLs: each pattern once, dynamic segments filled with real IDs. */
export function pageTargets(pages, ids, warn = () => {}) {
  const out = [];
  const add = (name, path) => path && !path.includes("undefined") && out.push({ kind: "page", name, path });
  for (const p of pages) {
    if (p === "/b/[boardId]") { add("/b/[library board]", ids.libBoard && `/b/${encodeURIComponent(ids.libBoard)}`); add("/b/[user board]", ids.userBoard && `/b/${encodeURIComponent(ids.userBoard)}`); }
    else if (p === "/i/[itemId]") { add("/i/[library item]", ids.libItem && `/i/${encodeURIComponent(ids.libItem)}`); add("/i/[user item]", ids.userItem && `/i/${encodeURIComponent(ids.userItem)}`); }
    else if (p === "/canvas/[canvasId]") add(p, ids.canvas && `/canvas/${encodeURIComponent(ids.canvas)}`);
    else if (p === "/inspiration/[id]") add(p, ids.inspiration && `/inspiration/${encodeURIComponent(ids.inspiration)}`);
    else if (p === "/motion/[id]") add(p, ids.motion && `/motion/${encodeURIComponent(ids.motion)}`);
    else if (p === "/makes/site/[makeId]") add(p, ids.siteMake && `/makes/site/${encodeURIComponent(ids.siteMake)}`);
    else if (p === "/search") { add("/search", "/search"); add("/search?q=[top tag]", ids.tag && `/search?q=${encodeURIComponent(ids.tag)}`); }
    else if (p.includes("[")) warn(`no ID rule for ${p}; skipped`);
    else add(p, p);
  }
  return out;
}

function table(rows, cols) {
  const head = `| ${cols.join(" | ")} |\n|${cols.map(() => "---").join("|")}|\n`;
  return head + rows.map((r) => `| ${cols.map((c) => r[c] ?? "").join(" | ")} |`).join("\n") + "\n";
}

/** Prints the failures and returns the exit code: the single exit rule for run, discover and diff. */
function finish(deps, what, failures) {
  if (failures.length) deps.err(`speed-bench: ${what} failed:\n${formatFailures(failures)}\n`);
  return exitFor(failures);
}

/**
 * One browser load per target, in the given kind ("discover" or "vitals"). A browser that does not start,
 * or a load that throws, becomes a navigation error on that page, so it is judged like any other failure.
 */
async function browserPass(deps, targets, kind) {
  let browser;
  try { browser = await deps.openBrowser(); }
  catch (e) { return targets.map((t) => ({ name: t.name, path: t.path, error: `browser did not start: ${String(e?.message ?? e).split("\n")[0]}` })); }
  const out = [];
  try {
    for (const t of targets) {
      let rec;
      try { rec = await browser.load(t, kind); }
      catch (e) { rec = { name: t.name, path: t.path, error: String(e?.message ?? e).split("\n")[0] }; }
      if (rec) out.push(rec);
    }
  } finally { await browser.close(); }
  return out;
}

async function benchRoute(deps, t, bodyDir, cold, warmN, hitsN) {
  const allowed = allowedCodes(t.path, deps.env);
  const warm = [cold];
  for (let i = 0; i < warmN; i++) warm.push(await deps.hit(t.path));
  const timed = [];
  for (let i = 0; i < hitsN; i++) timed.push(await deps.hit(t.path));
  const f = join(bodyDir, createHash("sha1").update(t.path).digest("hex").slice(0, 12) + ".body");
  const capture = await deps.hit(t.path, f);
  // Every hit's status counts, the cold hit included: one unexpected status fails the route.
  return { ...summarize(t, { warm, timed, capture: [capture] }, allowed), bodyHash: bodyHashOf(capture, f, t.kind, allowed), cold: r2(cold.ttfb) };
}

async function cmdDiscover(deps) {
  ensureResultsRoot(deps.results);
  const { pages } = deps.routes();
  const { value, serverProblems } = await deps.withServers(async (ctx) => {
    const targets = pageTargets(pages, deps.ids(dirname(ctx.env.STASH_DB)), deps.warn);
    if (!targets.length) fail("no pages to discover");
    return { targets, recs: await browserPass(deps, targets, "discover") };
  });
  // Judge the pass before writing anything: a failed load would record an empty or partial call list.
  const report = { mode: "discover", byoa: deps.env.STASH_ENABLE_BYOA === "1", pages: value.targets.map((t) => t.name), navs: value.recs.map(({ calls, media, other, note, ...nav }) => nav), serverProblems };
  const failures = judge(report);
  if (failures.length) return finish(deps, `discover (${basename(deps.results)}/first-load-api.json left unchanged)`, failures);
  const found = {};
  for (const r of value.recs) {
    found[r.name] = [...r.calls].sort();
    found[`media:${r.name}`] = [...r.media].sort();
    if (r.other?.length) found[`other:${r.name}`] = r.other;
    if (r.note) found[`note:${r.name}`] = [r.note];
  }
  // Write beside it and rename, so a link at the target is replaced rather than written through.
  const out = join(resultsRoot(deps.results), "first-load-api.json"), part = `${out}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(found, null, 2), { flag: "wx" });
  renameSync(part, out);
  for (const [k, v] of Object.entries(found)) deps.out(/^(other|note):/.test(k) ? `${k}: ${v.join(", ")}` : `${k}: ${v.length} URL(s)`);
  return 0;
}

async function cmdRun(deps, { label, only, vitals: wantVitals }) {
  // Validate everything before creating the results folder; an existing folder is never reused or removed.
  if (label === undefined) fail("--label is required");
  const dir = resultDir(deps.results, label);
  const { warm: warmN, hits: hitsN } = hitCounts(deps.env);
  const { pages, gets } = deps.routes();
  const firstLoadFile = join(deps.results, "first-load-api.json");
  if (!existsSync(firstLoadFile)) fail("run `bench.mjs discover` first");
  if (!lstatSync(firstLoadFile).isFile()) fail("first-load-api.json must be a regular file");
  const firstLoad = JSON.parse(readFileSync(firstLoadFile, "utf8"));

  const { value: report, serverProblems } = await deps.withServers(async (ctx) => {
    const pageT = pageTargets(pages, deps.ids(dirname(ctx.env.STASH_DB)), deps.warn);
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
    if (!targets.length) fail(only ? `--only ${JSON.stringify(only)} matches no route` : "no routes to time");
    // notBenched lists GET handlers this run did not time (after --only).
    const timedPaths = targets.filter((t) => t.kind !== "page").map((t) => t.path.split("?")[0]);
    const patternRe = (g) => new RegExp("^" + g.replace(/\[\[\.\.\.[^\]]+\]\]/g, ".*").replace(/\[\.\.\.[^\]]+\]/g, ".+").replace(/\[[^\]]+\]/g, "[^/]+") + "$");
    const isTimed = (g) => { const re = patternRe(g); return timedPaths.some((p) => re.test(p)); };

    createResultDir(dir);
    ctx.keepLogs(dir);
    const cold = {};
    for (const t of targets) cold[t.name] = await deps.hit(t.path);
    const results = [];
    for (const t of targets) {
      // An error on one route is recorded on that route; the report for the others is still written.
      let r;
      try { r = await benchRoute(deps, t, join(dir, "bodies"), cold[t.name], warmN, hitsN); }
      catch (e) { r = { ...summarize(t, { warm: [cold[t.name]], timed: [], error: String(e?.message ?? e).split("\n")[0] }, allowedCodes(t.path, deps.env)), bodyHash: null, cold: r2(cold[t.name].ttfb) }; }
      results.push(r);
      deps.out(`${r.kind.padEnd(4)} ${r.name.padEnd(48)} ${String(r.code).padEnd(4)} p50 ${String(r.p50).padStart(8)}  p95 ${String(r.p95).padStart(8)}  cold ${r.cold}${r.failed ? `  FAILED: ${r.errors.join("; ")}` : ""}`);
    }
    let vitalsPages = null, vitals = null;
    if (wantVitals) {
      const vt = only ? pageT.filter((t) => targets.includes(t)) : pageT;
      vitalsPages = vt.map((t) => t.name);
      const ok = (path, code) => codeOk(code, allowedCodes(path, deps.env));
      // A load that failed keeps only its status and error: no timings from an error page or a redirect.
      vitals = (await browserPass(deps, vt, "vitals")).map((v) => loadProblems([v], ok).length
        ? { name: v.name, path: v.path, ...("status" in v ? { status: v.status } : {}), ...(v.chain ? { chain: v.chain } : {}), ...(v.docs ? { docs: v.docs } : {}), ...(v.landed ? { landed: v.landed } : {}), ...(v.error ? { error: v.error } : {}) }
        : v);
    }
    return {
      mode: "run", label, at: new Date().toISOString(), node: process.version, warm: warmN, hits: hitsN, only: only ?? null,
      byoa: deps.env.STASH_ENABLE_BYOA === "1", captured: true, serverReadyMs: ctx.ready,
      routes: targets.map((t) => t.name), notBenched: gets.filter((g) => !isTimed(g)), results, vitalsPages, vitals,
    };
  });
  // Server health is collected once, after every awaited step (vitals included), and only then judged.
  report.serverProblems = serverProblems;
  writeFileSync(join(dir, "results.json"), JSON.stringify(report, null, 2));
  const md = table(report.results.map((r) => ({ ...r, route: r.name })), ["kind", "route", "code", "p50", "p95", "cold", "totalP50", "bytes", "ok"]);
  writeFileSync(join(dir, "table.md"), md);
  deps.out("\n" + md);
  if (report.vitals) deps.out(table(report.vitals, ["name", "status", "ttfb", "fcp", "lcp", "load", "jsFiles", "jsEncodedBytes", "jsDecodedBytes", "htmlEncodedBytes", "error"]));
  return finish(deps, "run", judge(report));
}

function cmdDiff(deps, labels) {
  if (labels.length !== 2 || labels.some((l) => !l)) fail("usage: bench.mjs diff A B");
  const [a, b] = labels.map((l) => readReport(existingResultDir(deps.results, checkLabel(l))));
  const { rows, failures } = judgeDiff(a, b);
  if (rows.length) deps.out(table(rows, Object.keys(rows[0])));
  return finish(deps, "diff (runs do not compare cleanly)", failures);
}

/** Runs one command and returns its exit code: 0 pass, 1 a recorded failure, 2 a setup error. */
export async function main(args, deps) {
  const flag = (name) => args.includes(`--${name}`);
  const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  try {
    if (LIVE_PORTS.has(deps.webPort) || LIVE_PORTS.has(deps.syncPort)) fail("refusing the live ports 5340/5341");
    if (deps.env.STASH_NEXT_DIST !== undefined) fail(`unset STASH_NEXT_DIST: the bench always builds into its own checked folder apps/web/${BENCH_DIST}`);
    hitCounts(deps.env);
    switch (args[0]) {
      case "build": return await deps.build();
      case "discover": return await cmdDiscover(deps);
      case "run": return await cmdRun(deps, { label: opt("label"), only: opt("only"), vitals: flag("vitals") });
      case "diff": return cmdDiff(deps, args.slice(1, 3));
      case "routes": deps.out(JSON.stringify(deps.routes(), null, 2)); return 0;
      default: fail(USAGE);
    }
  } catch (e) {
    deps.err(`speed-bench: ${e instanceof BenchError ? e.message : e?.stack ?? e}\n`);
    return 2;
  }
}
