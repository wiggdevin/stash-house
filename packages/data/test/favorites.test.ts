import { fixtureStore } from "./fixture-store";
import { describe, expect, it } from "vitest";
import { fixtureMember } from "./fixture-store";
import { Store, isFavorite, listFavoriteIds, setFavorite } from "../src/index";

describe("favorites repository", () => {
  it("sets, reads and clears a flag idempotently", () => {
    const store = fixtureStore(":memory:");
    expect(isFavorite(store, "a")).toBe(false);
    expect(setFavorite(store, "a", true)).toBe(true);
    expect(setFavorite(store, "a", true)).toBe(true);
    expect(isFavorite(store, "a")).toBe(true);
    expect(listFavoriteIds(store)).toEqual(["a"]);
    expect(setFavorite(store, "a", false)).toBe(false);
    expect(setFavorite(store, "a", false)).toBe(false);
    expect(isFavorite(store, "a")).toBe(false);
    expect(listFavoriteIds(store)).toEqual([]);
    store.close();
  });

  it("lists newest first, and a repeated set keeps the original time", () => {
    const store = fixtureStore(":memory:");
    for (const id of ["a", "b", "c"]) setFavorite(store, id, true);
    expect(listFavoriteIds(store)).toEqual(["c", "b", "a"]);
    setFavorite(store, "a", true);
    expect(listFavoriteIds(store)).toEqual(["c", "b", "a"]);
    setFavorite(store, "b", false);
    setFavorite(store, "b", true);
    expect(listFavoriteIds(store)).toEqual(["b", "c", "a"]);
    store.close();
  });

  it("keeps explicit users apart", () => {
    const store = fixtureStore(":memory:");
    setFavorite(store, "a", true);
    const other=fixtureMember(store,"other");
    setFavorite(other, "b", true);
    expect(listFavoriteIds(store)).toEqual(["a"]);
    expect(listFavoriteIds(other)).toEqual(["b"]);
    expect(isFavorite(store, "b")).toBe(false);
    const row = store.db.prepare("SELECT user_id FROM favorites WHERE item_id = 'a'").get() as { user_id: string };
    expect(row.user_id).toBe(store.scope.userId);
    store.close();
  });
});
