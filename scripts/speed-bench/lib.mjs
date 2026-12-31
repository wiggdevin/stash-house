/**
 * Pure helpers for bench.mjs, kept apart so lib.test.mjs can exercise them without servers or library data.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import net from "node:net";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class BenchError extends Error {}
const fail = (msg) => { throw new BenchError(msg); };

/* ---------------- result folders ---------------- */

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A run label is one safe file name. Pure check: does not look at the disk. */
export function checkLabel(label) {
  if (typeof label !== "string" || !LABEL.test(label) || label === "." || label === "..") {
    fail(`a label must be 1-64 characters of letters, digits, ".", "_" or "-", starting with a letter or digit (got ${JSON.stringify(label ?? null)})`);
  }
  return label;
}

/** The results root, refused if it is a symlink (writes would land outside the bench folder). */
export function resultsRoot(root) {
  const base = resolve(root);
  if (existsSync(base) && !lstatSync(base).isDirectory()) fail(`${basename(base)} must be a real folder, not a link or file`);
  return base;
}

/** The results root, created (one level only) if it is missing, then checked like resultsRoot(). */
export function ensureResultsRoot(root) {
  const base = resolve(root);
  try { mkdirSync(base); } catch (e) { if (e?.code !== "EEXIST") throw e; }
  if (!lstatSync(base).isDirectory()) fail(`${basename(base)} must be a real folder, not a link or file`);
  return base;
}

/** Path for a label directly inside the results root (no existence check). */
export function labelPath(root, label) {
  checkLabel(label);
  const base = resultsRoot(root);
  const dir = resolve(base, label);
  if (dir === base || dirname(dir) !== base || basename(dir) !== label) fail(`label ${JSON.stringify(label)} does not name a folder inside the results folder`);
  return dir;
}

/**
 * Folder for a new run: never the root itself, never a parent, never an existing folder
 * (earlier results are not overwritten or deleted).
 */
export function resultDir(root, label) {
  const dir = labelPath(root, label);
  if (existsSync(dir) || isLink(dir)) fail(`results for label ${JSON.stringify(label)} already exist; pick a new label or move the old folder yourself`);
  return dir;
}

/** Folder of an earlier run, which must be a real folder holding results.json. */
export function existingResultDir(root, label) {
  const dir = labelPath(root, label);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) fail(`no results for label ${JSON.stringify(label)}`);
  return dir;
}

const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** Creates the folder chosen by resultDir(); fails rather than reuse one that appeared meanwhile. */
export function createResultDir(dir) {
  ensureResultsRoot(dirname(dir));
  try { mkdirSync(dir); } catch (e) { if (e?.code === "EEXIST") fail(`results folder ${basename(dir)} already exists`); throw e; }
  mkdirSync(join(dir, "bodies"));
  return dir;
}

/**
 * Reads an earlier run's results.json: a regular file opened without following links, inside a
 * label folder that existingResultDir() has checked.
 */
