import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { buildUserItem, checkAgentChangeRevert, deleteItemWithChange, getLibrary, revertAgentChange } from "../src/index";
import { fixtureStore } from "./fixture-store";

// A synthetic library with one board (no library data): getLibrary() is per test file, so this file loads it alone.
const home = mkdtempSync(join(tmpdir(), "stash-undo-library-")), dataHome = process.env.STASH_DATA_HOME;
beforeAll(() => {
  writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [{ id: "lib_board_1", title: "Library board" }], items: [] }));
  process.env.STASH_DATA_HOME = home;
});
afterAll(() => {
  if (dataHome === undefined) delete process.env.STASH_DATA_HOME; else process.env.STASH_DATA_HOME = dataHome;
  rmSync(home, { recursive: true, force: true });
});

describe("an item put back that lists a library board", () => {
  it("records no missing board for it and puts the item back listing it", () => {
    expect(getLibrary().board("lib_board_1")).not.toBeNull();
    const s = fixtureStore(), item = s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Lists a library board" })));
    s.putItem({ ...item, boards: ["lib_board_1"] });
    const { change } = deleteItemWithChange(s, item.id)!;
    expect(change.missingBoards).toBeUndefined();
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(s.getItem(item.id)!.boards).toEqual(["lib_board_1"]);
  });
});
