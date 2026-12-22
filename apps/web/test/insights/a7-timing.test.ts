// @vitest-environment node
// A7: on a 3.5k-item library with every row analysed (real-size 768-number embeddings), enriched listings stay
// within 50 ms (p95) of the same listings with no insights, measured in one process. Also times the first similar
// search after a library publish (the library feature pool rebuilds then).
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const N = 3500, DIM = 768, RUNS = 25, BUDGET_MS = 50;
const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "a7-library-"));
const hex = (i: number) => ((i * 2654435761) >>> 8 & 0xffffff).toString(16).padStart(6, "0");
const WORDS = ["poster", "type", "grid", "motion", "brand", "photo", "editorial", "warm", "cold", "minimal"];
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [{ id: "lib", title: "Library board" }],
  items: Array.from({ length: N }, (_, i) => ({
    id: `lib-${i}`, source: "fixture", boards: ["lib"], title: i % 3 === 0 ? `Item ${i}` : `${WORDS[i % 10]} study ${i}`,
    tags: i % 4 === 0 ? [] : [WORDS[(i * 7) % 10]!], kind: "image", file: null, remote: `https://example.test/${i}.jpg`, poster: null,
    width: 10, height: 10, sourceUrl: `https://example.test/${i}`, colors: i % 5 === 0 ? [] : [`#${hex(i).toUpperCase()}`],
  })),
}));
vi.stubEnv("STASH_DATA_HOME", home);

const data = await import("@stash/data");
const { fixtureScope } = await import("../fixture-store");
const { facets, listItems, similarItems, userBoards } = await import("@/library/server/catalog");
const { inboxPage } = await import("@/library/server/inbox");

const store = data.getStore(fixtureScope()), db = data.getIdentityStore().db;
const p95 = (f: () => unknown) => {
  for (let i = 0; i < 3; i++) f();
  const t: number[] = [];
  for (let i = 0; i < RUNS; i++) { const s = performance.now(); f(); t.push(performance.now() - s); }
  return t.sort((a, b) => a - b)[Math.ceil(RUNS * 0.95) - 1]!;
};
const scenarios: Record<string, () => unknown> = {
  "word search": () => listItems({ q: "poster", limit: 60 }, store),
  "colour filter": () => listItems({ colors: "F76B15", limit: 60 }, store),
  "first page": () => listItems({ limit: 60 }, store),
  facets: () => facets({ q: "study" }, store),
  similar: () => similarItems("lib-7", 30, store),
};

function seedInsights() {
  const ins = db.prepare(`INSERT INTO item_insights (workspace_id, item_id, media_key, status, version, pixels_json, caption_json, embedding, embed_key, attempts, next_at, created_at, updated_at)
    VALUES (?,?,?,'ready',1,?,?,?,?,0,0,?,?)`);
  db.exec("BEGIN");
  for (let i = 0; i < N; i++) {
    const v = Float32Array.from({ length: DIM }, (_, k) => Math.sin(i * 0.37 + k * 0.11));
    const pixels = { width: 640, height: 480, palette: [0, 1, 2, 3].map((k) => ({ hex: hex(i + k * 977), weight: 0.25 })), descriptor: Array.from({ length: 56 }, (_, k) => ((i + k) % 17) / 17), dhash: hex(i) + hex(i + 1) + "abcd" };
    ins.run(data.LIBRARY_INSIGHT_SCOPE, `lib-${i}`, `remote:${i}`, JSON.stringify(pixels), JSON.stringify({ title: `Generated ${i}`, caption: `A generated caption ${i}`, tags: ["generated", WORDS[i % 10]] }), data.embeddingToBlob(v), "k", Date.now(), Date.now());
  }
  db.exec("COMMIT");
}

afterAll(() => vi.unstubAllEnvs());

describe("A7: enriched listings cost at most 50 ms p95 more than plain ones", () => {
  it("measures plain, then enriched, in one process", () => {
    const plain = Object.fromEntries(Object.entries(scenarios).map(([k, f]) => [k, p95(f)]));
    seedInsights();
    const cold = performance.now(); scenarios.similar!(); const coldSimilar = performance.now() - cold;
    const enriched = Object.fromEntries(Object.entries(scenarios).map(([k, f]) => [k, p95(f)]));
    enriched["near colour"] = p95(() => listItems({ nearColor: "f76b15", limit: 60 }, store));
    // One publish in the library scope: the next similar search rebuilds the library pool once.
    db.prepare("UPDATE item_insights SET updated_at=updated_at+1, caption_json=? WHERE workspace_id=? AND item_id='lib-1'").run(JSON.stringify({ title: "Republished", caption: "again", tags: [] }), data.LIBRARY_INSIGHT_SCOPE);
    const after = performance.now(); scenarios.similar!(); const afterPublish = performance.now() - after;
    const report = Object.keys(enriched).map((k) => `${k}: plain ${plain[k]?.toFixed(1) ?? "-"} ms, enriched ${enriched[k]!.toFixed(1)} ms`).join("\n");
    console.log(`A7 p95 over ${RUNS} runs, ${N} rows\n${report}\nsimilar, first after seeding: ${coldSimilar.toFixed(1)} ms; first after a library publish: ${afterPublish.toFixed(1)} ms`);
    for (const k of Object.keys(plain)) expect(enriched[k]! - plain[k]!, k).toBeLessThanOrEqual(BUDGET_MS);
    expect(enriched["near colour"]!).toBeLessThanOrEqual(plain["word search"]! + BUDGET_MS * 4);
    expect(listItems({ limit: 1 }, store).items[0]?.insight?.status).toBe("ready");
  });
});

describe("A7: smart boards and the inbox on the same catalogue", () => {
  it("lists boards with five smart boards, pages one, and builds the inbox within budget", () => {
    const rules = [{ q: "poster" }, { q: "study", kinds: ["image"] }, { nearColor: "f76b15" }, { tags: ["warm"] }, { q: "grid", sources: ["fixture"] }];
    const ids = rules.map((r, i) => data.createSmartBoard(store, { title: `Smart ${i}` }, JSON.stringify(r)).id);
    const cold = performance.now(); userBoards(store); const coldMs = performance.now() - cold;
    const warm = p95(() => userBoards(store));
    const page = p95(() => listItems({ board: ids[0], limit: 60 }, store));
    const inbox = p95(() => inboxPage(store, { limit: 60 }));
    console.log(`A7 smart: boards first ${coldMs.toFixed(1)} ms, boards p95 ${warm.toFixed(1)} ms, smart page p95 ${page.toFixed(1)} ms, inbox p95 ${inbox.toFixed(1)} ms`);
    expect(userBoards(store).filter((b) => b.kind === "smart").length).toBe(5);
    expect(listItems({ board: ids[0], limit: 60 }, store).total).toBeGreaterThan(0);
    for (const [k, v] of Object.entries({ warm, page, inbox })) expect(v, k).toBeLessThanOrEqual(BUDGET_MS);
    expect(coldMs).toBeLessThanOrEqual(BUDGET_MS * 40);
  });
});
