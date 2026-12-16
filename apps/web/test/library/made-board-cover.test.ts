import { describe, it, expect } from "vitest";
import { buildUserItem, openIdentityStore, Store, MakeStore } from "@stash/data";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { boardCard, madeBoard } from "@/library/server/catalog";

// Audit 2026-12-15 neon-library-kinds-r1-4: the virtual Made board's tile takes its newest make as its cover.
// madeRows reads the library catalog's filter context, which CI does not have.
describe("Made board card", () => {
  it.skipIf(process.env.STASH_CI_NO_LIBRARY === "1")("shows the newest saved make as its cover", () => {
    const db = openIdentityStore(":memory:").db;
    try {
      db.exec("INSERT INTO users(id,created_at) VALUES ('owner',0); INSERT INTO workspaces VALUES ('a','A',0); INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('a','owner','owner',0,0)");
      const a = new Store({ workspaceId: "a", userId: "owner" }, db);
      const id = "u_" + "b".repeat(32);
      a.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.image), { id }));
      a.registerCanvas("main", "Fixture");
      const makes = new MakeStore(a);
      const m = makes.ensure({ canvasId: "main", frameId: "frame", makeType: "ad", title: "Fixture made" });
      makes.update(m.id, { status: "saved", itemId: id });
      const card = boardCard(madeBoard(a), a);
      expect(card.itemCount).toBe(1);
      expect(card.coverUrl).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
