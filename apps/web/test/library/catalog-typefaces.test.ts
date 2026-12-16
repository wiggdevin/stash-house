import { describe, it, expect } from "vitest";
import { openIdentityStore, Store } from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import { listItems, summaryFromItem } from "@/library/server/catalog";

describe("catalog: typefaces of user-store items (audit astra-library-kinds-r1-0)", () => {
  it("keeps typeface names in a user item's summary, so library search finds a saved kit by typeface", () => {
    const db = openIdentityStore(":memory:").db;
    try {
      db.exec("INSERT INTO users(id,created_at) VALUES ('owner',0); INSERT INTO workspaces VALUES ('a','A',0); INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('a','owner','owner',0,0)");
      const store = new Store({ workspaceId: "a", userId: "owner" }, db);
      const kit = FIXTURES["design-kit"];
      const item = {
        ...kit,
        id: "u_" + "b".repeat(32),
        title: "Saved brand kit",
        summary: null,
        tags: [],
        payload: {
          ...kit.payload,
          members: [],
          typefaces: [{ name: "Söhne", role: "body", foundry: null, licence: null, url: null, classification: null, substitute: null }],
        },
      };
      store.putItem(item);
      expect(summaryFromItem(item).typefaces).toEqual(["Söhne"]);
      expect(listItems({ q: "söhne" }, store).items.map((s) => s.id)).toContain(item.id);
    } finally {
      db.close();
    }
  });
});