export function readReport(dir) {
  let fd;
  try { fd = openSync(join(dir, "results.json"), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (e) { fail(`${basename(dir)}/results.json is missing or a link (${e.code ?? e.message})`); }
  try {
    if (!fstatSync(fd).isFile()) fail(`${basename(dir)}/results.json is not a regular file`);
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

/* ---------------- build folder ---------------- */

/** The bench's own Next build folder, relative to apps/web. Gitignored (.tmp/) and never the shared .next. */
export const BENCH_DIST = ".tmp/next-bench";
const OWNER = ".tmp/next-bench.owner";

/**
 * Verifies (and with create, makes) the bench build folder before Next may write into it. Next deletes the
 * contents of its distDir at build start, so the folder must be one the bench made: a real folder physically
 * inside apps/web, with no link anywhere from apps/web down, whose device and inode match the owner record
 * the bench wrote when it created it. Anything else, including an existing unrelated folder, is refused.
 */
export function benchDist(webDir, { create = false, fresh = false } = {}) {
  const web = resolve(webDir);
  const realDir = (p, what) => {
    let st;
    try { st = lstatSync(p); } catch { return null; }
    if (st.isSymbolicLink() || !st.isDirectory()) fail(`${what} must be a real folder, not a link or file`);
    return st;
  };
  realDir(web, "apps/web") ?? fail("apps/web is missing");
  const tmpDir = join(web, ".tmp"), dist = join(web, BENCH_DIST), owner = join(web, OWNER);
  if (!realDir(tmpDir, "apps/web/.tmp")) { if (!create) fail("no bench build; run `bench.mjs build` first"); mkdirSync(tmpDir); }
  let st = realDir(dist, `apps/web/${BENCH_DIST}`);
  if (!st) {
    if (!create) fail("no bench build; run `bench.mjs build` first");
    if (existsSync(owner) || isLink(owner)) fail(`apps/web/${OWNER} exists without its folder; remove it yourself if it is stale`);
    mkdirSync(dist);
    st = lstatSync(dist);
    writeFileSync(owner, `${st.dev}:${st.ino}\n`, { flag: "wx", mode: 0o600 });
  }
  let rec;
  try {
    const fd = openSync(owner, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { if (!fstatSync(fd).isFile()) fail("owner record is not a regular file"); rec = readFileSync(fd, "utf8").trim(); } finally { closeSync(fd); }
  } catch (e) { if (e instanceof BenchError) throw e; fail(`apps/web/${BENCH_DIST} was not made by the bench (no owner record); refusing to build into it`); }
  if (rec !== `${st.dev}:${st.ino}`) fail(`apps/web/${BENCH_DIST} is not the folder the bench made; refusing to build into it`);
  if (realpathSync(dist) !== join(realpathSync(web), BENCH_DIST)) fail(`apps/web/${BENCH_DIST} resolves outside apps/web`);
  if (fresh) {
    // Start every build from an empty folder, so nothing left inside it (a link Next would write through, a
    // hard-linked file) survives. rmSync removes links themselves and never follows them.
    rmSync(dist, { recursive: true });
    rmSync(owner);
    mkdirSync(dist);
    const nst = lstatSync(dist);
    writeFileSync(owner, `${nst.dev}:${nst.ino}\n`, { flag: "wx", mode: 0o600 });
    return benchDist(webDir);
  }
  return dist;
}

/**
 * Refuses a folder tree Next will write into if it holds anything Next could write through to a file
 * elsewhere: a symbolic link, a hard-linked file, or anything other than plain files and folders.
 * The one exception is Next's own external-package links: an entry directly in `<dir>/node_modules/`
 * that resolves to a folder inside `packagesDir` (the repo's node_modules). The walk never enters them.
 */
export function checkTree(dir, { packagesDir } = {}) {
  let pkgRoot = null;
  try { if (packagesDir) pkgRoot = realpathSync(packagesDir) + sep; } catch {}
  const packageLink = (d, p) => {
    if (!pkgRoot || d !== join(dir, "node_modules")) return false;
    try { return realpathSync(p).startsWith(pkgRoot) && statSync(p).isDirectory(); } catch { return false; }
  };
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink() && packageLink(d, p)) continue;
      if (st.isSymbolicLink()) fail(`${p} is a link; refusing to let Next write through it`);
      if (st.isDirectory()) walk(p);
      else if (!st.isFile()) fail(`${p} is not a plain file or folder`);
      else if (st.nlink > 1) fail(`${p} has ${st.nlink} hard links; refusing to let Next write through it`);
    }
  };
  walk(dir);
  return dir;
}

/** A generated file Next rewrites in place (next-env.d.ts, tsconfig.json): absent, or one plain file with one link. */
export function checkGeneratedFile(p) {
  let st;
  try { st = lstatSync(p); } catch { return p; }
  if (st.isSymbolicLink() || !st.isFile()) fail(`${basename(p)} must be a plain file, not a link; Next would write through it`);
  if (st.nlink > 1) fail(`${basename(p)} has ${st.nlink} hard links; Next would write through to the others`);
  return p;
}

/* ---------------- counts, discovery, servers ---------------- */

/** Warm-up and timed hit counts: warm-ups a whole number >= 0, timed hits a whole number >= 1. */
export function hitCounts(env = process.env) {
  const int = (v, dflt, min, name) => {
    if (v === undefined) return dflt;
    if (!/^\d+$/.test(v) || Number(v) < min) fail(`${name} must be a whole number of at least ${min} (got ${JSON.stringify(v)})`);
    return Number(v);
  };
  return { warm: int(env.STASH_BENCH_WARM, 5, 0, "STASH_BENCH_WARM"), hits: int(env.STASH_BENCH_HITS, 30, 1, "STASH_BENCH_HITS") };
}

/**
 * Problems with browser page loads (discovery and vitals share this). A load passes only if it did not throw,
 * its final status is expected, and exactly one main-frame document loaded from start to the last
 * measurement: `docs` lists every main-frame document response (redirect hops, script redirects, reloads),
 * `chain` the HTTP redirect chain, `landed` a final URL elsewhere. `ok(path, code)` is the status rule.
 * Old vitals rows that recorded no status are skipped unless they recorded an error.
 */
export function loadProblems(navs, ok) {
  return navs.flatMap((n) => {
    const where = n.name;
    if (n.error) return [{ kind: "navigation", where, detail: n.error }];
    if (!("status" in n)) return [];
    const out = [];
    // Fail closed: a load that recorded its documents must have recorded at least one.
    if (Array.isArray(n.docs) && !n.docs.length) return [{ kind: "navigation", where, detail: "no document response recorded" }];
    const seq = n.docs?.length ? n.docs : n.chain ?? [];
    const show = (list) => list.map((c) => `${c.status ?? "none"} ${c.path}`).join(" → ");
    if (!ok(n.path, n.status)) out.push({ kind: "status", where, detail: `status ${n.status ?? "none"}` });
    for (const d of seq) if (!(d.status >= 300 && d.status < 400) && !ok(n.path, d.status) && d.status !== n.status) out.push({ kind: "status", where, detail: `document ${d.path} status ${d.status ?? "none"}` });
    if (seq.length > 1 || n.chain?.length > 1) out.push({ kind: "redirect", where, detail: `documents loaded: ${show(seq.length > 1 ? seq : n.chain)}` });
    else if (n.landed) out.push({ kind: "redirect", where, detail: `page navigated itself to ${n.landed}` });
    return out;
  });
}

/**
 * Starts a server in its own process group and tracks it. `problem()` reports an early exit or a startup
 * error written to its output, so a run can refuse to record numbers from a half-started stack.
 */
export function startServer(name, bin, argv, cwd, env, logFile) {
  const child = spawn(bin, argv, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const log = [];
  const keep = (b) => { log.push(b.toString()); if (log.length > 400) log.shift(); };
  child.stdout.on("data", keep); child.stderr.on("data", keep);
  child.benchName = name;
  child.stopping = false;
  child.spawnError = null;
  child.on("error", (e) => { child.spawnError = e.message; });
  // Sticky: recorded the moment the process exits, with whether the bench had asked it to stop by then.
  child.exitInfo = null;
  // An exit after the bench asked it to stop counts as expected only if it looks like a stop (0, SIGTERM,
  // SIGKILL, 130, 143); a crash that races the stop request still fails the run.
  child.on("exit", (code, signal) => {
    const stopLike = code === 0 || code === 130 || code === 143 || ["SIGTERM", "SIGKILL", "SIGINT"].includes(signal);
    child.exitInfo = { code, signal, unexpected: !child.stopping || !stopLike };
  });
  child.saveLog = () => writeFileSync(logFile, log.join(""));
  child.problem = () => {
    if (child.spawnError) return `${name} did not start: ${child.spawnError}`;
    if (child.exitInfo?.unexpected) return `${name} exited early (${child.exitInfo.code ?? child.exitInfo.signal})`;
    if (!child.exitInfo && !child.stopping && (child.exitCode !== null || child.signalCode !== null)) return `${name} exited early (${child.exitCode ?? child.signalCode})`;
    return null;
  };
  return child;
}

/**
 * Asks a server's process group to stop and resolves once it has exited (SIGKILL after `ms`). Any exit
 * before this call stays recorded as unexpected, so a caller that reads problem() afterwards sees every
 * exit up to the moment the bench stopped it.
 */
export function stopServer(child, ms = 10000) {
  if (!child || child.exitInfo || child.exitCode !== null || child.signalCode !== null || child.spawnError) return Promise.resolve();
  if (child.stopPromise) return child.stopPromise;
  child.stopping = true;
  return child.stopPromise = new Promise((done) => {
    let killTimer, giveUp;
    const finish = () => { clearTimeout(killTimer); clearTimeout(giveUp); done(); };
    child.once("exit", finish);
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
    killTimer = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
      giveUp = setTimeout(finish, 2000);
    }, ms);
  });
}

/** Resolves once something accepts TCP connections on the port. */
export function portOpen(port, host = "127.0.0.1") {
  return new Promise((ok) => {
    const s = net.connect({ port, host });
    s.once("connect", () => { s.destroy(); ok(true); });
    s.once("error", () => ok(false));
  });
}

/* ---------------- snapshot copy ---------------- */

export const SNAPSHOT_FILES = ["stash.db", "canvas.db"];

/**
 * Checks a snapshot before anything is copied: the folder and both databases must be real (not links),
 * the files regular, and no SQLite journal or WAL may hold changes the copy would miss.
 */
export function checkSnapshot(snap) {
  if (!snap) fail("set STASH_BENCH_SNAPSHOT to a snapshot folder with stash.db and canvas.db");
  let st;
  try { st = lstatSync(snap); } catch { fail("STASH_BENCH_SNAPSHOT does not exist"); }
  if (st.isSymbolicLink() || !st.isDirectory()) fail("STASH_BENCH_SNAPSHOT must be a real folder, not a link");
  const real = realpathSync(snap);
  const missing = [];
  for (const f of SNAPSHOT_FILES) {
    const p = join(snap, f);
    let fst;
    try { fst = lstatSync(p); } catch { missing.push(f); continue; }
    if (fst.isSymbolicLink() || !fst.isFile()) fail(`snapshot ${f} must be a regular file, not a link`);
    if (realpathSync(p) !== join(real, f)) fail(`snapshot ${f} resolves outside the snapshot folder`);
    for (const side of ["-wal", "-journal"]) {
      try { if (lstatSync(p + side).size > 0) fail(`snapshot ${f}${side} holds changes; checkpoint the snapshot first`); } catch (e) { if (e instanceof BenchError) throw e; }
    }
  }
  if (missing.length) fail(`snapshot folder lacks ${missing.join(" and ")}; it needs stash.db and canvas.db`);
  return real;
}

/**
 * Byte copy into a new file. The source is opened without following links and checked as a regular
 * file on the open descriptor; the target is created exclusively, so it is always a separate file.
 */
export function copyRegular(src, dest) {
  const inFd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(inFd);
    if (!st.isFile()) fail(`${basename(src)} is not a regular file`);
    const outFd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const buf = Buffer.allocUnsafe(1 << 20);
      let n;
      while ((n = readSync(inFd, buf, 0, buf.length, null)) > 0) { let off = 0; while (off < n) off += writeSync(outFd, buf, off, n - off); }
      const out = fstatSync(outFd);
      if (out.ino === st.ino && out.dev === st.dev) fail(`copy of ${basename(src)} is the same file as its source`);
      if (out.size !== st.size) fail(`copy of ${basename(src)} is incomplete`);
    } finally { closeSync(outFd); }
  } finally { closeSync(inFd); }
}

