// Run with: node --test scripts/speed-bench/lib.test.mjs
// Synthetic data only: no library, no real snapshot. The curl tests use a throwaway loopback server.
import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { allowedCodes, codeOk, BENCH_DIST, benchDist, BenchError, bodyHashOf, checkGeneratedFile, checkLabel, checkTree, createResultDir, curlEnv, curlGet, ensureResultsRoot, existingResultDir, judgeDiff, loadProblems, hitCounts, medianVitals, parseCurl, prepareSnapshot, readReport, removeTemp, resultDir, resultsRoot, startServer, stopServer, summarize } from "./lib.mjs";

/** diff as the CLI sees it: both reports judged, plus the comparison. */
const diffReports = (a, b) => {
  const j = judgeDiff(a, b);
  return { ok: !j.failures.length, rows: j.rows, problems: j.failures.map((f) => `${f.where}: ${f.detail}`) };
};

const scratch = mkdtempSync(join(tmpdir(), "speed-bench-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("resultDir", () => {
  const root = join(scratch, "results");
  mkdirSync(join(root, "prior"), { recursive: true });
  writeFileSync(join(root, "prior", "results.json"), "{}");

  it("accepts a plain label as a direct child of the results folder", () => {
    assert.equal(resultDir(root, "next-1.2_b"), join(root, "next-1.2_b"));
  });

  it("refuses labels that resolve to the root, a parent or another folder", () => {
    for (const bad of ["", ".", "..", "../x", "a/b", "/abs", "..\\x", ".hidden", "-x", "a b", "x".repeat(65), undefined, null]) {
      assert.throws(() => resultDir(root, bad), BenchError, `label ${JSON.stringify(bad)}`);
    }
  });

  it("refuses an existing label and leaves its results in place", () => {
    assert.throws(() => resultDir(root, "prior"), /already exist/);
    assert.ok(existsSync(join(root, "prior", "results.json")));
  });

  it("creates the folder exclusively", () => {
    const dir = resultDir(root, "fresh");
    createResultDir(dir);
    assert.ok(existsSync(join(dir, "bodies")));
    assert.throws(() => createResultDir(dir), /already exists/);
  });
});

