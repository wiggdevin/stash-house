/**
 * Pure helpers for bench.mjs, kept apart so lib.test.mjs can exercise them without servers or library data.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class BenchError extends Error {}
const fail = (msg) => { throw new BenchError(msg); };

/* ---------------- result folders ---------------- */

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Folder for a run label: a single safe name directly inside the results root. Never the root itself,
 * never a parent, never an existing folder (earlier results are not overwritten or deleted).
 */
export function resultDir(root, label) {
  if (typeof label !== "string" || !LABEL.test(label) || label === "." || label === "..") {
    fail(`--label must be 1-64 characters of letters, digits, ".", "_" or "-", starting with a letter or digit (got ${JSON.stringify(label ?? null)})`);
  }
  const base = resolve(root);
  const dir = resolve(base, label);
  if (dir === base || dirname(dir) !== base || basename(dir) !== label) fail(`label ${JSON.stringify(label)} does not name a folder inside the results folder`);
  if (existsSync(dir)) fail(`results for label ${JSON.stringify(label)} already exist; pick a new label or move the old folder yourself`);
  return dir;
}

/** Creates the folder chosen by resultDir(); fails rather than reuse one that appeared meanwhile. */
export function createResultDir(dir) {
  mkdirSync(dirname(dir), { recursive: true });
  try { mkdirSync(dir); } catch (e) { if (e?.code === "EEXIST") fail(`results folder ${basename(dir)} already exists`); throw e; }
  mkdirSync(join(dir, "bodies"));
  return dir;
}

/* ---------------- snapshot copy ---------------- */

export const SNAPSHOT_FILES = ["stash.db", "canvas.db"];

/**
 * Copies the snapshot databases into a fresh temp folder and adds the empty media store with the layout
 * marker the DB copy expects (packages/data/src/config.ts requireMediaLayout). Removes the folder again
 * if any step fails, so a setup error leaves no database copy behind.
 */
export function prepareSnapshot(snap, tmpRoot = tmpdir()) {
  if (!snap) fail("set STASH_BENCH_SNAPSHOT to a snapshot folder with stash.db and canvas.db");
  const missing = SNAPSHOT_FILES.filter((f) => !existsSync(join(snap, f)));
  if (missing.length) fail(`snapshot folder lacks ${missing.join(" and ")}; it needs stash.db and canvas.db`);
  const tmp = mkdtempSync(join(tmpRoot, "stash-speed-"));
  try {
    for (const f of SNAPSHOT_FILES) cpSync(join(snap, f), join(tmp, f));
    let digest;
    const db = new DatabaseSync(join(tmp, "stash.db"), { readOnly: true });
    try { digest = db.prepare("SELECT receipt_digest d FROM schema_migrations WHERE version='workspace-store-v1'").get()?.d; }
    finally { db.close(); }
    if (!digest) fail("snapshot stash.db has no workspace-store-v1 migration");
    mkdirSync(join(tmp, "store/workspaces/personal"), { recursive: true, mode: 0o700 });
    writeFileSync(join(tmp, "store/workspaces/.stash-store-layout"), String(digest), { mode: 0o600 });
    return tmp;
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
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
 * Summary for one route from every hit it made (warm-up, timed and body capture). Latency comes from
 * the timed hits only; any unexpected status anywhere marks the route failed, whatever its latency.
 */
export function summarize(t, { warm = [], timed, capture = [] }, allowed = null) {
  const all = [...warm, ...timed, ...capture];
  const bad = all.filter((h) => !codeOk(h.code, allowed));
  const codes = {};
  for (const h of all) codes[h.code] = (codes[h.code] ?? 0) + 1;
  const ttfb = timed.map((h) => h.ttfb), total = timed.map((h) => h.total);
  const p50 = r2(pct(ttfb, 50));
  return {
    ...t,
    code: bad.length ? bad[0].code : timed.at(-1)?.code,
    codes,
    failed: bad.length,
    bytes: timed.at(-1)?.size,
    p50, p95: r2(pct(ttfb, 95)), min: r2(Math.min(...ttfb)), max: r2(Math.max(...ttfb)), totalP50: r2(pct(total, 50)),
    samples: ttfb.map(r2),
    ok: bad.length ? "FAIL" : p50 < 15 ? "yes" : "no",
  };
}

/* ---------------- comparing runs ---------------- */

const key = (r) => `${r.kind} ${r.path}`;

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
