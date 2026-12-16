/**
 * Board actions on many saves (POST /api/saves/batch store half). Synthetic in-memory stores only; ids without a
 * user item row stand for read-only library items.
 */
import { afterEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema, MADE_BOARD_ID } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  BatchSavesError, StoreAccessError, buildUserItem, copyOrMoveSaves, deleteSavedItems, previewDeleteSaves, removeBoardSaves,
} from "../src/index";
import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const mode = process.env.STASH_AUTH_MODE;
afterEach(() => {
  if (mode === undefined) delete process.env.STASH_AUTH_MODE;
  else process.env.STASH_AUTH_MODE = mode;
});

const allSaves = (s: FixtureStore) => s.db.prepare("SELECT id, board_id, item_id, part, ord, note, saved_at FROM saves ORDER BY id").all();
const allItems = (s: FixtureStore) => s.db.prepare("SELECT id FROM items ORDER BY id").all();
const note = (s: FixtureStore, saveId: string, text: string) => s.db.prepare("UPDATE saves SET note=? WHERE id=?").run(text, saveId);
const userItem = (s: FixtureStore, title: string) =>
  s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `lib_${String(i).padStart(2, "0")}`);

function expectError(fn: () => unknown, status: number) {
  try { fn(); } catch (e) {
    expect(e instanceof BatchSavesError || e instanceof StoreAccessError, String(e)).toBe(true);
    expect((e as { status: number }).status).toBe(status);
    return;
  }
  throw new Error("expected a refusal");
}

/** 32 saves on the source board, 31 already on the destination. */
function overlappingBoards() {
  const s = fixtureStore();
  const source = s.createBoard({ title: "Source" });
  const destination = s.createBoard({ title: "Destination" });
  const saves = s.addSaves(source.id, ids(32));
  const held = s.addSaves(destination.id, ids(31));
  note(s, saves[0]!.id, "source note");
  note(s, saves[31]!.id, "only on source");
  note(s, held[0]!.id, "destination note");
  return { s, source, destination, saveIds: saves.map((x) => x.id) };
}

describe("copy and move", () => {
  it("copy adds only the missing save and keeps both boards' notes", () => {
    const { s, source, destination, saveIds } = overlappingBoards();
    const before = s.listSaves(source.id);
    expect(copyOrMoveSaves(s, { boardId: source.id, saveIds, destinationId: destination.id, move: false })).toEqual({ changed: 1, existing: 31 });
    const dest = s.listSaves(destination.id);
    expect(dest).toHaveLength(32);
    expect(new Set(dest.map((x) => x.itemId)).size).toBe(32);
    expect(dest.find((x) => x.itemId === "lib_00")!.note).toBe("destination note");
    expect(dest.at(-1)).toMatchObject({ itemId: "lib_31", note: "only on source", part: null });
    expect(s.listSaves(source.id)).toEqual(before);
  });

  it("move ensures the destination, then empties the source, with no duplicate", () => {
    const { s, source, destination, saveIds } = overlappingBoards();
    const moved = s.getSave(saveIds[31]!)!;
    expect(copyOrMoveSaves(s, { boardId: source.id, saveIds, destinationId: destination.id, move: true })).toEqual({ changed: 32, existing: 31 });
    expect(s.listSaves(source.id)).toEqual([]);
    const dest = s.listSaves(destination.id);
    expect(dest).toHaveLength(32);
    expect(dest.at(-1)).toMatchObject({ itemId: "lib_31", note: "only on source", savedAt: moved.savedAt });
    expect(s.getBoard(source.id)).not.toBeNull();
  });

  it("keeps parts and notes and matches the destination by item and part", () => {
    const s = fixtureStore();
    const a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" });
    const [whole] = s.addSaves(a.id, ["kit"]);
    const [part] = s.addSaves(a.id, ["kit"], "palette");
    note(s, part!.id, "palette note");
    s.addSaves(b.id, ["kit"]);
    expect(copyOrMoveSaves(s, { boardId: a.id, saveIds: [whole!.id, part!.id], destinationId: b.id, move: false })).toEqual({ changed: 1, existing: 1 });
    expect(s.listSaves(b.id).map((x) => [x.itemId, x.part, x.note])).toEqual([["kit", null, null], ["kit", "palette", "palette note"]]);
  });

  it("refuses the source, Made, an unknown or library board, and stale or mixed saves, changing nothing", () => {
    const { s, source, destination, saveIds } = overlappingBoards();
    const other = s.createBoard({ title: "Other" });
    const [foreign] = s.addSaves(other.id, ["x"]);
    const snapshot = allSaves(s);
    const run = (patch: Partial<{ boardId: string; saveIds: string[]; destinationId: string }>, move: boolean) =>
      copyOrMoveSaves(s, { boardId: source.id, saveIds, destinationId: destination.id, move, ...patch });
    for (const move of [true, false]) {
      expectError(() => run({ destinationId: source.id }, move), 400);
      expectError(() => run({ destinationId: MADE_BOARD_ID }, move), 409);
      expectError(() => run({ destinationId: "fixture-board" }, move), 404);
      expectError(() => run({ boardId: MADE_BOARD_ID }, move), 409);
      expectError(() => run({ boardId: "nope" }, move), 404);
      expectError(() => run({ saveIds: [...saveIds, "s_missing"] }, move), 409);
      expectError(() => run({ saveIds: [...saveIds, foreign!.id] }, move), 409);
    }
    expect(allSaves(s)).toEqual(snapshot);
  });

  it("rolls the whole move back when a write fails after the destination was filled", () => {
    const { s, source, destination, saveIds } = overlappingBoards();
    const snapshot = allSaves(s);
    s.db.exec(`CREATE TRIGGER fail_one BEFORE DELETE ON saves WHEN old.id='${saveIds[20]}' BEGIN SELECT RAISE(ABORT,'injected'); END`);
    expect(() => copyOrMoveSaves(s, { boardId: source.id, saveIds, destinationId: destination.id, move: true })).toThrow(/injected/);
    expect(allSaves(s)).toEqual(snapshot);
  });
});

