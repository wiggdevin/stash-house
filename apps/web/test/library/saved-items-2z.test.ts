// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * GET /api/saves?itemIds= (review 2z extra): which user boards hold each item as a whole-item save, so result cards
 * show Saved after a reload. Temp store; no library data needed (the query reads saves only).
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { SavedItemsResponseSchema, SAVED_ITEMS_MAX } from "@stash/schema";
import { BASE, tempStore } from "../agent/server/helpers";

const dir = tempStore("saved-items-2z");
const { getStore } = await import("@stash/data");
const saves = await import("@/app/api/saves/route");
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

const ask = (ids: string[], headers: Record<string, string> = {}) =>
  saves.GET(new Request(`${BASE}/api/saves?${ids.map((id) => `itemIds=${encodeURIComponent(id)}`).join("&")}`, { headers }));

describe("GET /api/saves?itemIds=", () => {
  it("answers the boards of each saved item and leaves out unsaved items and part saves", async () => {
    const store = getStore(fixtureScope());
    const moods = store.createBoard({ title: "Moods" });
    const type = store.createBoard({ title: "Type" });
    store.addSaves(moods.id, ["i1", "i,2"]);
    store.addSaves(type.id, ["i1"]);
    store.addSaves(type.id, ["i3"], "cover");
    const res = await ask(["i1", "i,2", "i3", "i4"]);
    expect(res.status).toBe(200);
    const { saved } = SavedItemsResponseSchema.parse(await res.json());
    expect(saved).toEqual([
      { itemId: "i,2", boardIds: [moods.id] },
      { itemId: "i1", boardIds: [moods.id, type.id].sort() },
    ]);
  });

  it("refuses an empty id, too many ids, and a cross-site caller", async () => {
    expect((await ask([""])).status).toBe(400);
    expect((await ask(Array.from({ length: SAVED_ITEMS_MAX + 1 }, (_, i) => `i${i}`))).status).toBe(400);
    expect((await ask(["i1"], { "sec-fetch-site": "cross-site" })).status).toBe(403);
  });
});
