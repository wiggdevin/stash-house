// @vitest-environment node
// Review of feat/vu-insights at 949c02d, item 11: discovery over 4,000 own items and a 4,000-row shared library never
// holds the event loop for long. A setImmediate spinner records the longest gap between turns while it runs.
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { syntheticImage } from "./fake-ollama";
import { saver } from "./flow-kit";

const N = 4000;
const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "discover-timing-"));
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [{ id: "lib", title: "Library board" }],
  items: Array.from({ length: N }, (_, i) => ({
    id: `lib-${i}`, source: "fixture", boards: ["lib"], title: `Plate ${i}`, tags: ["poster"], kind: "image", file: null,
    remote: `https://example.test/${i}.jpg`, poster: null, width: 10, height: 10, sourceUrl: `https://example.test/${i}`,
  })),
}));
vi.stubEnv("STASH_DATA_HOME", home);
const data = await import("@stash/data");
const worker = await import("@/insights-server/worker");
const db = () => data.getIdentityStore().db;
const scope = fixtureScope();

/** Runs `fn` while a setImmediate spinner measures the longest stretch the loop was held. */
async function longestBlock(fn: () => Promise<unknown>): Promise<{ maxMs: number; totalMs: number; turns: number }> {
  let last = performance.now(), maxMs = 0, on = true, turns = 0;
  const spin = () => { const now = performance.now(); maxMs = Math.max(maxMs, now - last); last = now; turns++; if (on) setImmediate(spin); };
  setImmediate(spin);
  const t0 = performance.now();
  await fn();
  const totalMs = performance.now() - t0;
  await new Promise<void>((r) => setImmediate(r)); // the spinner's next turn closes the last gap (all of it, if fn never yielded)
  on = false;
  return { maxMs, totalMs, turns };
}

beforeAll(async () => {
  const save = await saver(scope);
  const first = save("(timing) Pinterest", syntheticImage("E8552A", "F2A03C"));
  // Copies of one saved item (same picture file) with fresh ids, written directly: the fixture is about size, not content.
  const ins = db().prepare(`INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at)
    SELECT workspace_id, created_by, ?, kind, json_set(json, '$.id', ?), created_at, updated_at FROM items WHERE workspace_id=? AND id=?`);
  db().exec("BEGIN");
  for (let i = 1; i < N; i++) { const id = randomUUID(); ins.run(id, id, scope.workspaceId, first.id); }
  db().exec("COMMIT");
}, 120_000);
afterAll(() => { vi.unstubAllEnvs(); });

describe("11: discovery yields to requests at 4,000 own items and 4,000 library items", () => {
  // The gate runs this beside 250 other files, where wall-clock gaps measure the machine as much as the worker (76 ms in a
  // full run against 11-16 ms alone). So the gate asserts what load cannot fake: the loop gets many turns during every pass
  // (the old synchronous worker gave it one) and no gap approaches the old 775-1,277 ms block. STASH_TIMING_STRICT=1 adds
  // the solo bound; the target is 15 ms and every run logs the measured numbers.
  const TARGET_MS = 15, SOLO_BOUND_MS = 60, GATE_BOUND_MS = 300, MIN_TURNS = 20;
  const strict = process.env.STASH_TIMING_STRICT === "1";
  it("queues everything on the first pass and keeps yielding to the loop on every pass", async () => {
    const first = await longestBlock(() => worker.discoverInsights(db(), { catchUp: true }));
    const queued = Number(db().prepare("SELECT count(*) n FROM item_insights").get()!.n);
    const steady = await longestBlock(() => worker.discoverInsights(db(), { catchUp: true }));
    const ownOnly = await longestBlock(() => worker.discoverInsights(db(), { catchUp: true, library: false }));
    console.log(`[discover-timing] N=${N}+${N} first ${first.maxMs.toFixed(1)}ms max / ${first.totalMs.toFixed(0)}ms total; `
      + `steady ${steady.maxMs.toFixed(1)}ms / ${steady.totalMs.toFixed(0)}ms; own only ${ownOnly.maxMs.toFixed(1)}ms / ${ownOnly.totalMs.toFixed(0)}ms; `
      + `turns ${first.turns}/${steady.turns}/${ownOnly.turns} (target ${TARGET_MS}ms${strict ? `, strict bound ${SOLO_BOUND_MS}ms` : ""})`);
    expect(queued).toBe(2 * N);
    for (const r of [first, steady, ownOnly]) {
      expect(r.turns).toBeGreaterThanOrEqual(MIN_TURNS);
      expect(r.maxMs).toBeLessThan(strict ? SOLO_BOUND_MS : GATE_BOUND_MS);
    }
  }, 120_000);
});