/**
 * Copies the snapshot databases into a fresh temp folder and adds the empty media store with the layout
 * marker the DB copy expects (packages/data/src/config.ts requireMediaLayout). Only the copies are ever
 * opened. Removes the folder again if any step fails, so a setup error leaves no database copy behind.
 */
export function prepareSnapshot(snap, tmpRoot = tmpdir()) {
  const real = checkSnapshot(snap);
  const tmp = mkdtempSync(join(tmpRoot, "stash-speed-"));
  try {
    for (const f of SNAPSHOT_FILES) copyRegular(join(real, f), join(tmp, f));
    let digest;
    const db = new DatabaseSync(join(tmp, "stash.db"), { readOnly: true });
    try { digest = db.prepare("SELECT receipt_digest d FROM schema_migrations WHERE version='workspace-store-v1'").get()?.d; }
    finally { db.close(); }
    if (!digest) fail("snapshot stash.db has no workspace-store-v1 migration");
    mkdirSync(join(tmp, "store/workspaces/personal"), { recursive: true, mode: 0o700 });
    writeFileSync(join(tmp, "store/workspaces/.stash-store-layout"), String(digest), { mode: 0o600 });
    return tmp;
  } catch (e) {
    removeTemp(tmp, tmpRoot);
    throw e;
  }
}

