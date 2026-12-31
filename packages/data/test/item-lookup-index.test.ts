import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureStore, tempDirs } from "./fixture-store";

const temps = tempDirs();
afterEach(() => temps.clean());

describe("item lookup indexes", () => {
  it("adds them to a database made without them, and the inbox lookup uses them", () => {
    const path = join(temps.make("item-idx-"), "stash.db");
    const old = fixtureStore(path);
    old.db.exec("DROP INDEX saves_item; DROP INDEX makes_item;");
    old.close();
    const store = fixtureStore(path);
    const plan = (sql: string) => store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => String(r.detail)).join("\n");
    expect(plan("SELECT 1 FROM saves WHERE workspace_id='w' AND item_id='i'")).toContain("saves_item (workspace_id=? AND item_id=?)");
    expect(plan("SELECT 1 FROM makes WHERE workspace_id='w' AND item_id='i' AND status='saved'")).toContain("makes_item (workspace_id=? AND item_id=?)");
    store.close();
  });
});
