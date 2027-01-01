// Run with: node --test scripts/speed-bench/modes.test.mjs
// Table-driven: every failure kind injected into every mode, through the mode's own code in modes.mjs and the
// one exit rule, with fake servers, hits and browser. Synthetic data only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { main } from "./modes.mjs";

const scratch = mkdtempSync(join(tmpdir(), "speed-bench-modes-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;

/**
 * Fake deps. Routes: one page "/" and one API "/api/items". Counts: no warm-ups, 2 timed hits, so each route
 * gets cold, timed, timed, capture. `inj` hooks change one thing:
 *   hit(path, phase, h, state)  returns the hit (or throws)     load(t, kind, rec, state)  returns the record
 *   browser()                   throws to fail the browser start
 * Server health is read after the mode's work finishes, as the real withServers does, so a sync that dies
 * during vitals is seen.
 */
function fakeDeps(inj = {}, results = join(scratch, `r${n++}`)) {
  mkdirSync(results, { recursive: true });
  writeFileSync(join(results, "first-load-api.json"), JSON.stringify({ "/": ["/api/items"], "media:/": [] }));
  const state = { syncAlive: true, syncListening: true, webUp: true };
  const count = new Map();
  const out = [], err = [];
  const deps = {
    env: { STASH_BENCH_WARM: "0", STASH_BENCH_HITS: "2" }, results, webPort: 6120, syncPort: 6121,
    routes: () => ({ pages: ["/"], gets: ["/api/items"] }),
    ids: () => ({}),
    warn: () => {},
    async withServers(fn) {
      const value = await fn({ env: { STASH_DB: "/fake/stash.db" }, ready: 1, keepLogs: () => {} });
      const serverProblems = [];
      if (!state.syncAlive) serverProblems.push("sync exited early (9)");
      else if (!state.syncListening) serverProblems.push("sync not accepting connections at the end of the run");
      if (!state.webUp) serverProblems.push("web not answering at the end of the run");
      return { value, serverProblems };
    },
    async hit(path, bodyFile) {
      const i = (count.get(path) ?? 0) + 1;
      count.set(path, i);
      const phase = bodyFile ? "capture" : i === 1 ? "cold" : "timed";
      let h = { code: 200, ttfb: 1, total: 1, size: 2, transfer: true };
      if (inj.hit) h = inj.hit(path, phase, h, state);
      if (bodyFile && h.transfer && !h.noFile) writeFileSync(bodyFile, "ok");
      return h;
    },
    async openBrowser() {
      if (inj.browser) inj.browser();
      return {
        close: async () => {},
        async load(t, kind) {
          let rec = { name: t.name, path: t.path, status: 200, chain: [{ path: t.path, status: 200 }] };
          rec = kind === "discover" ? { ...rec, calls: ["/api/items"], media: [], other: [] } : { ...rec, ttfb: 1, fcp: 2, lcp: 3, jsFiles: 1, jsEncodedBytes: 1, jsDecodedBytes: 1, htmlEncodedBytes: 1 };
          return inj.load ? inj.load(t, kind, rec, state) : rec;
        },
      };
    },
    build: async () => 0,
    out: (s) => out.push(s), err: (s) => err.push(s),
  };
  return { deps, state, out, err, results };
}

/* Injections. Each names the failure kinds judge() must report for it. */
const api = (path) => path === "/api/items";
const INJ = {
  serverExitTimed: { kinds: ["server-exit"], hit: (p, ph, h, s) => { if (ph === "timed") s.syncAlive = false; return h; } },
  serverExitBrowser: { kinds: ["server-exit"], load: (t, k, r, s) => { s.syncAlive = false; return r; } },
  syncDownTimed: { kinds: ["server-down"], hit: (p, ph, h, s) => { if (ph === "timed") s.syncListening = false; return h; } },
  syncDownBrowser: { kinds: ["server-down"], load: (t, k, r, s) => { s.syncListening = false; return r; } },
  webDownTimed: { kinds: ["server-down"], hit: (p, ph, h, s) => { if (ph === "capture") s.webUp = false; return h; } },
  webDownBrowser: { kinds: ["server-down"], load: (t, k, r, s) => { s.webUp = false; return r; } },
  non2xxApi: { kinds: ["status"], hit: (p, ph, h) => (api(p) && ph === "timed" ? { ...h, code: 500 } : h) },
  non2xxBrowser: { kinds: ["status"], load: (t, k, r) => ({ ...r, status: 500, chain: [{ path: t.path, status: 500 }] }) },
  missingSampleRun: { kinds: ["samples", "error"], hit: (p, ph, h) => { if (api(p) && ph === "timed") throw new Error("boom"); return h; } },
  missingSampleVitals: { kinds: ["samples"], load: (t, k, r) => ({ ...r, ttfb: null }) },
  missingPageLoad: { kinds: ["missing"], load: () => undefined },
  captureTruncated: { kinds: ["capture"], hit: (p, ph, h) => (api(p) && ph === "capture" ? { ...h, transfer: false, error: "curl exit 18" } : h) },
  captureNoFile: { kinds: ["capture"], hit: (p, ph, h) => (api(p) && ph === "capture" ? { ...h, noFile: true } : h) },
  truncatedDocument: { kinds: ["navigation"], load: (t) => ({ name: t.name, path: t.path, error: "net::ERR_CONTENT_LENGTH_MISMATCH" }) },
  transferTimed: { kinds: ["transfer"], hit: (p, ph, h) => (api(p) && ph === "timed" ? { ...h, transfer: false, error: "got 3 of 100 bytes" } : h) },
  mixedTimed: { kinds: ["mixed"], hit: (p, ph, h) => (api(p) && ph === "timed" && h.code === 200 && !INJ.mixedTimed.done ? (INJ.mixedTimed.done = true, { ...h, code: 204 }) : h) },
  redirectCurl: { kinds: ["status"], hit: (p, ph, h) => (p === "/" ? { ...h, code: 302 } : h) },
  clientRedirect: { kinds: ["redirect"], load: (t, k, r) => ({ ...r, landed: "/elsewhere" }) },
  redirectBrowser: { kinds: ["redirect"], load: (t, k, r) => ({ ...r, chain: [{ path: t.path, status: 302 }, { path: "/elsewhere", status: 200 }] }) },
  refusedCurl: { kinds: ["transfer", "status"], hit: (p, ph, h) => (api(p) ? { code: 0, ttfb: 0, total: 0, size: 0, transfer: false, error: "curl exit 7" } : h) },
  // The fifth review: Chromium reports the first document's 200 while a script replaces it with a 500 page.
  scriptTo500: { kinds: ["status", "redirect"], load: (t, k, r) => ({ ...r, status: 200, chain: [{ path: t.path, status: 200 }], docs: [{ path: t.path, status: 200 }, { path: "/elsewhere", status: 500 }] }) },
  sameUrlReload500: { kinds: ["status", "redirect"], load: (t, k, r) => ({ ...r, status: 200, chain: [{ path: t.path, status: 200 }], docs: [{ path: t.path, status: 200 }, { path: t.path, status: 500 }] }) },
  replacedSameStatus: { kinds: ["redirect"], load: (t, k, r) => ({ ...r, docs: [{ path: t.path, status: 200 }, { path: `${t.path}?x=1`, status: 200 }] }) },
  measureFails: { kinds: ["navigation"], load: (t, k, r) => ({ ...r, error: "measure failed: Execution context was destroyed" }) },
  navigationThrows: { kinds: ["navigation"], load: () => { throw new Error("page.goto: net::ERR_CONNECTION_REFUSED"); } },
  browserCrash: { kinds: ["navigation"], browser: () => { throw new Error("chromium failed to launch"); } },
};

/**
 * The matrix: kind → mode → injection, or "n/a: reason". Vitals is `run --vitals`: its curl phase is run's,
 * so its cells inject in the browser phase where the vitals code is the one under test.
 */
const MATRIX = {
  "server exit": { run: "serverExitTimed", vitals: "serverExitBrowser", discover: "serverExitBrowser" },
  "sync failure": { run: "syncDownTimed", vitals: "syncDownBrowser", discover: "syncDownBrowser" },
  "web stops answering": { run: "webDownTimed", vitals: "webDownBrowser", discover: "webDownBrowser" },
  "non-2xx": { run: "non2xxApi", vitals: "non2xxBrowser", discover: "non2xxBrowser" },
  "missing sample": { run: "missingSampleRun", vitals: "missingSampleVitals", discover: "missingPageLoad" },
  "failed capture": { run: "captureTruncated", vitals: "truncatedDocument", discover: "truncatedDocument" },
  "capture with no body file": { run: "captureNoFile", vitals: "captureNoFile", discover: "n/a: discover captures no bodies" },
  "failed transfer": { run: "transferTimed", vitals: "transferTimed", discover: "n/a: discover makes no curl requests" },
  "mixed statuses": { run: "mixedTimed", vitals: "mixedTimed", discover: "n/a: one document load per page, so one status" },
  redirect: { run: "redirectCurl", vitals: "redirectBrowser", discover: "redirectBrowser" },
  "page navigates itself away": { run: "n/a: run without --vitals opens no browser", vitals: "clientRedirect", discover: "clientRedirect" },
  "script replaces the page with a 500": { run: "n/a: run without --vitals opens no browser", vitals: "scriptTo500", discover: "scriptTo500" },
  "same-URL reload returns 500": { run: "n/a: run without --vitals opens no browser", vitals: "sameUrlReload500", discover: "sameUrlReload500" },
  "page replaced by another document": { run: "n/a: run without --vitals opens no browser", vitals: "replacedSameStatus", discover: "replacedSameStatus" },
  "measurement fails": { run: "n/a: run without --vitals opens no browser", vitals: "measureFails", discover: "n/a: discover measures nothing" },
  "navigation error": { run: "refusedCurl", vitals: "navigationThrows", discover: "navigationThrows" },
  "browser does not start": { run: "n/a: run without --vitals opens no browser", vitals: "browserCrash", discover: "browserCrash" },
};

async function runMode(mode, inj, label = "x", results) {
  if (inj) INJ.mixedTimed.done = false;
  const f = fakeDeps(inj ?? {}, results);
  const args = mode === "discover" ? ["discover"] : ["run", "--label", label, ...(mode === "vitals" ? ["--vitals"] : [])];
  const before = readFileSync(join(f.results, "first-load-api.json"), "utf8");
  const code = await main(args, f.deps);
  return { ...f, code, errText: f.err.join(""), firstLoadBefore: before };
}

describe("clean controls pass in every mode", () => {
  for (const mode of ["run", "vitals", "discover"]) {
    it(mode, async () => {
      const r = await runMode(mode, null);
      assert.equal(r.code, 0, r.errText);
    });
  }
  it("diff", async () => {
    const results = join(scratch, "clean-diff");
    for (const l of ["a", "b"]) assert.equal((await runMode("vitals", null, l, results)).code, 0);
    const f = fakeDeps({}, results);
    assert.equal(await main(["diff", "a", "b"], f.deps), 0, f.err.join(""));
  });
});

describe("every failure kind fails every mode", () => {
  for (const [kind, cells] of Object.entries(MATRIX)) {
    describe(kind, () => {
      for (const mode of ["run", "vitals", "discover"]) {
        const cell = cells[mode];
        if (cell.startsWith("n/a")) { it(`${mode}: ${cell}`, { skip: cell }, () => {}); continue; }
        it(`${mode} exits nonzero and names ${INJ[cell].kinds.join(" or ")}`, async () => {
          const r = await runMode(mode, INJ[cell]);
          assert.equal(r.code, 1, `${mode}/${cell}: ${r.errText}`);
          assert.ok(INJ[cell].kinds.some((k) => r.errText.includes(`[${k}]`)), `${mode}/${cell} should report ${INJ[cell].kinds}: ${r.errText}`);
          if (mode === "discover") assert.equal(readFileSync(join(r.results, "first-load-api.json"), "utf8"), r.firstLoadBefore, "discovery file unchanged");
          if (mode === "vitals" && ["non2xxBrowser", "redirectBrowser", "scriptTo500", "sameUrlReload500", "replacedSameStatus", "measureFails"].includes(cell)) {
            const rep = JSON.parse(readFileSync(join(r.results, "x", "results.json"), "utf8"));
            assert.equal(rep.vitals[0].fcp, undefined, "no timings kept from an error page or redirect");
          }
        });
      }
      // diff: every failing report a run saved must be rejected against a good report, both ways, and against itself.
      const sources = ["run", "vitals"].filter((m) => !cells[m].startsWith("n/a"));
      if (!sources.length) { it("diff: n/a, discover saves no report to compare", { skip: true }, () => {}); return; }
      for (const src of sources) {
        it(`diff rejects the saved ${src} report (good→bad, bad→good, bad→bad)`, async () => {
          const results = join(scratch, `diff-${n++}`);
          assert.equal((await runMode(src, null, "good", results)).code, 0);
          assert.equal((await runMode(src, INJ[cells[src]], "bad", results)).code, 1);
          for (const pair of [["good", "bad"], ["bad", "good"], ["bad", "bad"]]) {
            const f = fakeDeps({}, results);
            const code = await main(["diff", ...pair], f.deps);
            assert.equal(code, 1, `diff ${pair.join(" ")}: ${f.err.join("")}`);
            assert.ok(INJ[cells[src]].kinds.some((k) => f.err.join("").includes(`[${k}]`)), `diff ${pair.join(" ")} names the kind: ${f.err.join("")}`);
          }
        });
      }
    });
  }
});

describe("diff rejects failures recorded in older reports", () => {
  const row = (extra = {}) => ({ kind: "api", name: "/api/x", path: "/api/x", code: 200, p50: 1, p95: 1, bodyHash: "h", ...extra });
  const save = (results, label, report) => { mkdirSync(join(results, label), { recursive: true }); writeFileSync(join(results, label, "results.json"), JSON.stringify({ label, ...report })); };
  const cases = {
    // The reviewer's case: written before mixed statuses counted as failures, so it says ok and failed 0.
    "mixed histogram marked ok": [{ results: [row({ codes: { 200: 3, 204: 1 }, failed: 0, ok: "yes" })] }, "mixed"],
    "recorded server problem": [{ results: [row()], serverProblems: ["sync exited early (9)"] }, "server-exit"],
    "no timed samples": [{ results: [row({ p50: null })] }, "samples"],
    "row marked failed": [{ results: [row({ failed: 2, errors: ["curl exit 18"] })] }, "error"],
    "route recorded twice": [{ results: [row(), row({ codes: { 500: 1 }, code: 500 })] }, "duplicate"],
    "vitals error": [{ results: [row()], vitals: [{ name: "error", error: "browser crashed" }] }, "error"],
    "legacy 500": [{ results: [row({ code: 500 })] }, "status"],
  };
  for (const [name, [report, kind]] of Object.entries(cases)) {
    it(name, async () => {
      const f = fakeDeps();
      save(f.results, "old", report);
      save(f.results, "good", { results: [row()] });
      for (const pair of [["old", "good"], ["good", "old"], ["old", "old"]]) {
        f.err.length = 0;
        assert.equal(await main(["diff", ...pair], f.deps), 1, pair.join(" "));
        assert.match(f.err.join(""), new RegExp(`\\[${kind}\\]`));
      }
    });
  }
  it("still accepts an older passing report", async () => {
    const f = fakeDeps();
    save(f.results, "old", { results: [row()] });
    assert.equal(await main(["diff", "old", "old"], f.deps), 0, f.err.join(""));
  });
});

describe("vitals with nothing to measure", () => {
  it("fails when the selection holds no page for vitals", async () => {
    const f = fakeDeps();
    f.deps.routes = () => ({ pages: [], gets: ["/api/boards"] });
    assert.equal(await main(["run", "--label", "x", "--vitals"], f.deps), 1);
    assert.match(f.err.join(""), /\[missing\] vitals: no page to measure/);
  });
});

describe("setup errors are exit 2", () => {
  for (const [name, args, env] of [
    ["no label", ["run"], {}],
    ["selection matches nothing", ["run", "--label", "x", "--only", "nomatch"], {}],
    ["zero timed hits", ["run", "--label", "x"], { STASH_BENCH_HITS: "0" }],
    ["build folder override", ["run", "--label", "x"], { STASH_NEXT_DIST: ".next" }],
    ["diff with one label", ["diff", "a"], {}],
  ]) {
    it(name, async () => {
      const f = fakeDeps();
      f.deps.env = { ...f.deps.env, ...env };
      assert.equal(await main(args, f.deps), 2, f.err.join(""));
    });
  }
});