/** Removes a bench temp folder, and only one: a direct "stash-speed-" child of the temp root. */
export function removeTemp(tmp, tmpRoot = tmpdir()) {
  if (dirname(resolve(tmp)) !== resolve(tmpRoot) || !basename(tmp).startsWith("stash-speed-")) fail(`refusing to remove ${tmp}`);
  rmSync(tmp, { recursive: true, force: true });
}

/* ---------------- statuses and summaries ---------------- */

/**
 * Status codes a route may answer with. Everything else, including a failed request (code 0), fails
 * the route. The one documented exception: /connect-agents is a 404 unless the agent-connect flag is on.
 */
export function allowedCodes(path, env = process.env) {
  if (path === "/connect-agents" && env.STASH_ENABLE_BYOA !== "1") return [404];
  return null; // any 2xx
}
export const codeOk = (code, allowed) => (allowed ? allowed.includes(code) : code >= 200 && code < 300);

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]; };
export const r2 = (x) => Math.round(x * 100) / 100;

/**
 * Parses one curl result. `exit` is curl's exit code; `out` its -w output
 * "<http_code> <time_starttransfer> <time_total> <size_download> <content-length header>".
 * A nonzero exit or a body shorter or longer than its declared length is a failed transfer
 * (`transfer: false`), whatever HTTP status curl saw.
 */
