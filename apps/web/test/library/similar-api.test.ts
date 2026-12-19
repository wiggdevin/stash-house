// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ItemsPageSchema, type ItemSummary } from "@stash/schema";
import { CREATE_INPUTS, FIXTURES } from "@stash/schema/fixtures";
import { fixtureScope } from "../fixture-store";
import { assertLibraryHome, BASE, initTempEnv, send } from "./_helpers";

const env = initTempEnv("stash-similar-");
const { dataHome, getIdentityStore, getLibrary, getStore, Store } = await import("@stash/data");
const { similarItems } = await import("@/library/server/catalog");
const items = await import("@/app/api/items/route");

type SimilarBody = { items: ItemSummary[]; pageInfo: { nextCursor: string | null; total: number }; reasons: Record<string, string[]> };
async function similar(query: string): Promise<SimilarBody> {
  const res = await items.GET(new Request(`${BASE}/api/items?${query}`));
  expect(res.status).toBe(200);
  const body = (await res.json()) as SimilarBody;
  ItemsPageSchema.parse(body);
  return body;
}
function rareSeed() {
  const rows = getLibrary().list({ cursor: "0", limit: Number.MAX_SAFE_INTEGER }).items, df = new Map<string, number>();
  for (const s of rows) for (const t of new Set(s.tags.map((x) => x.toLowerCase()))) df.set(t, (df.get(t) ?? 0) + 1);
  for (const seed of rows) { const tag = seed.tags.find((t) => (df.get(t.toLowerCase()) ?? 0) >= 2 && (df.get(t.toLowerCase()) ?? 0) <= 5); if (tag) return { seed, tag }; }
  throw new Error("no library item with a rare tag");
}

beforeAll(() => assertLibraryHome(dataHome));
afterAll(() => env.cleanup(getStore));

describe("GET /api/items?similarTo=", () => {
  it("returns deterministic ranked results with reasons, enforces query exclusivity, 404s unknown, isolates scopes, and reflects new items", async () => {
    const { seed, tag } = rareSeed();
    const body = await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=10`);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.length).toBeLessThanOrEqual(10);
    expect(body.items.map((s) => s.id)).not.toContain(seed.id);
    expect(Object.keys(body.reasons).sort()).toEqual(body.items.map((s) => s.id).sort());
    expect(body.items[0]).toEqual(getLibrary().summary(body.items[0]!.id));
    expect((await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=10`)).items.map((s) => s.id)).toEqual(body.items.map((s) => s.id));

    const others: Record<string, string> = { q: "glass", board: "motion", kind: "image", kinds: "image", type: "layout", sort: "newest", favorite: "1", tab: "all", sources: "savee", colors: "ff0000", cursor: "0", agent: "1", match: "any", colour: "red" };
    for (const [k, v] of Object.entries(others)) {
      const r = await items.GET(new Request(`${BASE}/api/items?similarTo=${encodeURIComponent(seed.id)}&${k}=${v}`));
      expect(r.status, k).toBe(400);
      expect(JSON.stringify(await r.json()), k).toContain(`remove ${k}`);
    }
    expect((await items.GET(new Request(`${BASE}/api/items?similarTo=`))).status).toBe(400);
    expect((await items.GET(new Request(`${BASE}/api/items?limit=1&colour=red`))).status).toBe(200);
    expect((await items.GET(new Request(`${BASE}/api/items?similarTo=no-such-item-id`))).status).toBe(404);

    const db = getIdentityStore().db, uid = fixtureScope().userId!;
    db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('other-scope','Other',0)").run();
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other-scope',?,'owner',0,0)").run(uid);
    const other = new Store({ workspaceId: "other-scope", userId: uid }, db), otherId = "u_" + "b".repeat(32);
    other.putItem({ ...FIXTURES.recipe, id: otherId, title: "other scope twin", tags: [tag], boards: [] });
    expect(similarItems(seed.id, 200, other)!.items.map((s) => s.id)).toContain(otherId);
    expect((await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=200`)).items.map((s) => s.id)).not.toContain(otherId);
    expect((await items.GET(new Request(`${BASE}/api/items?similarTo=${otherId}`))).status).toBe(404);

    const created = ((await (await items.POST(send("/api/items", "POST", { ...CREATE_INPUTS.link, title: "new rare twin", tags: [tag] }))).json()) as { item: { id: string } }).item;
    const after = await similar(`similarTo=${encodeURIComponent(seed.id)}&limit=200`);
    expect(after.items.map((s) => s.id)).toContain(created.id);
    expect(after.reasons[created.id]![0]).toMatch(/^tags: /);
    expect((await similar(`similarTo=${created.id}&limit=200`)).items.map((s) => s.id)).toContain(seed.id);

    const ids: string[] = [];
    for (let i = 0; i < 35; i++) ids.push(((await (await items.POST(send("/api/items", "POST", { ...CREATE_INPUTS.link, title: `limit twin ${i}`, tags: ["similar-limit-fixture"] }))).json()) as { item: { id: string } }).item.id);
    const all = await similar(`similarTo=${ids[0]}&limit=200`), def = await similar(`similarTo=${ids[0]}`);
    expect([all.items.filter((s) => ids.includes(s.id)).length, def.items.length]).toEqual([34, 30]);
    expect(def.items.map((s) => s.id)).toEqual(all.items.slice(0, 30).map((s) => s.id));
  });
});