describe("remove", () => {
  it("removes the selected saves from this board only; items and other boards stay", () => {
    const { s, source, destination, saveIds } = overlappingBoards();
    const item = userItem(s, "kept");
    const [mine] = s.addSaves(source.id, [item]);
    s.addSaves(destination.id, [item]);
    const destinationBefore = s.listSaves(destination.id);
    expect(removeBoardSaves(s, { boardId: source.id, saveIds: [...saveIds.slice(0, 5), mine!.id] })).toEqual({ changed: 6, existing: 0 });
    expect(s.listSaves(source.id)).toHaveLength(27);
    expect(s.listSaves(destination.id)).toEqual(destinationBefore);
    expect(s.getItem(item)).not.toBeNull();
    expectError(() => removeBoardSaves(s, { boardId: destination.id, saveIds: [saveIds[6]!] }), 409);
    expectError(() => removeBoardSaves(s, { boardId: MADE_BOARD_ID, saveIds: [saveIds[6]!] }), 409);
  });
});

describe("delete", () => {
  function scene() {
    const s = fixtureStore();
    const a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" }), c = s.createBoard({ title: "C" });
    const whole = userItem(s, "whole"), partOnly = userItem(s, "part only");
    const [w, lib] = s.addSaves(a.id, [whole, "lib_original"]);
    const [p] = s.addSaves(a.id, [partOnly], "assets[0]");
    s.addSaves(b.id, [whole, "lib_original"]);
    s.addSaves(b.id, [whole], "palette");
    s.addSaves(c.id, [partOnly]);
    return { s, a, b, c, whole, partOnly, saveIds: [w!.id, lib!.id, p!.id] };
  }

  it("previews the impact with no writes: eligible whole user items, skipped library and part-only items", () => {
    const { s, a, b, saveIds } = scene();
    const snapshot = [allSaves(s), allItems(s)];
    const preview = previewDeleteSaves(s, { boardId: a.id, saveIds });
    expect(preview).toMatchObject({ eligible: 1, skipped: 2, boards: [{ id: a.id, title: "A", count: 1 }, { id: b.id, title: "B", count: 2 }] });
    expect(preview.confirmation).toMatch(/^[0-9a-f]{64}$/);
    expect(previewDeleteSaves(s, { boardId: a.id, saveIds: [...saveIds].reverse() }).confirmation).toBe(preview.confirmation);
    expect([allSaves(s), allItems(s)]).toEqual(snapshot);
  });

  it("deletes after a matching preview and keeps library items and part-only items", () => {
    const { s, a, b, c, whole, partOnly, saveIds } = scene();
    const { confirmation } = previewDeleteSaves(s, { boardId: a.id, saveIds });
    expect(deleteSavedItems(s, { boardId: a.id, saveIds, confirmation })).toMatchObject({ deleted: 1, removedSaves: 3 });
    expect(s.getItem(whole)).toBeNull();
    expect(s.getItem(partOnly)).not.toBeNull();
    expect(s.listSaves(a.id).map((x) => x.itemId)).toEqual(["lib_original", partOnly]);
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["lib_original"]);
    expect(s.listSaves(c.id).map((x) => x.itemId)).toEqual([partOnly]);
  });

  it("refuses a missing, wrong or stale confirmation with 409 and changes nothing", () => {
    const { s, a, c, whole, saveIds } = scene();
    const { confirmation } = previewDeleteSaves(s, { boardId: a.id, saveIds });
    expectError(() => deleteSavedItems(s, { boardId: a.id, saveIds, confirmation: "x" }), 409);
    s.addSaves(c.id, [whole]);
    const snapshot = [allSaves(s), allItems(s)];
    expectError(() => deleteSavedItems(s, { boardId: a.id, saveIds, confirmation }), 409);
    expect([allSaves(s), allItems(s)]).toEqual(snapshot);
    const again = previewDeleteSaves(s, { boardId: a.id, saveIds });
    expect(again.boards.find((x) => x.id === c.id)?.count).toBe(1);
    expect(deleteSavedItems(s, { boardId: a.id, saveIds, confirmation: again.confirmation })).toMatchObject({ deleted: 1, removedSaves: 4 });
  });

  it("requires a new delete preview if an affected board was renamed", () => {
    const { s, a, b, saveIds } = scene();
    const input = { boardId: a.id, saveIds };
    const { confirmation } = previewDeleteSaves(s, input);
    s.updateBoard(b.id, { title: "Renamed" });
    const snapshot = [allSaves(s), allItems(s)];
    expectError(() => deleteSavedItems(s, { ...input, confirmation }), 409);
    expect([allSaves(s), allItems(s)]).toEqual(snapshot);
    expect(previewDeleteSaves(s, input).boards).toContainEqual({ id: b.id, title: "Renamed", count: 2 });
  });

  it("rolls every item back when one delete fails", () => {
    const s = fixtureStore();
    const a = s.createBoard({ title: "A" });
    const one = userItem(s, "one"), two = userItem(s, "two");
    const saves = s.addSaves(a.id, [one, two]);
    const saveIds = saves.map((x) => x.id);
    const { confirmation } = previewDeleteSaves(s, { boardId: a.id, saveIds });
    const snapshot = [allSaves(s), allItems(s)];
    s.db.exec(`CREATE TRIGGER fail_two BEFORE DELETE ON items WHEN old.id='${two}' BEGIN SELECT RAISE(ABORT,'injected'); END`);
    expect(() => deleteSavedItems(s, { boardId: a.id, saveIds, confirmation })).toThrow(/injected/);
    expect([allSaves(s), allItems(s)]).toEqual(snapshot);
  });
});