export function parseCurl(exit, out) {
  const [code, ttfb, total, size, length] = String(out ?? "").trim().split(/\s+/);
  const hit = { code: Number(code) || 0, ttfb: Number(ttfb) * 1000 || 0, total: Number(total) * 1000 || 0, size: Number(size) || 0, transfer: true };
  if (exit !== 0) { hit.transfer = false; hit.error = `curl exit ${exit}`; }
  else if (length && /^\d+$/.test(length) && Number(length) !== hit.size) { hit.transfer = false; hit.error = `got ${hit.size} of ${length} bytes`; }
  return hit;
}

/** The environment for curl: no config home and no proxy settings, which could reroute or rewrite requests. */
export function curlEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^(curl_home|(http|https|all|no)_proxy)$/i.test(k)) delete out[k];
  return out;
}

/**
 * One GET with curl, at most 60 s, with no config file, proxy or redirect following. A nonzero curl exit (a timeout included) or a body that does not match
 * its Content-Length is a failed transfer.
 */
export function curlGet(url, bodyFile) {
  // -q must come first: it stops curl reading any .curlrc (which could add -L and hide a redirect).
  const argv = ["-q", "-s", "-g", "--noproxy", "*", "--max-redirs", "0", "--max-time", "60", "-o", bodyFile ?? "/dev/null", "-H", "accept: text/html,application/json", "-w", "%{http_code} %{time_starttransfer} %{time_total} %{size_download} %header{content-length}", url];
  return new Promise((done) => execFile("curl", argv, { env: curlEnv() }, (err, stdout) => done(parseCurl(err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout))));
}

