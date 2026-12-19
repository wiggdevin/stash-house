import { afterEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema, MADE_BOARD_ID } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { BatchSavesError, StoreAccessError, buildUserItem, copyOrMoveSaves, deleteSavedItems, previewDeleteSaves, removeBoardSaves } from "../src/index";
import { expectStatus, fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const mode = process.env.STASH_AUTH_MODE;
afterEach(() => { if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; });
const allSaves = (s: FixtureStore) => s.db.prepare("SELECT id, board_id, item_id, part, ord, note, saved_at FROM saves ORDER BY id").all();
const allItems = (s: FixtureStore) => s.db.prepare("SELECT id FROM items ORDER BY id").all();
const note = (s: FixtureStore, id: string, text: string) => s.db.prepare("UPDATE saves SET note=? WHERE id=?").run(text, id);
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `lib_${String(i).padStart(2, "0")}`);
const expectErr = (fn: () => unknown, status: number) => expectStatus(fn, status, (e) => e instanceof BatchSavesError || e instanceof StoreAccessError);

function overlappingBoards() {
  const s = fixtureStore(), source = s.createBoard({ title: "Source" }), destination = s.createBoard({ title: "Destination" });
  const saves = s.addSaves(source.id, ids(32)), held = s.addSaves(destination.id, ids(31));
  note(s, saves[0]!.id, "source note"); note(s, saves[31]!.id, "only on source"); note(s, held[0]!.id, "destination note");
  return { s, source, destination, saveIds: saves.map((x) => x.id) };
}

