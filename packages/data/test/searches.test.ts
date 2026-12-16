import { fixtureStore } from "./fixture-store";
import { describe, expect, it } from "vitest";
import { RECENT_SEARCHES_MAX } from "@stash/schema";
import { Store, addRecentSearch, clearRecentSearches, listRecentSearches } from "../src/index";

describe("recent searches", () => {
  it("keeps newest first, dedupes any case, caps at the max", () => {
    const store = fixtureStore(":memory:");
    const t0 = Date.UTC(2026, 11, 1);
    for (let i = 0; i < 14; i++) addRecentSearch(store, `q${i}`, new Date(t0 + i * 1000));
    const list = listRecentSearches(store);
    expect(list).toHaveLength(RECENT_SEARCHES_MAX);
    expect(list[0]!.q).toBe("q13");
    addRecentSearch(store, "  Q5  ", new Date(t0 + 99_000));
    const after = listRecentSearches(store);
    expect(after[0]).toEqual({ q: "Q5", at: new Date(t0 + 99_000).toISOString() });
    expect(after.filter((s) => s.q.toLowerCase() === "q5")).toHaveLength(1);
    expect(addRecentSearch(store, "   ")).toEqual(after);
    clearRecentSearches(store, "q5");
    expect(listRecentSearches(store).some((s) => s.q === "Q5")).toBe(false);
    clearRecentSearches(store);
    expect(listRecentSearches(store)).toEqual([]);
    store.close();
  });
});

describe("recent searches: audit wave 3", () => {
  it("dedupes non-ASCII letter-case variants (opus-pkg-data-r3-0)", () => {
    const store = fixtureStore(":memory:");
    const t0 = Date.UTC(2026, 11, 1);
    addRecentSearch(store, "Café", new Date(t0));
    addRecentSearch(store, "CAFÉ", new Date(t0 + 1000));
    addRecentSearch(store, "Ölfarbe", new Date(t0 + 2000));
    addRecentSearch(store, "ölfarbe", new Date(t0 + 3000));
    expect(listRecentSearches(store).map((s) => s.q)).toEqual(["ölfarbe", "CAFÉ"]);
    clearRecentSearches(store, "café");
    expect(listRecentSearches(store).map((s) => s.q)).toEqual(["ölfarbe"]);
    store.close();
  });

  it("deletes a search sent with its original internal whitespace (astra-pkg-data-r1-3)", () => {
    const store = fixtureStore(":memory:");
    addRecentSearch(store, "brand  identity");
    expect(listRecentSearches(store).map((s) => s.q)).toEqual(["brand identity"]);
    clearRecentSearches(store, "brand  identity");
    expect(listRecentSearches(store)).toEqual([]);
    store.close();
  });
});