/**
 * Hash of a captured body, or null when the capture failed (bad status, incomplete transfer, or no file
 * for a non-empty body): a partial body is never hashed. curl writes no file for an empty body. Pages: the visible markup only, not full HTML bytes, because script
 * and link tags carry build IDs and the RSC payload, which change per build. Other bodies: every byte.
 */
export function bodyHashOf(hit, file, kind, allowed = null) {
  if (!hit.transfer || !codeOk(hit.code, allowed)) return null;
  if (!existsSync(file)) return hit.size === 0 ? createHash("sha256").update("").digest("hex") : null;
  const body = kind === "page" ? readFileSync(file, "utf8").replace(/<script\b[\s\S]*?<\/script>/g, "").replace(/<link\b[^>]*>/g, "") : readFileSync(file);
  return createHash("sha256").update(body).digest("hex");
}

/**
 * Summary for one route from every hit it made (warm-up, timed and body capture). Latency comes from
 * the timed hits only. The route fails, whatever its latency, if any hit has an unexpected status or an
 * incomplete transfer, or if the hits do not all share one status.
 */
export function summarize(t, { warm = [], timed, capture = [], error = null }, allowed = null) {
  const all = [...warm, ...timed, ...capture];
  // What judge() cannot recompute from the status histogram: failed transfers, a failed capture, a thrown error.
  const problems = [];
  for (const h of [...warm, ...timed]) if (h.transfer === false) problems.push({ kind: "transfer", detail: h.error ?? "failed transfer" });
  for (const h of capture) if (h.transfer === false || !codeOk(h.code, allowed)) problems.push({ kind: "capture", detail: `body capture: ${h.error ?? `status ${h.code}`}` });
  if (error) problems.push({ kind: "error", detail: error });
  const bad = all.filter((h) => !codeOk(h.code, allowed) || h.transfer === false);
  const codes = {};
  for (const h of all) codes[h.code] = (codes[h.code] ?? 0) + 1;
  const mixed = Object.keys(codes).length > 1;
  const noSamples = !timed.length || timed.some((h) => !Number.isFinite(h.ttfb));
  const errors = [...new Set([...bad.map((h) => h.error ?? `status ${h.code}`), ...(mixed ? [`mixed statuses ${Object.keys(codes).join("/")}`] : []), ...(error ? [error] : []), ...(noSamples ? ["no valid timed samples"] : [])])];
  const failed = bad.length + (mixed && !bad.length ? 1 : 0) + (error ? 1 : 0) + (noSamples ? 1 : 0);
  const ttfb = timed.map((h) => h.ttfb), total = timed.map((h) => h.total);
  const p50 = ttfb.length ? r2(pct(ttfb, 50)) : null;
  return {
    ...t,
    code: bad.length ? bad[0].code : timed.at(-1)?.code,
    codes,
    failed,
    errors,
    problems: [...new Map(problems.map((p) => [`${p.kind}|${p.detail}`, p])).values()],
    bytes: timed.at(-1)?.size,
    p50, p95: ttfb.length ? r2(pct(ttfb, 95)) : null, min: ttfb.length ? r2(Math.min(...ttfb)) : null, max: ttfb.length ? r2(Math.max(...ttfb)) : null,
    totalP50: total.length ? r2(pct(total, 50)) : null,
    samples: ttfb.map(r2),
    ok: failed || p50 === null ? "FAIL" : p50 < 15 ? "yes" : "no",
  };
}

/* ---------------- comparing runs ---------------- */

const key = (r) => `${r.kind} ${r.path}`;
/** Which statuses a route returned, ignoring how many hits each (sample counts may differ between runs). */
const statusSet = (r) => Object.keys(r.codes).sort().join("/");

/**
 * Compares two reports route by route, matched by kind and exact request path (query included). Only the
 * comparison: routes present in one run only and changed statuses. Whether each report is itself valid is
 * judge()'s job; judgeDiff() runs both. Rows show the redacted display name only.
 */
