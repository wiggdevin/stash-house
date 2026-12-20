// Run with: node --test scripts/speed-bench/lib.test.mjs
// Synthetic data only: no servers, no library, no snapshot.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { allowedCodes, BenchError, createResultDir, diffReports, prepareSnapshot, resultDir, summarize } from "./lib.mjs";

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
    assert.equal(summarize(t, { warm: [hit(200, 1)], timed, capture: [hit(204, 1)] }).ok, "yes");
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
    assert.deepEqual(d.problems.sort(), ["/api/facets: missing in B", "/api/items/[id]: missing in A", "/api/items/[id]: missing in B"]);
    assert.ok(d.rows.every((r) => !JSON.stringify(r).includes("/api/items/one")), "rows show redacted names only");
  });

  it("fails on a status change or a failed route, passes on identical coverage", () => {
    const a = { label: "A", results: [row("/api/items/one")] };
    assert.match(diffReports(a, { label: "B", results: [row("/api/items/one", { code: 500 })] }).problems[0], /status 200 → 500/);
    assert.equal(diffReports(a, { label: "B", results: [row("/api/items/one", { failed: 3 })] }).ok, false);
    const ok = diffReports(a, { label: "B", results: [row("/api/items/one", { p50: 1 })] });
    assert.equal(ok.ok, true);
    assert.equal(ok.rows[0].body, "same bytes");
    assert.equal(ok.rows[0]["Δp50"], -1);
  });
});
