import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CreateItemInputSchema, UndoOutcomeSchema, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  UndoConflictError, buildUserItem, checkAgentChangeRevert, deleteItemWithChange, putBackEvidenceProblem, readBoardRow, revertAgentChange,
  revertAgentChangeWithPutBack, updateBoardWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/** The review of 6fa1183 (PR #13): warnings W2 and W3, each failing on 6fa1183. */
const refusal = (fn: () => unknown): { entity: string; id: string; code: string; message: string }[] => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  return [];
};
const linkInput = (title: string) => CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title });
const userItem = (s: FixtureStore, title: string, id?: string) => s.putItem(buildUserItem(linkInput(title), id ? { id } : {})).id;
const tables = (s: FixtureStore) => Object.fromEntries(["boards", "items", "memberships", "agent_row_identities"].map((t) => [t, s.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all()]));

describe("W2: undo puts a board back only under the parent instance it had", () => {
  function moved() {
    const s = fixtureStore(), p = s.createBoard({ title: "P" }).id, c = s.createBoard({ title: "C", parentId: p }).id;
    const { change } = updateBoardWithChange(s, c, { parentId: null })!;
    return { s, p, c, change };
  }

  it("records the parent's instance and refuses once the parent was deleted and made again under its id", () => {
    const { s, p, c, change } = moved();
    expect(change.parentBoards).toEqual([{ id: p, identity: readBoardRow(s, p)!.identity }]);
    s.deleteBoard(p);
    s.createBoard({ id: p, title: "Replacement" });
    const was = tables(s);
    expect(checkAgentChangeRevert(s, change).map((c) => [c.entity, c.code])).toEqual([["board", "dependency_missing"]]);
    const conflicts = refusal(() => revertAgentChange(s, change));
    expect(conflicts.map((x) => [x.entity, x.id, x.code])).toEqual([["board", c, "dependency_missing"]]);
    expect(conflicts[0]!.message).toMatch(/deleted and made again/);
    expect(refusal(() => revertAgentChangeWithPutBack(s, change)).map((x) => x.code)).toEqual(["dependency_missing"]);
    expect(tables(s)).toEqual(was);
    expect(readBoardRow(s, c)!.parentId).toBeNull();
  });

  it("still puts the board back under the same parent instance, and the put-back records it", () => {
    const { s, p, c, change } = moved();
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    const { putBack } = revertAgentChangeWithPutBack(s, change);
    expect(readBoardRow(s, c)!.parentId).toBe(p);
    expect(putBack.parentBoards).toBeUndefined(); // the put-back moves it to the root: no parent to name
    revertAgentChange(s, putBack);
    expect(readBoardRow(s, c)!.parentId).toBeNull();
  });

  it("refuses as unsupported a record that would put a parent back without naming its instance", () => {
    const { s, change } = moved();
    const { parentBoards: _parentBoards, ...older } = change;
    const conflicts = refusal(() => revertAgentChange(s, older as StoreAgentChange));
    expect(conflicts.map((x) => [x.entity, x.code])).toEqual([["board", "unsupported"]]);
    expect(putBackEvidenceProblem(older)).toBe(conflicts[0]!.message);
  });
});