describe("shared workspace permissions", () => {
  it("a member copies, but cannot move or remove others' saves or delete items; nothing changes", () => {
    const owner = fixtureStore();
    const a = owner.createBoard({ title: "A" }), b = owner.createBoard({ title: "B" });
    const item = userItem(owner, "owner item");
    const saveIds = owner.addSaves(a.id, [item]).map((x) => x.id);
    const member = fixtureMember(owner, "member-1");
    process.env.STASH_AUTH_MODE = "google";
    const snapshot = [allSaves(owner), allItems(owner)];
    expectError(() => copyOrMoveSaves(member, { boardId: a.id, saveIds, destinationId: b.id, move: true }), 403);
    expectError(() => removeBoardSaves(member, { boardId: a.id, saveIds }), 403);
    expectError(() => previewDeleteSaves(member, { boardId: a.id, saveIds }), 403);
    expectError(() => deleteSavedItems(member, { boardId: a.id, saveIds, confirmation: "x" }), 403);
    expect([allSaves(owner), allItems(owner)]).toEqual(snapshot);
    expect(copyOrMoveSaves(member, { boardId: a.id, saveIds, destinationId: b.id, move: false })).toEqual({ changed: 1, existing: 0 });
    const { confirmation } = previewDeleteSaves(owner, { boardId: a.id, saveIds });
    expect(deleteSavedItems(owner, { boardId: a.id, saveIds, confirmation })).toMatchObject({ deleted: 1, removedSaves: 2 });
  });
});
