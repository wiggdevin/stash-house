// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Spec 3B1: GET /api/items?similarTo= against the REAL data home (read-only) and a temp user store. Fails loudly when
 * the data home is missing (PRIOR-SAVEE rule 21).
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CREATE_INPUTS, FIXTURES } from "@stash/schema/fixtures";
import { ItemsPageSchema, type ItemSummary } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-similar-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getIdentityStore, getLibrary, getStore, Store } = await import("@stash/data");
const { similarItems } = await import("@/library/server/catalog");
const items = await import("@/app/api/items/route");

const base = "http://stash.test";
type SimilarBody = { items: ItemSummary[]; pageInfo: { nextCursor: string | null; total: number }; reasons: Record<string, string[]> };

async function similar(query: string): Promise<SimilarBody> {
  const res = await items.GET(new Request(`${base}/api/items?${query}`));
  expect(res.status).toBe(200);
  const body = (await res.json()) as SimilarBody;
  ItemsPageSchema.parse(body);
  return body;
}

/** A library item with a tag that only two to five library items carry: the seed for the rare-tag cases. */
function rareSeed(): { seed: ItemSummary; tag: string } {
  const rows = getLibrary().list({ cursor: "0", limit: Number.MAX_SAFE_INTEGER }).items;
  const df = new Map<string, number>();
  for (const s of rows) for (const t of new Set(s.tags.map((x) => x.toLowerCase()))) df.set(t, (df.get(t) ?? 0) + 1);
  for (const seed of rows) {
    const tag = seed.tags.find((t) => (df.get(t.toLowerCase()) ?? 0) >= 2 && (df.get(t.toLowerCase()) ?? 0) <= 5);
    if (tag) return { seed, tag };
  }
  throw new Error("no library item with a rare tag");
}

beforeAll(() => {
  if (!existsSync(join(dataHome(), "library.json"))) {
    throw new Error(`STASH data home missing at ${dataHome()}; these tests need stash-library-data (set STASH_DATA_HOME).`);
  }
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/items?similarTo=", () => {
  it("answers the page shape with reasons, without the seed, best first and the same each time", async () => {
    const { seed } = rareSeed();
    const body = await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=10`);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.length).toBeLessThanOrEqual(10);
    expect(body.pageInfo).toEqual({ nextCursor: null, total: body.items.length });
    expect(body.items.map((s) => s.id)).not.toContain(seed.id);
    expect(Object.keys(body.reasons).sort()).toEqual(body.items.map((s) => s.id).sort());
    for (const id of Object.keys(body.reasons)) {
      expect(body.reasons[id]!.length).toBeGreaterThan(0);
      expect(body.reasons[id]!.some((r) => r.startsWith("tags: ") || r === "colours close")).toBe(true);
    }
    // Rows are the library's own summaries, rights flag included.
    expect(body.items[0]).toEqual(getLibrary().summary(body.items[0]!.id));
    expect((await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=10`)).items.map((s) => s.id)).toEqual(body.items.map((s) => s.id));
    const all = await similar(`similarTo=${encodeURIComponent(seed.id)}`);
    expect(all.items.length).toBeLessThanOrEqual(30);
    expect(all.items.slice(0, body.items.length).map((s) => s.id)).toEqual(body.items.map((s) => s.id));
  });

  it("rejects every other list key with 400 naming the field", async () => {
    const { seed } = rareSeed();
    const others: Record<string, string> = {
      q: "glass", board: "motion", kind: "image", kinds: "image", type: "layout", sort: "newest", favorite: "1",
      tab: "all", sources: "savee", colors: "ff0000", cursor: "0", agent: "1", match: "any",
      colour: "red", // not a list key at all: still refused, by name
    };
    for (const [key, value] of Object.entries(others)) {
      const res = await items.GET(new Request(`${base}/api/items?similarTo=${encodeURIComponent(seed.id)}&${key}=${value}`));
      expect(res.status, key).toBe(400);
      expect(JSON.stringify(await res.json()), key).toContain(`remove ${key}`);
    }
    expect((await items.GET(new Request(`${base}/api/items?similarTo=`))).status).toBe(400);
    // The plain list keeps ignoring a key it does not know.
    expect((await items.GET(new Request(`${base}/api/items?limit=1&colour=red`))).status).toBe(200);
  });

  it("answers 404 for an unknown item", async () => {
    const res = await items.GET(new Request(`${base}/api/items?similarTo=no-such-item-id`));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown item" });
  });

  it("never returns a user item of another store scope", async () => {
    const { seed, tag } = rareSeed();
    const own = fixtureScope();
    const db = getIdentityStore().db;
    db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('other-scope','Other',0)").run();
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other-scope',?,'owner',0,0)").run(own.userId);
    const other = new Store({ workspaceId: "other-scope", userId: own.userId }, db);
    const id = "u_" + "b".repeat(32);
    other.putItem({ ...FIXTURES.recipe, id, title: "other scope twin", tags: [tag], boards: [] });
    // The item does match the seed in its own scope…
    expect(similarItems(seed.id, 200, other)!.items.map((s) => s.id)).toContain(id);
    // …and never in this one.
    const body = await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=200`);
    expect(body.items.map((s) => s.id)).not.toContain(id);
    // As a seed, it is unknown here.
    const res = await items.GET(new Request(`${base}/api/items?similarTo=${id}`));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown item" });
  });

  it("answers 30 items by default when more than 30 match", async () => {
    const tag = "similar-limit-fixture";
    const ids: string[] = [];
    for (let i = 0; i < 35; i++) {
      const res = await items.POST(
        new Request(`${base}/api/items`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...CREATE_INPUTS.link, title: `limit twin ${i}`, tags: [tag] }),
        }),
      );
      expect(res.status).toBe(201);
      ids.push(((await res.json()) as { item: { id: string } }).item.id);
    }
    const all = await similar(`similarTo=${ids[0]}&limit=200`);
    expect(all.items.filter((s) => ids.includes(s.id))).toHaveLength(34);
    const byDefault = await similar(`similarTo=${ids[0]}`);
    expect(byDefault.items).toHaveLength(30);
    expect(byDefault.items.map((s) => s.id)).toEqual(all.items.slice(0, 30).map((s) => s.id));
  });

  it("a new user item with the seed's rare tag appears on the next request", async () => {
    const { seed, tag } = rareSeed();
    const before = await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=200`);
    const res = await items.POST(
      new Request(`${base}/api/items`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...CREATE_INPUTS.link, title: "new rare twin", tags: [tag] }),
      }),
    );
    expect(res.status).toBe(201);
    const created = ((await res.json()) as { item: { id: string } }).item;
    expect(before.items.map((s) => s.id)).not.toContain(created.id);
    const after = await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=200`);
    expect(after.items.map((s) => s.id)).toContain(created.id);
    expect(after.reasons[created.id]![0]).toMatch(/^tags: /);
    // The user item is a seed too.
    const back = await similar(`similarTo=${created.id}&limit=200`);
    expect(back.items.map((s) => s.id)).toContain(seed.id);
  });
});