describe("W2: undo puts a kit membership back only between the item instances it joined", () => {
  function removed() {
    const s = fixtureStore(), kit = userItem(s, "Kit"), member = userItem(s, "Member");
    s.addMembership({ kitId: kit, itemId: member, part: null, role: "member" });
    const { change } = deleteItemWithChange(s, member)!;
    return { s, kit, member, change };
  }

  it("records the kit's instance and refuses once the kit was deleted and made again under its id", () => {
    const { s, kit, change } = removed();
    expect(change.memberItems?.map((i) => i.id)).toEqual([kit, change.rows.items[0]!.before!.id].sort());
    s.deleteItem(kit);
    userItem(s, "Another kit", kit);
    const was = tables(s);
    expect(checkAgentChangeRevert(s, change).map((c) => [c.entity, c.code])).toEqual([["membership", "dependency_missing"]]);
    const conflicts = refusal(() => revertAgentChange(s, change));
    expect(conflicts.map((x) => [x.entity, x.code])).toEqual([["membership", "dependency_missing"]]);
    expect(conflicts[0]!.message).toMatch(new RegExp(`item ${kit} of kit membership .* was deleted and made again`));
    expect(refusal(() => revertAgentChangeWithPutBack(s, change)).map((x) => x.code)).toEqual(["dependency_missing"]);
    expect(tables(s)).toEqual(was);
  });

  it("still puts the membership back while the kit is the same instance (the member is the one the undo restores)", () => {
    const { s, kit, member, change } = removed();
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(s.db.prepare("SELECT count(*) AS n FROM memberships WHERE kit_id=? AND item_id=?").get(kit, member)).toEqual({ n: 1 });
  });

  it("refuses as unsupported a record that would put a membership back without naming its items' instances", () => {
    const { s, change } = removed();
    const { memberItems: _memberItems, ...older } = change;
    const conflicts = refusal(() => revertAgentChange(s, older as StoreAgentChange));
    expect(conflicts.map((x) => [x.entity, x.code])).toEqual([["membership", "unsupported"]]);
    expect(putBackEvidenceProblem(older)).toBe(conflicts[0]!.message);
  });
});

describe("W3: a conflict on a long composite key still fits its response schema", () => {
  it("names a membership whose key is over 400 characters by a bounded id ending in the key's hash", () => {
    const s = fixtureStore(), kit = "k".repeat(200), part = "p".repeat(200), member = userItem(s, "Member");
    s.addMembership({ kitId: kit, itemId: member, part, role: "member" });
    const item = s.getItem(member)!, { change } = deleteItemWithChange(s, member)!;
    s.putItem(item);
    s.addMembership({ kitId: kit, itemId: member, part, role: "member" });
    const conflicts = checkAgentChangeRevert(s, change);
    expect(UndoOutcomeSchema.safeParse({ ok: false, conflicts }).success).toBe(true);
    const key = `${kit}\u0000${member}\u0000${part}`, occupied = conflicts.find((c) => c.entity === "membership" && c.code === "occupied")!;
    expect(key.length).toBeGreaterThan(400);
    expect(occupied.id.length).toBe(400);
    expect(occupied.id).toBe(`${key.slice(0, 382)}\u2026#${createHash("sha256").update(key).digest("hex").slice(0, 16)}`);
    expect(Math.max(...conflicts.map((c) => c.id.length))).toBeLessThanOrEqual(400);
    expect(refusal(() => revertAgentChange(s, change)).map((c) => c.id)).toEqual(conflicts.map((c) => c.id));
  });
});

describe("review of 029034c, W3: a kit made under an explicit id is guarded like a generated one", () => {
  function removed() {
    const s = fixtureStore(), kit = userItem(s, "Kit", "custom-kit"), member = userItem(s, "Member");
    s.addMembership({ kitId: kit, itemId: member, part: null, role: "member" });
    const { change } = deleteItemWithChange(s, member)!;
    return { s, kit, member, change };
  }

  it("records the explicit-id kit's instance and refuses once it was deleted and made again under that id", () => {
    const { s, kit, member, change } = removed();
    expect(kit).toBe("custom-kit");
    expect(change.memberItems?.map((i) => i.id)).toEqual([kit, member].sort());
    s.deleteItem(kit);
    userItem(s, "Another kit", kit);
    const was = tables(s);
    expect(checkAgentChangeRevert(s, change).map((c) => [c.entity, c.code])).toEqual([["membership", "dependency_missing"]]);
    expect(refusal(() => revertAgentChange(s, change)).map((x) => [x.entity, x.code])).toEqual([["membership", "dependency_missing"]]);
    expect(refusal(() => revertAgentChangeWithPutBack(s, change)).map((x) => x.code)).toEqual(["dependency_missing"]);
    expect(tables(s)).toEqual(was);
  });

  it("puts the membership back while the explicit-id kit is the same instance", () => {
    const { s, kit, member, change } = removed();
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(s.db.prepare("SELECT kit_id, item_id FROM memberships").all()).toEqual([{ kit_id: kit, item_id: member }]);
  });
});