export function diffReports(a, b) {
  const A = new Map(a.results.map((r) => [key(r), r]));
  const B = new Map(b.results.map((r) => [key(r), r]));
  const keys = [...new Set([...A.keys(), ...B.keys()])];
  const problems = [];
  if (!keys.length) problems.push("both runs are empty; nothing to compare");
  const rows = keys.map((k) => {
    const o = A.get(k), n = B.get(k);
    const name = (n ?? o).name;
    let note = "";
    if (!o) { note = `missing in ${a.label}`; problems.push(`${name}: ${note}`); }
    else if (!n) { note = `missing in ${b.label}`; problems.push(`${name}: ${note}`); }
    else if (o.code !== n.code) { note = `status ${o.code} → ${n.code}`; problems.push(`${name}: ${note}`); }
    else if (o.codes && n.codes && statusSet(o) !== statusSet(n)) { note = `statuses ${statusSet(o)} → ${statusSet(n)}`; problems.push(`${name}: ${note}`); }
    for (const [r, l] of [[o, a.label], [n, b.label]]) if (r && !r.codes) note ||= `${l}: legacy report, only the last status was recorded`;
    const d = o && n && o.p50 != null && n.p50 != null ? n.p50 - o.p50 : null;
    const same = (n ?? o).kind === "page" ? "same markup" : "same bytes";
    return {
      route: name,
      [`${a.label} p50`]: o?.p50 ?? "", [`${b.label} p50`]: n?.p50 ?? "",
      [`${a.label} p95`]: o?.p95 ?? "", [`${b.label} p95`]: n?.p95 ?? "",
      [`${a.label} code`]: o?.code ?? "", [`${b.label} code`]: n?.code ?? "",
      "Δp50": d === null ? "" : r2(d), "Δ%": d === null || !o.p50 ? "" : r2((d / o.p50) * 100),
      body: !o?.bodyHash || !n?.bodyHash ? "" : o.bodyHash === n.bodyHash ? same : "DIFFERENT",
      note,
    };
  });
  return { rows, problems };
}

/* ---------------- the one verdict ---------------- */

/**
 * Status rule for a saved report. New reports record whether the agent-connect flag was on; for older ones
 * either a 2xx or the documented /connect-agents 404 is accepted.
 */
const statusRule = (report) => (path, code) => typeof report.byoa === "boolean"
  ? codeOk(code, allowedCodes(path, { STASH_ENABLE_BYOA: report.byoa ? "1" : "" }))
  : codeOk(code, null) || codeOk(code, allowedCodes(path, {}));

/**
 * Every failure a report records, recomputed from its raw evidence rather than its stored ok/failed fields.
 * This is the only place that decides pass or fail: run and discover judge the report they just made, and
 * diff judges both inputs, so a failure a mode recorded can never be accepted later. Kinds:
 *   server-exit  a server exited or did not start      server-down  a server stopped answering by the end
 *   status       a status the bench does not expect    mixed        hits of one route with different statuses
 *   transfer     curl failed or the body was short     capture      the response body was not captured
 *   samples      no valid timed samples                missing      an expected route or page has no record
 *   navigation   a browser load threw                  redirect     a browser load was redirected
 *   duplicate    a route recorded twice                error        an error thrown while measuring
 *   compare      (diff only) the two runs do not cover the same routes with the same statuses
 */
