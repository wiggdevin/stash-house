import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, buildUserItem, checkAgentChangeRevert, deleteItemWithChange, revertAgentChange, revertAgentChangeWithPutBack, setFavorite,
  updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Row identity (Devin's review of 3955844, blockers 2 and 3): a pick or kit member is the row a change recorded only
 * while it is that very row, not another one on the same key, whatever its arrival number, role or timing. Each row a
 * change records carries its identity, and undo and put-back carry it with the row they write back.
 */
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const at = (second: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(Date.UTC(2026, 11, 20, 12, 0, second))); };
const conflictsOf = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts.map((c) => [c.entity, c.code]); throw e; } return []; };
const picks = (s: FixtureStore) => s.db.prepare("SELECT item_id, role, ord FROM canvas_picks ORDER BY ord").all().map((r) => [r.item_id, r.role, Number(r.ord)]);
const everything = (s: FixtureStore) => ({
  picks: s.db.prepare("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id, part").all(),
  memberships: s.db.prepare("SELECT * FROM memberships ORDER BY kit_id, item_id, part").all(),
  items: s.db.prepare("SELECT id, json FROM items ORDER BY id").all(),
  identities: s.db.prepare("SELECT * FROM agent_row_identities ORDER BY entity, row_key").all(),
  positions: s.db.prepare("SELECT * FROM agent_row_positions ORDER BY entity, row_key, seq").all(),
  seq: s.db.prepare("SELECT * FROM agent_change_seq").all(),
});
const canvas = () => { const s = fixtureStore(); s.registerCanvas("cv1", "Canvas"); return s; };
/** A change as a head before row identities would have recorded it: no identity and no order change on any row. */
const withoutInstances = (c: StoreAgentChange): StoreAgentChange => JSON.parse(JSON.stringify(c, (k, v: unknown) => (k === "identity" || k === "placedBy" ? undefined : v)));

afterEach(() => { vi.useRealTimers(); });

describe("undo acts only on the very pick its change recorded", () => {
  it("refuses to undo a role change on a pick removed since, though an undo put an earlier pick back on its key", () => {
    at(0);
    const s = canvas(), b = userItem(s, "B");
    new PickStore(s).add("cv1", { itemId: b, role: "hero" });
    const c1 = updatePicksWithChange(s, "cv1", (w) => w.remove(b)).change;
    at(1);
    new PickStore(s).add("cv1", { itemId: b, role: "reference" });
    const c2 = updatePicksWithChange(s, "cv1", (w) => w.setRole(b, "hero")).change;
    new PickStore(s).remove("cv1", b);
    revertAgentChange(s, c1);
    expect(picks(s)).toEqual([[b, "hero", 0]]);
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, c2))).toEqual([["pick", "missing"]]);
    expect(everything(s)).toEqual(was);
  });

  it("refuses to delete the earlier pick an undo put back when the agent's own added pick was removed (frozen clock)", () => {
    at(0);
    const s = canvas(), b = userItem(s, "B");
    new PickStore(s).add("cv1", { itemId: b, role: "hero" });
    const c1 = updatePicksWithChange(s, "cv1", (w) => w.remove(b)).change;
    const c2 = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b, role: "hero" }); }).change;
    new PickStore(s).remove("cv1", b);
    revertAgentChange(s, c1);
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, c2))).toEqual([["pick", "missing"]]);
    expect(everything(s)).toEqual(was);
  });

  it("keeps a put-back's pick its own after a person added and removed one on its key in between", () => {
    const s = canvas(), [a, b] = ["A", "B"].map((t) => userItem(s, t));
    new PickStore(s).add("cv1", { itemId: a! });
    const c = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b! }); }).change;
    const { putBack } = revertAgentChangeWithPutBack(s, c);
    new PickStore(s).add("cv1", { itemId: b! });
    new PickStore(s).remove("cv1", b!);
    revertAgentChange(s, putBack);
    expect(checkAgentChangeRevert(s, c)).toEqual([]);
    revertAgentChange(s, c);
    expect(picks(s).map(([id]) => id)).toEqual([a]);
  });

  it("still undoes a pick that an undo and its put-back took away and wrote back, through any number of rounds", () => {
    const s = canvas(), b = userItem(s, "B");
    const c = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b, role: "hero" }); }).change;
    for (let round = 0; round < 3; round++) {
      const { putBack } = revertAgentChangeWithPutBack(s, c);
      revertAgentChange(s, putBack);
      expect(checkAgentChangeRevert(s, c)).toEqual([]);
    }
  });
});

