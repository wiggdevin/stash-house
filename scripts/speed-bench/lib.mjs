/**
 * Pure helpers for bench.mjs, kept apart so lib.test.mjs can exercise them without servers or library data.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
  mkdirSync(dirname(dir), { recursive: true });
  resultsRoot(dirname(dir));
  try { mkdirSync(dir); } catch (e) { if (e?.code === "EEXIST") fail(`results folder ${basename(dir)} already exists`); throw e; }
  mkdirSync(join(dir, "bodies"));
  return dir;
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

/** One GET with curl. A nonzero curl exit or a body that does not match its Content-Length is a failed transfer. */
export function curlGet(url, bodyFile) {
  const argv = ["-s", "-o", bodyFile ?? "/dev/null", "-H", "accept: text/html,application/json", "-w", "%{http_code} %{time_starttransfer} %{time_total} %{size_download} %header{content-length}", url];
  return new Promise((done) => execFile("curl", argv, (err, stdout) => done(parseCurl(err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout))));
}

/**
 * Hash of a captured body, or null when the capture failed (bad status, incomplete transfer, no file):
 * a partial body is never hashed. Pages: the visible markup only, not full HTML bytes, because script
 * and link tags carry build IDs and the RSC payload, which change per build. Other bodies: every byte.
 */
export function bodyHashOf(hit, file, kind, allowed = null) {
  if (!hit.transfer || !codeOk(hit.code, allowed) || !existsSync(file)) return null;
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
  const bad = all.filter((h) => !codeOk(h.code, allowed) || h.transfer === false);
  const codes = {};
  for (const h of all) codes[h.code] = (codes[h.code] ?? 0) + 1;
  const mixed = Object.keys(codes).length > 1;
  const errors = [...new Set([...bad.map((h) => h.error ?? `status ${h.code}`), ...(mixed ? [`mixed statuses ${Object.keys(codes).join("/")}`] : []), ...(error ? [error] : [])])];
  const failed = bad.length + (mixed && !bad.length ? 1 : 0) + (error ? 1 : 0);
  const ttfb = timed.map((h) => h.ttfb), total = timed.map((h) => h.total);
  const p50 = ttfb.length ? r2(pct(ttfb, 50)) : null;
  return {
    ...t,
    code: bad.length ? bad[0].code : timed.at(-1)?.code,
    codes,
    failed,
    errors,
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
 * Compares two reports route by route, matched by kind and exact request path (query included).
 * Routes present in only one run, a changed status code or a failed route make the comparison fail.
 * Rows show the redacted display name only.
 */
export function diffReports(a, b) {
  const A = new Map(a.results.map((r) => [key(r), r]));
  const B = new Map(b.results.map((r) => [key(r), r]));
  const keys = [...new Set([...A.keys(), ...B.keys()])];
  const problems = [];
  const rows = keys.map((k) => {
    const o = A.get(k), n = B.get(k);
    const name = (n ?? o).name;
    let note = "";
    if (!o) { note = `missing in ${a.label}`; problems.push(`${name}: ${note}`); }
    else if (!n) { note = `missing in ${b.label}`; problems.push(`${name}: ${note}`); }
    else if (o.code !== n.code) { note = `status ${o.code} → ${n.code}`; problems.push(`${name}: ${note}`); }
    else if (o.codes && n.codes && statusSet(o) !== statusSet(n)) { note = `statuses ${statusSet(o)} → ${statusSet(n)}`; problems.push(`${name}: ${note}`); }
    for (const [r, l] of [[o, a.label], [n, b.label]]) if (r && (r.failed || r.ok === "FAIL")) { note ||= `failed in ${l}`; problems.push(`${name}: failed requests in ${l}`); }
    const d = o && n ? n.p50 - o.p50 : null;
    const same = (n ?? o).kind === "page" ? "same markup" : "same bytes";
    return {
      route: name,
      [`${a.label} p50`]: o?.p50 ?? "", [`${b.label} p50`]: n?.p50 ?? "",
      [`${a.label} p95`]: o?.p95 ?? "", [`${b.label} p95`]: n?.p95 ?? "",
      "Δp50": d === null ? "" : r2(d), "Δ%": d === null ? "" : r2((d / o.p50) * 100),
      body: !o?.bodyHash || !n?.bodyHash ? "" : o.bodyHash === n.bodyHash ? same : "DIFFERENT",
      note,
    };
  });
  return { rows, problems, ok: problems.length === 0 };
}