describe("prepareSnapshot", () => {
  const tmpRoot = join(scratch, "tmp");
  mkdirSync(tmpRoot);
  const snapshot = (name, { canvas = true, digest = "d1" } = {}) => {
    const dir = join(scratch, name);
    mkdirSync(dir);
    const db = new DatabaseSync(join(dir, "stash.db"));
    db.exec("CREATE TABLE schema_migrations(version TEXT, receipt_digest TEXT)");
    if (digest) db.prepare("INSERT INTO schema_migrations VALUES ('workspace-store-v1', ?)").run(digest);
    db.close();
    if (canvas) writeFileSync(join(dir, "canvas.db"), "");
    return dir;
  };

  it("leaves no copy behind when the migration is missing", () => {
    assert.throws(() => prepareSnapshot(snapshot("no-migration", { digest: null }), tmpRoot), /workspace-store-v1/);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it("requires both databases before copying anything", () => {
    assert.throws(() => prepareSnapshot(snapshot("no-canvas", { canvas: false }), tmpRoot), /canvas\.db/);
    assert.throws(() => prepareSnapshot(undefined, tmpRoot), /STASH_BENCH_SNAPSHOT/);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it("copies both databases and writes the layout marker", () => {
    const tmp = prepareSnapshot(snapshot("good"), tmpRoot);
    for (const f of ["stash.db", "canvas.db", "store/workspaces/personal", "store/workspaces/.stash-store-layout"]) assert.ok(existsSync(join(tmp, f)), f);
    rmSync(tmp, { recursive: true });
  });
});

describe("summarize", () => {
  const hit = (code, ttfb) => ({ code, ttfb, total: ttfb, size: 10 });
  const t = { kind: "api", name: "/api/x", path: "/api/x" };

  it("fails a route whose timed hits mostly errored, however fast", () => {
    const timed = [...Array(29).fill(hit(500, 1)), hit(200, 23)];
    const r = summarize(t, { timed });
    assert.equal(r.failed, 29);
    assert.equal(r.code, 500);
    assert.equal(r.ok, "FAIL");
  });

  it("counts warm-up, capture and request errors (status 0)", () => {
    const timed = Array(30).fill(hit(200, 2));
    assert.equal(summarize(t, { warm: [hit(503, 1)], timed }).ok, "FAIL");
    assert.equal(summarize(t, { timed, capture: [hit(0, 0)] }).ok, "FAIL");
    assert.equal(summarize(t, { warm: [hit(200, 1)], timed, capture: [hit(200, 1)] }).ok, "yes");
  });

  it("passes or misses on p50 once every status is expected", () => {
    assert.equal(summarize(t, { timed: Array(30).fill(hit(200, 20)) }).ok, "no");
  });

  it("allows only the documented /connect-agents 404 with the flag off", () => {
    assert.deepEqual(allowedCodes("/connect-agents", {}), [404]);
    assert.equal(allowedCodes("/connect-agents", { STASH_ENABLE_BYOA: "1" }), null);
    assert.equal(allowedCodes("/boards", {}), null);
    const page = { kind: "page", name: "/connect-agents", path: "/connect-agents" };
    assert.equal(summarize(page, { timed: Array(30).fill(hit(404, 2)) }, [404]).ok, "yes");
    assert.equal(summarize(page, { timed: Array(30).fill(hit(200, 2)) }, [404]).ok, "FAIL");
    assert.equal(summarize(t, { timed: Array(30).fill(hit(404, 2)) }).ok, "FAIL");
  });
});

describe("diffReports", () => {
  const row = (path, extra = {}) => ({ kind: "api", name: "/api/items/[id]", path, code: 200, p50: 2, p95: 3, bodyHash: "h", ...extra });

  it("matches routes by exact path, not by redacted name", () => {
    const a = { label: "A", results: [row("/api/items/one"), row("/api/facets", { name: "/api/facets" })] };
    const b = { label: "B", results: [row("/api/items/two", { code: 404 })] };
    const d = diffReports(a, b);
    assert.equal(d.ok, false);
    assert.deepEqual(d.problems.sort(), ["B: /api/items/[id]: status 404", "diff: /api/facets: missing in B", "diff: /api/items/[id]: missing in A", "diff: /api/items/[id]: missing in B"]);
    assert.ok(d.rows.every((r) => !JSON.stringify(r).includes("/api/items/one")), "rows show redacted names only");
  });

  it("fails on a status change or a failed route, passes on identical coverage", () => {
    const a = { label: "A", results: [row("/api/items/one")] };
    assert.match(diffReports(a, { label: "B", results: [row("/api/items/one", { code: 500 })] }).problems.join("\n"), /status 200 → 500/);
    assert.equal(diffReports(a, { label: "B", results: [row("/api/items/one", { failed: 3 })] }).ok, false);
    const ok = diffReports(a, { label: "B", results: [row("/api/items/one", { p50: 1 })] });
    assert.equal(ok.ok, true);
    assert.equal(ok.rows[0].body, "same bytes");
    assert.equal(ok.rows[0]["Δp50"], -1);
  });
});

/* ---------------- second review ---------------- */

const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

describe("labels and results folders", () => {
  it("checks a label's form without touching the disk, whatever its wording", () => {
    assert.equal(checkLabel("already-exists"), "already-exists");
    assert.throws(() => checkLabel("already exists"), BenchError);
  });

  it("finds an earlier run only as a real folder inside the results root", () => {
    const root = join(scratch, "results-2");
    mkdirSync(join(root, "real"), { recursive: true });
    mkdirSync(join(scratch, "elsewhere"));
    symlinkSync(join(scratch, "elsewhere"), join(root, "linked"));
    assert.equal(existingResultDir(root, "real"), join(root, "real"));
    assert.throws(() => existingResultDir(root, "missing"), /no results/);
    assert.throws(() => existingResultDir(root, "linked"), /no results/);
    assert.throws(() => resultDir(root, "linked"), /already exist/);
  });

  it("refuses a results root that is a link", () => {
    mkdirSync(join(scratch, "target"));
    symlinkSync(join(scratch, "target"), join(scratch, "results-link"));
    assert.throws(() => resultsRoot(join(scratch, "results-link")), /real folder/);
    assert.throws(() => resultDir(join(scratch, "results-link"), "x"), /real folder/);
  });
});

describe("snapshot isolation", () => {
  const tmpRoot = join(scratch, "tmp-2");
  mkdirSync(tmpRoot);
  const pair = (name) => {
    const dir = join(scratch, name);
    mkdirSync(dir);
    const s = new DatabaseSync(join(dir, "stash.db"));
    s.exec("CREATE TABLE schema_migrations(version TEXT, receipt_digest TEXT); INSERT INTO schema_migrations VALUES ('workspace-store-v1', 'd1')");
    s.close();
    const c = new DatabaseSync(join(dir, "canvas.db"));
    c.exec("PRAGMA journal_mode=DELETE; CREATE TABLE doc_updates(seq INTEGER PRIMARY KEY, data BLOB)");
    c.close();
    return dir;
  };

  it("refuses database links, so the servers can never open the original", () => {
    const src = pair("iso-src");
    const linked = join(scratch, "iso-links");
    mkdirSync(linked);
    for (const f of ["stash.db", "canvas.db"]) symlinkSync(join("..", "iso-src", f), join(linked, f));
    const before = [sha(join(src, "stash.db")), sha(join(src, "canvas.db"))];
    assert.throws(() => prepareSnapshot(linked, tmpRoot), /regular file, not a link/);
    assert.deepEqual(readdirSync(tmpRoot), []);
    assert.deepEqual([sha(join(src, "stash.db")), sha(join(src, "canvas.db"))], before);
  });

  it("refuses a snapshot folder that is a link, and a database with unsaved WAL changes", () => {
    const src = pair("iso-dir");
    symlinkSync(src, join(scratch, "iso-dir-link"));
    assert.throws(() => prepareSnapshot(join(scratch, "iso-dir-link"), tmpRoot), /real folder, not a link/);
    writeFileSync(join(src, "canvas.db-wal"), "pending");
    assert.throws(() => prepareSnapshot(src, tmpRoot), /canvas\.db-wal holds changes/);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it("makes independent copies: writing a copy in WAL mode leaves the source bytes unchanged", () => {
    const src = pair("iso-good");
    const before = [sha(join(src, "stash.db")), sha(join(src, "canvas.db"))];
    const tmp = prepareSnapshot(src, tmpRoot);
    for (const f of ["stash.db", "canvas.db"]) {
      const db = new DatabaseSync(join(tmp, f));
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS probe(x); INSERT INTO probe VALUES (1)");
      db.close();
    }
    assert.deepEqual([sha(join(src, "stash.db")), sha(join(src, "canvas.db"))], before);
    assert.deepEqual(readdirSync(src).sort(), ["canvas.db", "stash.db"]);
    removeTemp(tmp, tmpRoot);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it("removes only its own temp folders", () => {
    mkdirSync(join(tmpRoot, "keep"));
    assert.throws(() => removeTemp(join(tmpRoot, "keep"), tmpRoot), /refusing/);
    assert.throws(() => removeTemp(tmpRoot, tmpRoot), /refusing/);
    assert.throws(() => removeTemp(join(scratch, "stash-speed-x"), tmpRoot), /refusing/);
    assert.ok(existsSync(join(tmpRoot, "keep")));
  });
});

describe("transfers", () => {
  // Raw loopback server: each request gets the next scripted reply.
  const serve = (replies) => new Promise((ok) => {
    let i = 0;
    const srv = net.createServer((sock) => sock.once("data", () => {
      const r = replies[Math.min(i++, replies.length - 1)];
      if (r === null) return sock.destroy();
      sock.end(r);
    }));
    srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${srv.address().port}/x`, close: () => srv.close() }));
  });
  const full = "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc";
  const short = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nabc";

  it("parses curl output and fails a nonzero exit or a length mismatch", () => {
    assert.equal(parseCurl(0, "200 0.001 0.002 3 3").transfer, true);
    assert.equal(parseCurl(0, "200 0.001 0.002 3 ").transfer, true);
    assert.equal(parseCurl(18, "200 0.001 0.002 3 100").transfer, false);
    assert.equal(parseCurl(0, "200 0.001 0.002 3 100").transfer, false);
    assert.equal(parseCurl(7, "").code, 0);
  });

  it("marks a truncated 200 as a failed transfer with real curl, and never hashes it", async () => {
    const s = await serve([short]);
    try {
      const f = join(scratch, "short.body");
      const hit = await curlGet(s.url, f);
      assert.equal(hit.code, 200);
      assert.equal(hit.transfer, false);
      assert.equal(bodyHashOf(hit, f, "api"), null);
      assert.equal(summarize({ kind: "api", name: "x", path: "/x" }, { timed: [hit] }).ok, "FAIL");
    } finally { s.close(); }
  });

  it("keeps a failed body capture as a failed route with no hash", async () => {
    const s = await serve([full, null]);
    try {
      const ok = await curlGet(s.url);
      assert.equal(ok.transfer, true);
      const f = join(scratch, "dropped.body");
      const cap = await curlGet(s.url, f);
      assert.equal(cap.transfer, false);
      assert.equal(bodyHashOf(cap, f, "api"), null);
      const r = summarize({ kind: "api", name: "x", path: "/x" }, { timed: [ok], capture: [cap] });
      assert.equal(r.ok, "FAIL");
      assert.ok(r.p50 !== null, "latency is still reported");
    } finally { s.close(); }
  });

  it("hashes a complete body", async () => {
    const s = await serve([full]);
    try {
      const f = join(scratch, "full.body");
      const hit = await curlGet(s.url, f);
      assert.equal(hit.transfer, true);
      assert.equal(bodyHashOf(hit, f, "api"), createHash("sha256").update("abc").digest("hex"));
    } finally { s.close(); }
  });
});

describe("status consistency", () => {
  const hit = (code) => ({ code, ttfb: 1, total: 1, size: 1, transfer: true });
  const t = { kind: "api", name: "/api/x", path: "/api/x" };

  it("fails a route whose hits do not share one status, even if all are 2xx", () => {
    const r = summarize(t, { timed: [hit(204), hit(200)], capture: [hit(200)] });
    assert.equal(r.ok, "FAIL");
    assert.match(r.errors.join(), /mixed statuses/);
  });

  it("records an error thrown for a route as a failure", () => {
    const r = summarize(t, { warm: [hit(200)], timed: [], error: "boom" });
    assert.equal(r.ok, "FAIL");
    assert.deepEqual(r.errors, ["boom", "no valid timed samples"]);
  });

  it("diff fails when the set of statuses changes, not when only counts do", () => {
    const row = (codes) => ({ ...t, code: 200, codes, p50: 1, p95: 1 });
    assert.equal(diffReports({ label: "A", results: [row({ 200: 3 })] }, { label: "B", results: [row({ 200: 2, 204: 1 })] }).ok, false);
    assert.equal(diffReports({ label: "A", results: [row({ 200: 3 })] }, { label: "B", results: [row({ 200: 36 })] }).ok, true);
    assert.equal(diffReports({ label: "A", results: [{ ...t, code: 200, p50: 1 }] }, { label: "B", results: [row({ 200: 36 })] }).ok, true, "legacy report without codes");
  });
});

/* ---------------- third review ---------------- */

describe("bench build folder", () => {
  const web = (name) => { const d = join(scratch, name, "apps/web"); mkdirSync(d, { recursive: true }); return d; };
  const sentinel = (dir) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "sentinel"), "keep"); return join(dir, "sentinel"); };

  it("refuses a linked .tmp ancestor, so Next can never empty a folder elsewhere", () => {
    const w = web("dist-link");
    const outside = join(scratch, "dist-link-outside");
    const keep = sentinel(join(outside, "next-bench"));
    symlinkSync(outside, join(w, ".tmp"));
    assert.throws(() => benchDist(w, { create: true }), /real folder, not a link/);
    assert.equal(readFileSync(keep, "utf8"), "keep");
  });

  it("refuses a linked build folder", () => {
    const w = web("dist-link2");
    const outside = join(scratch, "dist-link2-outside");
    const keep = sentinel(outside);
    mkdirSync(join(w, ".tmp"));
    symlinkSync(outside, join(w, BENCH_DIST));
    assert.throws(() => benchDist(w, { create: true }), /real folder, not a link/);
    assert.equal(readFileSync(keep, "utf8"), "keep");
  });

  it("refuses an ordinary existing folder the bench did not make", () => {
    const w = web("dist-foreign");
    const keep = sentinel(join(w, BENCH_DIST));
    assert.throws(() => benchDist(w, { create: true }), /not made by the bench/);
    assert.throws(() => benchDist(w), /not made by the bench/);
    assert.equal(readFileSync(keep, "utf8"), "keep");
  });

  it("creates its own folder, accepts it again, and refuses a replacement or a linked owner record", () => {
    const w = web("dist-own");
    assert.throws(() => benchDist(w), /run `bench.mjs build` first/);
    const d = benchDist(w, { create: true });
    assert.equal(d, join(w, BENCH_DIST));
    assert.equal(benchDist(w), d);
    rmSync(d, { recursive: true });
    mkdirSync(d);
    assert.throws(() => benchDist(w), /not the folder the bench made/);
    rmSync(join(w, ".tmp"), { recursive: true });
    mkdirSync(join(w, BENCH_DIST), { recursive: true });
    writeFileSync(join(scratch, "fake-owner"), "1:1");
    symlinkSync(join(scratch, "fake-owner"), join(w, ".tmp/next-bench.owner"));
    assert.throws(() => benchDist(w), /not made by the bench/);
  });
});

describe("reading reports", () => {
  it("reads a regular results.json and refuses a link to a report elsewhere", () => {
    const root = join(scratch, "results-3");
    mkdirSync(join(root, "ok"), { recursive: true });
    mkdirSync(join(root, "linked"));
    writeFileSync(join(root, "ok", "results.json"), JSON.stringify({ label: "ok", results: [] }));
    writeFileSync(join(scratch, "external.json"), JSON.stringify({ label: "external", results: [] }));
    symlinkSync(join(scratch, "external.json"), join(root, "linked", "results.json"));
    assert.equal(readReport(existingResultDir(root, "ok")).label, "ok");
    assert.throws(() => readReport(existingResultDir(root, "linked")), /missing or a link/);
  });
});

describe("counts and empty runs", () => {
  it("requires whole-number counts, at least one timed hit", () => {
    assert.deepEqual(hitCounts({}), { warm: 5, hits: 30 });
    assert.deepEqual(hitCounts({ STASH_BENCH_WARM: "0", STASH_BENCH_HITS: "1" }), { warm: 0, hits: 1 });
    for (const bad of [{ STASH_BENCH_HITS: "0" }, { STASH_BENCH_HITS: "oops" }, { STASH_BENCH_HITS: "" }, { STASH_BENCH_WARM: "-1" }, { STASH_BENCH_HITS: "2.5" }]) {
      assert.throws(() => hitCounts(bad), BenchError, JSON.stringify(bad));
    }
  });

  it("counts a route with no timed samples as failed, so the exit code and table agree", () => {
    const r = summarize({ kind: "api", name: "x", path: "/x" }, { warm: [{ code: 200, ttfb: 1, total: 1, size: 1, transfer: true }], timed: [] });
    assert.equal(r.ok, "FAIL");
    assert.ok(r.failed > 0);
  });

  it("diff refuses two empty runs", () => {
    assert.equal(diffReports({ label: "A", results: [] }, { label: "B", results: [] }).ok, false);
  });
});

describe("discovery", () => {
  it("reports failed navigations and unexpected document statuses", () => {
    const navs = [
      { name: "/", path: "/", status: 200 },
      { name: "/boards", path: "/boards", status: 500 },
      { name: "/canvas", path: "/canvas", error: "net::ERR_CONNECTION_REFUSED" },
      { name: "/connect-agents", path: "/connect-agents", status: 404 },
      { name: "/new", path: "/new", status: null },
    ];
    const rule = (flags) => (path, code) => codeOk(code, allowedCodes(path, flags));
    const show = (ps) => ps.map((p) => `${p.where}: ${p.detail}`);
    assert.deepEqual(show(loadProblems(navs, rule({}))), ["/boards: status 500", "/canvas: net::ERR_CONNECTION_REFUSED", "/new: status none"]);
    assert.deepEqual(show(loadProblems([navs[3]], rule({ STASH_ENABLE_BYOA: "1" }))), ["/connect-agents: status 404"]);
  });
});

describe("servers", () => {
  it("reports a server that exits during startup, and not one the bench stopped", async () => {
    const log = join(scratch, "srv.log");
    const dies = startServer("sync", process.execPath, ["-e", "console.error('boom'); process.exit(9)"], scratch, process.env, log);
    await new Promise((ok) => dies.on("exit", ok));
    assert.match(dies.problem(), /sync exited early \(9\)/);
    dies.saveLog();
    assert.match(readFileSync(log, "utf8"), /boom/);
    const lives = startServer("web", process.execPath, ["-e", "setInterval(() => {}, 1000)"], scratch, process.env, log);
    assert.equal(lives.problem(), null);
    stopServer(lives);
    await new Promise((ok) => lives.on("exit", ok));
    assert.equal(lives.problem(), null);
    const missing = startServer("web", join(scratch, "no-such-bin"), [], scratch, process.env, log);
    await new Promise((ok) => missing.on("error", ok));
    assert.match(missing.problem(), /did not start/);
  });
});

describe("legacy reports", () => {
  const old = (code) => ({ kind: "api", name: "/api/x", path: "/api/x", code, p50: 1, p95: 1, bodyHash: "h" });
  it("fails a recorded error status even without per-hit statuses", () => {
    const d = diffReports({ label: "A", results: [old(500)] }, { label: "B", results: [old(500)] });
    assert.equal(d.ok, false);
    assert.match(d.problems.join(), /A: \/api\/x: status 500/);
  });
  it("marks old passing rows as legacy and keeps the documented 404", () => {
    const d = diffReports({ label: "A", results: [old(200)] }, { label: "B", results: [old(200)] });
    assert.equal(d.ok, true);
    assert.match(d.rows[0].note, /legacy report/);
    const page = { kind: "page", name: "/connect-agents", path: "/connect-agents", code: 404, p50: 1, p95: 1 };
    assert.equal(diffReports({ label: "A", results: [page] }, { label: "B", results: [page] }).ok, true);
  });
});

/* ---------------- fourth review ---------------- */

describe("body capture", () => {
  it("hashes an empty body curl wrote no file for, but never a missing non-empty body", () => {
    const missing = join(scratch, "never-written.body");
    const ok = (size) => ({ code: 200, ttfb: 1, total: 1, size, transfer: true });
    assert.equal(bodyHashOf(ok(0), missing, "api"), createHash("sha256").update("").digest("hex"));
    assert.equal(bodyHashOf(ok(5), missing, "api"), null);
  });
});

describe("fifth review", () => {
  const serve = (handler) => new Promise((ok) => {
    const srv = net.createServer((sock) => sock.once("data", (d) => handler(sock, d.toString())));
    srv.listen(0, "127.0.0.1", () => ok({ port: srv.address().port, close: () => srv.close() }));
  });
  const http = (code, extra = "", body = "ok") => `HTTP/1.1 ${code} X\r\nContent-Length: ${body.length}\r\nConnection: close\r\n${extra}\r\n${body}`;

  it("page loads: every document counts, not just the first one Chromium reported", () => {
    const rule = (path, code) => codeOk(code, allowedCodes(path, {}));
    const show = (navs) => loadProblems(navs, rule).map((p) => `[${p.kind}] ${p.detail}`);
    const nav = { name: "/", path: "/", status: 200, chain: [{ path: "/", status: 200 }] };
    assert.deepEqual(show([{ ...nav, docs: [{ path: "/", status: 200 }] }]), []);
    assert.deepEqual(show([{ ...nav, docs: [{ path: "/", status: 200 }, { path: "/elsewhere", status: 500 }] }]), ["[status] document /elsewhere status 500", "[redirect] documents loaded: 200 / → 500 /elsewhere"]);
    assert.deepEqual(show([{ ...nav, docs: [{ path: "/", status: 200 }, { path: "/", status: 500 }] }]), ["[status] document / status 500", "[redirect] documents loaded: 200 / → 500 /"]);
    assert.deepEqual(show([{ ...nav, docs: [{ path: "/", status: 200 }, { path: "/?error=1", status: 200 }] }]), ["[redirect] documents loaded: 200 / → 200 /?error=1"]);
    assert.deepEqual(show([{ ...nav, docs: [{ path: "/", status: 200 }], landed: "/x" }]), ["[redirect] page navigated itself to /x"]);
    assert.deepEqual(show([{ ...nav, docs: [] }]), ["[navigation] no document response recorded"]);
    // A navigation still waiting for its response when measuring ended.
    assert.deepEqual(show([{ ...nav, docs: [{ path: "/", status: 200 }, { path: "/next", status: null }] }]), ["[status] document /next status none", "[redirect] documents loaded: 200 / → none /next"]);
  });

  it("a server exit stays recorded, even once the bench has stopped it", async () => {
    const log = join(scratch, "sticky.log");
    const dies = startServer("sync", process.execPath, ["-e", "setTimeout(() => process.exit(9), 100)"], scratch, process.env, log);
    await new Promise((ok) => dies.on("exit", ok));
    await stopServer(dies);
    assert.match(dies.problem(), /sync exited early \(9\)/);
    const lives = startServer("web", process.execPath, ["-e", "setInterval(() => {}, 1000)"], scratch, process.env, log);
    await stopServer(lives);
    assert.ok(lives.exitInfo, "stopServer waits for the exit");
    assert.equal(lives.problem(), null);
    // A crash code while being stopped is still a failure.
    // Each child writes a file once its SIGTERM handler is in place.
    const ready = async (f) => { while (!existsSync(f)) await new Promise((r) => setTimeout(r, 20)); };
    const flag = (n) => JSON.stringify(join(scratch, `ready-${n}`));
    const crashes = startServer("web", process.execPath, ["-e", `process.on('SIGTERM', () => process.exit(3)); require('fs').writeFileSync(${flag("crash")}, ''); setInterval(() => {}, 1000)`], scratch, process.env, log);
    await ready(join(scratch, "ready-crash"));
    await stopServer(crashes);
    assert.match(crashes.problem(), /exited early \(3\)/);
    // One that ignores SIGTERM is killed.
    const stubborn = startServer("web", process.execPath, ["-e", `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${flag("stubborn")}, ''); setInterval(() => {}, 1000)`], scratch, process.env, log);
    await ready(join(scratch, "ready-stubborn"));
    await stopServer(stubborn, 300);
    assert.equal(stubborn.exitInfo.signal, "SIGKILL");
  });

  it("curl ignores .curlrc, CURL_HOME and proxy settings, and never follows a redirect", async () => {
    const s = await serve((sock, req) => sock.end(req.startsWith("GET /elsewhere") ? http(200) : http(302, "Location: /elsewhere\r\n", "")));
    const home = join(scratch, "curlhome");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".curlrc"), "location\n");
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { CURL_HOME: home, HOME: home, XDG_CONFIG_HOME: home, http_proxy: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9" });
      delete process.env.NO_PROXY; delete process.env.no_proxy;
      const hit = await curlGet(`http://127.0.0.1:${s.port}/`, join(scratch, "curl-body"));
      assert.equal(hit.code, 302);
      assert.equal(hit.transfer, true);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      s.close();
    }
    const env = curlEnv({ CURL_HOME: "x", https_proxy: "y", No_Proxy: "z", PATH: "p" });
    assert.deepEqual(env, { PATH: "p" });
  });

  it("each build starts from an emptied bench folder; links inside it are removed, not followed", () => {
    const w = join(scratch, "fresh", "apps/web");
    mkdirSync(w, { recursive: true });
    const dist = benchDist(w, { create: true });
    const outside = join(scratch, "fresh-outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "framework.json"), "keep");
    symlinkSync(outside, join(dist, "diagnostics"));
    writeFileSync(join(dist, "BUILD_ID"), "old");
    assert.throws(() => checkTree(dist), /is a link/);
    const again = benchDist(w, { create: true, fresh: true });
    assert.equal(again, dist);
    assert.deepEqual(readdirSync(dist), []);
    assert.equal(readFileSync(join(outside, "framework.json"), "utf8"), "keep");
    assert.equal(benchDist(w), dist, "owner record follows the new folder");
    writeFileSync(join(outside, "shared"), "keep");
    linkSync(join(outside, "shared"), join(dist, "hard"));
    assert.throws(() => checkTree(dist), /hard links/);
    rmSync(join(dist, "hard"));
    mkdirSync(join(dist, "server"));
    writeFileSync(join(dist, "server", "a.js"), "");
    assert.equal(checkTree(dist), dist);
    // Next's external-package links: allowed only directly in node_modules/ and only into the repo's packages.
    const pkgs = join(scratch, "fresh", "node_modules");
    mkdirSync(join(pkgs, ".pnpm", "pkg"), { recursive: true });
    mkdirSync(join(dist, "node_modules"));
    symlinkSync(join(pkgs, ".pnpm", "pkg"), join(dist, "node_modules", "pkg-123"));
    assert.throws(() => checkTree(dist), /is a link/, "no exception without packagesDir");
    assert.equal(checkTree(dist, { packagesDir: pkgs }), dist);
    symlinkSync(outside, join(dist, "node_modules", "evil"));
    assert.throws(() => checkTree(dist, { packagesDir: pkgs }), /evil is a link/);
    rmSync(join(dist, "node_modules", "evil"));
    symlinkSync(join(pkgs, ".pnpm", "pkg"), join(dist, "server", "pkg"));
    assert.throws(() => checkTree(dist, { packagesDir: pkgs }), /server\/pkg is a link/, "only directly in node_modules/");
  });

  it("refuses a linked or hard-linked next-env.d.ts or tsconfig.json", () => {
    const d = join(scratch, "gen");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "outside.ts"), "keep");
    assert.equal(checkGeneratedFile(join(d, "absent.d.ts")), join(d, "absent.d.ts"));
    writeFileSync(join(d, "plain.d.ts"), "");
    checkGeneratedFile(join(d, "plain.d.ts"));
    symlinkSync(join(d, "outside.ts"), join(d, "next-env.d.ts"));
    assert.throws(() => checkGeneratedFile(join(d, "next-env.d.ts")), /not a link/);
    linkSync(join(d, "outside.ts"), join(d, "tsconfig.json"));
    assert.throws(() => checkGeneratedFile(join(d, "tsconfig.json")), /hard links/);
  });

  it("creates a missing results folder (one level), and still refuses a link there", () => {
    const root = join(scratch, "fresh-results");
    assert.equal(ensureResultsRoot(root), root);
    assert.ok(lstatSync(root).isDirectory());
    assert.equal(ensureResultsRoot(root), root);
    const linked = join(scratch, "linked-results");
    symlinkSync(join(scratch, "fresh-outside"), linked);
    assert.throws(() => ensureResultsRoot(linked), /real folder/);
    assert.throws(() => ensureResultsRoot(join(scratch, "no", "such", "results")), /ENOENT/);
  });
});

describe("medianVitals", () => {
  const load = (lcp, extra = {}) => ({ name: "/", status: 200, docs: [{ status: 200 }], lcp, ...extra });
  it("takes the median of each number", () => {
    assert.equal(medianVitals([load(90), load(40), load(60)]).lcp, 60);
  });
  it("keeps a number missing when any load lacks it", () => {
    assert.equal(medianVitals([load(90), load(null), load(60)]).lcp, null);
  });
  it("returns a failed load instead of averaging it away", () => {
    assert.equal(medianVitals([load(90), load(1, { error: "boom" }), load(60)]).error, "boom");
  });
});

it("medianVitals keeps a failed status wherever it falls, and averages an even count", () => {
  const load = (status, lcp) => ({ status, lcp });
  for (let at = 0; at < 3; at++) {
    const loads = [load(200, 1), load(200, 2), load(200, 3)];
    loads[at] = load(500, 9);
    assert.equal(medianVitals(loads).status, 500, `failure at load ${at}`);
  }
  assert.equal(medianVitals([load(200, 100), load(200, 200), load(200, 400), load(200, 500)]).lcp, 300);
});