describe("undo acts only on the very kit member its change recorded", () => {
  it("refuses a put-back over a kit member that the undo of an earlier change put back in its place", () => {
    at(0);
    const s = fixtureStore(), kit = userItem(s, "Kit"), m = userItem(s, "M"), item = s.getItem(m)!;
    s.addMembership({ kitId: kit, itemId: m, part: null, role: "member" });
    const c1 = deleteItemWithChange(s, m)!.change;
    // A person makes the item and its membership again; the agent deletes them again, and that is undone.
    s.putItem(item);
    s.addMembership({ kitId: kit, itemId: m, part: null, role: "member" });
    const { putBack } = revertAgentChangeWithPutBack(s, deleteItemWithChange(s, m)!.change);
    // The person deletes the item, and the first deletion is undone: the earlier member is back on the same key,
    // alike in every column, but another row instance than the one the put-back recorded.
    s.deleteItem(m);
    revertAgentChange(s, c1);
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, putBack))).toContainEqual(["membership", "missing"]);
    expect(everything(s)).toEqual(was);
  });
});

describe("a put-back's known dependents are the very rows there at its undo", () => {
  it("does not take a favorite made again since for the one there at the undo, with no change in between", () => {
    at(0);
    const s = fixtureStore(), fav = userItem(s, "Fav");
    setFavorite(s, fav, true);
    const { putBack } = revertAgentChangeWithPutBack(s, deleteItemWithChange(s, fav)!.change);
    for (let i = 0; i < 2; i++) { setFavorite(s, fav, false); setFavorite(s, fav, true); }
    expect(checkAgentChangeRevert(s, putBack).map((x) => x.message)).toEqual([`item ${fav} was made a favorite since this change`]);
  });

  it("does not take a pick added again since for the one there at the undo, on a canvas the item's own picks are not on", () => {
    const s = canvas(), x = userItem(s, "X");
    s.registerCanvas("cv2", "Other");
    new PickStore(s).add("cv1", { itemId: x });
    const c = deleteItemWithChange(s, x)!.change;
    // While the item is gone a person picks it on another canvas, so that pick is there when the undo brings the item back.
    new PickStore(s).add("cv2", { itemId: x });
    const { putBack } = revertAgentChangeWithPutBack(s, c);
    expect(checkAgentChangeRevert(s, putBack)).toEqual([]);
    new PickStore(s).remove("cv2", x);
    new PickStore(s).add("cv2", { itemId: x });
    expect(checkAgentChangeRevert(s, putBack).map((x) => [x.entity, x.code])).toEqual([["item", "dependents_added"]]);
  });

  it("records a favorite that had no identity by the one it gets then, so a later change reading it does not refuse the put-back", () => {
    const s = fixtureStore(), fav = userItem(s, "Fav");
    setFavorite(s, fav, true);
    const c = deleteItemWithChange(s, fav)!.change;
    s.db.prepare("DELETE FROM agent_row_identities").run(); // as if the change and favorite were from before identities
    const { putBack } = revertAgentChangeWithPutBack(s, c);
    // A later change reads the favorite (giving it an identity if it still had none), and is undone.
    revertAgentChange(s, deleteItemWithChange(s, fav)!.change);
    expect(checkAgentChangeRevert(s, putBack)).toEqual([]);
  });
});

describe("rows a put-back or an older change's undo writes back", () => {
  it("gives a pick a put-back writes back the identity it had before the undo, so a later undo places it as there before", () => {
    const s = canvas(), [a, b] = ["A", "B"].map((t) => userItem(s, t));
    const c1 = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b! }); }).change;
    new PickStore(s).add("cv1", { itemId: a! });
    const c2 = updatePicksWithChange(s, "cv1", (w) => w.remove(a!)).change;
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    // A person adds B and removes it again (another row on B's key); the put-back gives B its own identity back.
    new PickStore(s).add("cv1", { itemId: b! });
    new PickStore(s).remove("cv1", b!);
    revertAgentChange(s, putBack);
    revertAgentChange(s, c2);
    expect(picks(s).map(([id]) => id)).toEqual([b, a]);
  });

  it("refuses to put back a pick a change recorded before identities, and a later role change of a pick removed since", () => {
    const s = canvas(), [a, p] = ["A", "P"].map((t) => userItem(s, t));
    new PickStore(s).add("cv1", { itemId: a! });
    new PickStore(s).add("cv1", { itemId: p!, role: "hero" });
    const c = withoutInstances(updatePicksWithChange(s, "cv1", (w) => w.remove(p!)).change);
    // A person adds P again, the agent changes its role (recording that row's identity), and the person removes it.
    new PickStore(s).add("cv1", { itemId: p!, role: "reference" });
    const d = updatePicksWithChange(s, "cv1", (w) => w.setRole(p!, "hero")).change;
    new PickStore(s).remove("cv1", p!);
    const was = everything(s);
    // Without the order change that placed P, undo cannot tell where it goes back among the picks: refused, not guessed.
    expect(conflictsOf(() => revertAgentChange(s, c))).toEqual([["pick", "unsupported"]]);
    expect(conflictsOf(() => revertAgentChange(s, d))).toEqual([["pick", "missing"]]);
    expect(everything(s)).toEqual(was);
    expect(picks(s).map(([id]) => id)).toEqual([a]);
  });
});
