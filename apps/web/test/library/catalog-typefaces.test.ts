import { FIXTURES } from "@stash/schema/fixtures";
import { describe, expect, it } from "vitest";
import { listItems, summaryFromItem } from "@/library/server/catalog";
import { memStores } from "./_helpers";

describe("catalog: typefaces of user-store items", () => {
  it("keeps typeface names in summaryFromItem so search finds a saved kit by typeface", () => {
    const { db, stores: [store] } = memStores("a");
    try {
      const kit = FIXTURES["design-kit"];
      const item = { ...kit, id: "u_" + "b".repeat(32), title: "Saved brand kit", summary: null, tags: [], payload: { ...kit.payload, members: [], typefaces: [{ name: "Söhne", role: "body", foundry: null, licence: null, url: null, classification: null, substitute: null }] } };
      store!.putItem(item);
      expect(summaryFromItem(item).typefaces).toEqual(["Söhne"]);
      expect(listItems({ q: "söhne" }, store!).items.map((s) => s.id)).toContain(item.id);
    } finally { db.close(); }
  });
});