describe("batch saves: copy, move, remove & delete preview/confirm", () => {
  it("copies missing saves keeping notes, moves preserving savedAt, enforces guards, rolls back failures, and removes selected", () => {
    const c = overlappingBoards(), before = c.s.listSaves(c.source.id);
    expect(copyOrMoveSaves(c.s, { boardId: c.source.id, saveIds: c.saveIds, destinationId: c.destination.id, move: false })).toEqual({ changed: 1, existing: 31 });
    const dest = c.s.listSaves(c.destination.id);
    expect([dest.length, new Set(dest.map((x) => x.itemId)).size, dest.find((x) => x.itemId === "lib_00")!.note, c.s.listSaves(c.source.id)]).toEqual([32, 32, "destination note", before]);
    expect(dest.at(-1)).toMatchObject({ itemId: "lib_31", note: "only on source", part: null });

    const m = overlappingBoards(), moved = m.s.getSave(m.saveIds[31]!)!;
    expect([copyOrMoveSaves(m.s, { boardId: m.source.id, saveIds: m.saveIds, destinationId: m.destination.id, move: true }), m.s.listSaves(m.source.id), m.s.getBoard(m.source.id) !== null]).toEqual([{ changed: 32, existing: 31 }, [], true]);
    expect(m.s.listSaves(m.destination.id).at(-1)).toMatchObject({ itemId: "lib_31", note: "only on source", savedAt: moved.savedAt });

    const sp = fixtureStore(), a = sp.createBoard({ title: "A" }), b = sp.createBoard({ title: "B" }), [whole] = sp.addSaves(a.id, ["kit"]), [part] = sp.addSaves(a.id, ["kit"], "palette");
    note(sp, part!.id, "palette note"); sp.addSaves(b.id, ["kit"]);
    expect([copyOrMoveSaves(sp, { boardId: a.id, saveIds: [whole!.id, part!.id], destinationId: b.id, move: false }), sp.listSaves(b.id).map((x) => [x.itemId, x.part, x.note])])
      .toEqual([{ changed: 1, existing: 1 }, [["kit", null, null], ["kit", "palette", "palette note"]]]);

    const { s, source, destination, saveIds } = overlappingBoards(), [foreign] = s.addSaves(s.createBoard({ title: "Other" }).id, ["x"]), snap = allSaves(s);
    const run = (patch: Partial<{ boardId: string; saveIds: string[]; destinationId: string }>, move: boolean) => copyOrMoveSaves(s, { boardId: source.id, saveIds, destinationId: destination.id, move, ...patch });
    for (const move of [true, false])
      for (const [patch, code] of [[{ destinationId: source.id }, 400], [{ destinationId: MADE_BOARD_ID }, 409], [{ destinationId: "fixture" }, 404], [{ boardId: MADE_BOARD_ID }, 409], [{ boardId: "nope" }, 404], [{ saveIds: [...saveIds, "s_missing"] }, 409], [{ saveIds: [...saveIds, foreign!.id] }, 409]] as const)
        expectErr(() => run(patch as never, move), code);
    expect(allSaves(s)).toEqual(snap);

    s.db.exec(`CREATE TRIGGER fail_one BEFORE DELETE ON saves WHEN old.id='${saveIds[20]}' BEGIN SELECT RAISE(ABORT,'injected'); END`);
    expect(() => copyOrMoveSaves(s, { boardId: source.id, saveIds, destinationId: destination.id, move: true })).toThrow(/injected/);
    expect(allSaves(s)).toEqual(snap); s.db.exec("DROP TRIGGER fail_one");

    const item = userItem(s, "kept"), [mine] = s.addSaves(source.id, [item]); s.addSaves(destination.id, [item]);
    const destBefore = s.listSaves(destination.id);
    expect([removeBoardSaves(s, { boardId: source.id, saveIds: [...saveIds.slice(0, 5), mine!.id] }), s.listSaves(source.id).length, s.listSaves(destination.id), s.getItem(item) !== null]).toEqual([{ changed: 6, existing: 0 }, 27, destBefore, true]);
    expectErr(() => removeBoardSaves(s, { boardId: destination.id, saveIds: [saveIds[6]!] }), 409);
    expectErr(() => removeBoardSaves(s, { boardId: MADE_BOARD_ID, saveIds: [saveIds[6]!] }), 409);
  });

  it("previews/deletes eligible items only, rejects stale confirmations, rolls back multi-delete, and enforces Google member permissions", () => {
    const s = fixtureStore(), a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" }), c = s.createBoard({ title: "C" });
    const whole = userItem(s, "whole"), partOnly = userItem(s, "part only"), [w, lib] = s.addSaves(a.id, [whole, "lib_original"]), [p] = s.addSaves(a.id, [partOnly], "assets[0]");
    s.addSaves(b.id, [whole, "lib_original"]); s.addSaves(b.id, [whole], "palette"); s.addSaves(c.id, [partOnly]);
    const saveIds = [w!.id, lib!.id, p!.id], snap0 = [allSaves(s), allItems(s)], preview = previewDeleteSaves(s, { boardId: a.id, saveIds });
    expect(preview).toMatchObject({ eligible: 1, skipped: 2, boards: [{ id: a.id, title: "A", count: 1 }, { id: b.id, title: "B", count: 2 }] });
    expect([/^[0-9a-f]{64}$/.test(preview.confirmation), previewDeleteSaves(s, { boardId: a.id, saveIds: [...saveIds].reverse() }).confirmation, allSaves(s), allItems(s)])
      .toEqual([true, preview.confirmation, snap0[0], snap0[1]]);

    expectErr(() => deleteSavedItems(s, { boardId: a.id, saveIds, confirmation: "x" }), 409);
    s.updateBoard(b.id, { title: "Renamed" });
    expectErr(() => deleteSavedItems(s, { boardId: a.id, saveIds, confirmation: preview.confirmation }), 409);
    const p2 = previewDeleteSaves(s, { boardId: a.id, saveIds });
    expect(p2.boards).toContainEqual({ id: b.id, title: "Renamed", count: 2 });
    s.addSaves(c.id, [whole]); const snap1 = [allSaves(s), allItems(s)];
    expectErr(() => deleteSavedItems(s, { boardId: a.id, saveIds, confirmation: p2.confirmation }), 409);
    expect([allSaves(s), allItems(s)]).toEqual(snap1);

    const p3 = previewDeleteSaves(s, { boardId: a.id, saveIds });
    expect(deleteSavedItems(s, { boardId: a.id, saveIds, confirmation: p3.confirmation })).toMatchObject({ deleted: 1, removedSaves: 4 });
    expect([s.getItem(whole), s.getItem(partOnly) !== null, s.listSaves(a.id).map((x) => x.itemId), s.listSaves(b.id).map((x) => x.itemId), s.listSaves(c.id).map((x) => x.itemId)])
      .toEqual([null, true, ["lib_original", partOnly], ["lib_original"], [partOnly]]);

    const r = fixtureStore(), ra = r.createBoard({ title: "A" }), one = userItem(r, "one"), two = userItem(r, "two"), rIds = r.addSaves(ra.id, [one, two]).map((x) => x.id);
    const { confirmation } = previewDeleteSaves(r, { boardId: ra.id, saveIds: rIds }), rSnap = [allSaves(r), allItems(r)];
    r.db.exec(`CREATE TRIGGER fail_two BEFORE DELETE ON items WHEN old.id='${two}' BEGIN SELECT RAISE(ABORT,'injected'); END`);
    expect(() => deleteSavedItems(r, { boardId: ra.id, saveIds: rIds, confirmation })).toThrow(/injected/);
    expect([allSaves(r), allItems(r)]).toEqual(rSnap);

    const owner = fixtureStore(), oa = owner.createBoard({ title: "A" }), ob = owner.createBoard({ title: "B" });
    const oSaveIds = owner.addSaves(oa.id, [userItem(owner, "owner item")]).map((x) => x.id), member = fixtureMember(owner, "member-1");
    process.env.STASH_AUTH_MODE = "google"; const oSnap = [allSaves(owner), allItems(owner)];
    expectErr(() => copyOrMoveSaves(member, { boardId: oa.id, saveIds: oSaveIds, destinationId: ob.id, move: true }), 403);
    expectErr(() => removeBoardSaves(member, { boardId: oa.id, saveIds: oSaveIds }), 403);
    expectErr(() => previewDeleteSaves(member, { boardId: oa.id, saveIds: oSaveIds }), 403);
    expectErr(() => deleteSavedItems(member, { boardId: oa.id, saveIds: oSaveIds, confirmation: "x" }), 403);
    expect([allSaves(owner), allItems(owner), copyOrMoveSaves(member, { boardId: oa.id, saveIds: oSaveIds, destinationId: ob.id, move: false })]).toEqual([oSnap[0], oSnap[1], { changed: 1, existing: 0 }]);
    const { confirmation: c2 } = previewDeleteSaves(owner, { boardId: oa.id, saveIds: oSaveIds });
    expect(deleteSavedItems(owner, { boardId: oa.id, saveIds: oSaveIds, confirmation: c2 })).toMatchObject({ deleted: 1, removedSaves: 2 });
  });
});