export function judge(report) {
  const out = new Map();
  const add = (kind, where, detail) => out.set(`${kind}|${where}|${detail}`, { kind, where, detail });
  const ok = statusRule(report);
  for (const p of report.serverProblems ?? []) add(/exited|did not start/.test(p) ? "server-exit" : "server-down", "servers", p);

  if (report.mode === "discover") {
    const navs = report.navs ?? [];
    if (!(report.pages ?? []).length) add("missing", "discover", "no pages to discover");
    for (const name of report.pages ?? []) if (!navs.some((n) => n.name === name)) add("missing", name, "no page load recorded");
    for (const p of loadProblems(navs, ok)) add(p.kind, p.where, p.detail);
    return [...out.values()];
  }
  if (report.mode !== undefined && report.mode !== "run") { add("compare", "report", `not a run report (mode ${JSON.stringify(report.mode)})`); return [...out.values()]; }

  const rows = Array.isArray(report.results) ? report.results : [];
  if (!rows.length) add("missing", "run", "no routes timed");
  const seen = new Set();
  for (const r of rows) {
    const where = r.name ?? r.path;
    if (seen.has(key(r))) add("duplicate", where, "route recorded twice");
    seen.add(key(r));
    const before = out.size;
    for (const p of r.problems ?? []) add(p.kind, where, p.detail);
    const codes = r.codes ? Object.keys(r.codes).map(Number) : [r.code];
    if (codes.length > 1) add("mixed", where, `mixed statuses ${codes.join("/")}`);
    for (const c of codes) if (!ok(r.path, c)) add("status", where, `status ${c}`);
    if (r.p50 == null || (Array.isArray(r.samples) && !r.samples.length)) add("samples", where, "no valid timed samples");
    if (report.captured && !r.bodyHash) add("capture", where, "response body not captured");
    // An older row that says it failed but shows none of the above still fails.
    if (out.size === before && (r.failed || r.ok === "FAIL")) add("error", where, (r.errors ?? []).join("; ") || "route failed");
  }
  for (const name of report.routes ?? []) if (!rows.some((r) => r.name === name)) add("missing", name, "route not in the report");

  if (Array.isArray(report.vitalsPages)) {
    if (!report.vitalsPages.length) add("missing", "vitals", "no page to measure");
    const vit = Array.isArray(report.vitals) ? report.vitals : [];
    for (const name of report.vitalsPages) if (!vit.some((v) => v.name === name)) add("missing", `vitals ${name}`, "no measurement");
    for (const p of loadProblems(vit, ok)) add(p.kind, `vitals ${p.where}`, p.detail);
    for (const v of vit) if (!loadProblems([v], ok).length && v.ttfb == null) add("samples", `vitals ${v.name}`, "no navigation timing");
  } else if (Array.isArray(report.vitals)) {
    for (const v of report.vitals) if (v.error) add("error", `vitals ${v.name}`, v.error);
  }
  return [...out.values()];
}

/** Both reports judged on their own, plus the comparison. Any failure fails the diff. */
export function judgeDiff(a, b) {
  const tag = (r) => (f) => ({ ...f, where: `${r.label}: ${f.where}` });
  const cmp = diffReports(a, b);
  return {
    rows: cmp.rows,
    failures: [...judge(a).map(tag(a)), ...judge(b).map(tag(b)), ...cmp.problems.map((detail) => ({ kind: "compare", where: "diff", detail }))],
  };
}

/** The single exit rule: any recorded failure is exit 1. (Setup errors, thrown as BenchError, are exit 2.) */
export const exitFor = (failures) => (failures.length ? 1 : 0);
export const formatFailures = (failures) => failures.map((f) => `  [${f.kind}] ${f.where}: ${f.detail}`).join("\n");

/**
 * One vitals record from several loads of a page: each number is the median. A load that did not pass
 * (an error, an extra document, a route change) is returned as it is, so it is judged, not averaged away.
 */
export function medianVitals(loads, base) {
  const broken = loads.find((v) => v.error || v.landed || (v.docs && v.docs.length !== 1));
  if (broken) return broken;
  // Loads that disagree on status: report one that is not a 2xx, whichever load it was.
  if (loads.some((v) => v.status !== loads[0].status)) return loads.find((v) => !(v.status >= 200 && v.status < 300)) ?? loads.find((v) => v.status !== loads[0].status);
  const out = { ...loads[0] };
  for (const [k, v] of Object.entries(out)) {
    if (k === "status" || typeof v !== "number") continue;
    const xs = loads.map((r) => r[k]).filter((x) => typeof x === "number").sort((a, b) => a - b);
    // A number missing from any load stays missing.
    const mid = xs.length >> 1;
    out[k] = xs.length === loads.length ? (xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2) : null;
  }
  return out;
}
