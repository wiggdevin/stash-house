import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StoreAgentChangeSchema, type StoreAgentChange } from "@stash/schema";
import { UndoConflictError, checkAgentChangeRevert, revertAgentChange, revertAgentChangeWithPutBack } from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Change records written by 3955844 (fixtures/undo-records-3955844.json: the records, and the rows its store held at
 * the end), reopened by this head (Devin's review of 19e6b47, blocker 2). Those records name no row identity and no
 * order change, so nothing can show that a row there now is the row they recorded, or where a row they would put back
 * belongs: every undo of them is refused as unsupported, and writes nothing. On 19e6b47, undoing the role change
 * edited an original pick put back since, and with a frozen clock undoing the addition deleted it, with no conflict.
 */
type Fixture = { workspaceId: string; userId: string; records: Record<string, unknown>; rows: Record<string, Record<string, unknown>[]> };
const fixture = JSON.parse(readFileSync(join(__dirname, "fixtures", "undo-records-3955844.json"), "utf8")) as Fixture;

/** A store of this head holding the rows 3955844's store held, under its own workspace and user. */
function reopened(): { s: FixtureStore; records: Record<string, StoreAgentChange> } {
  const s = fixtureStore(), ws = s.scope.workspaceId, user = s.scope.userId;
  const ours = (v: unknown) => (v === fixture.workspaceId ? ws : v === fixture.userId ? user : v);
  s.ensureAgentFirstTables();
  for (const table of ["canvases", "items", "boards", "saves", "memberships", "canvas_picks"]) {
    for (const row of fixture.rows[table] ?? []) {
      const cols = Object.keys(row);
      s.db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => ours(row[c]) as never));
    }
  }
  const text = JSON.stringify(fixture.records).replaceAll(fixture.workspaceId, ws).replaceAll(fixture.userId, user);
  return { s, records: Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, unknown>).map(([k, v]) => [k, StoreAgentChangeSchema.parse(v)])) };
}
const everything = (s: FixtureStore) => Object.fromEntries(["boards", "items", "saves", "memberships", "canvas_picks"].map((t) => [t, s.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
const refusal = (fn: () => unknown): string[] => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts.map((c) => c.code); throw e; }
  return [];
};

describe("change records written by 3955844", () => {
  it("are each refused as unsupported, by undo and by undo with a put-back, writing nothing", () => {
    const { s, records } = reopened();
    expect(Object.keys(records).length).toBe(13);
    for (const [name, change] of Object.entries(records)) {
      const was = everything(s);
      expect(checkAgentChangeRevert(s, change).map((c) => c.code), name).toContain("unsupported");
      expect(refusal(() => revertAgentChange(s, change)), name).toContain("unsupported");
      expect(refusal(() => revertAgentChangeWithPutBack(s, change)), name).toContain("unsupported");
      expect(everything(s), name).toEqual(was);
    }
  });

  it("blocker 2: the role change and the frozen-clock addition are refused while a pick is on their key again", () => {
    const { s, records } = reopened();
    // The picks the two removals took, put back on their keys (as an undo of those removals would have).
    for (const name of ["pickRemoved", "pickRemovedFrozen"]) {
      const p = records[name]!.rows.picks[0]!.before!;
      s.db.prepare("INSERT INTO canvas_picks (workspace_id, canvas_id, item_id, part, role, ord, created_at) VALUES (?,?,?,?,?,?,?)")
        .run(s.scope.workspaceId, p.canvasId, p.itemId, p.part ?? "", p.role, p.ord, p.createdAt);
    }
    const was = everything(s);
    expect(refusal(() => revertAgentChange(s, records.pickRoleSet!))).toEqual(["unsupported"]);
    expect(refusal(() => revertAgentChange(s, records.pickAddedFrozen!))).toEqual(["unsupported"]);
    expect(everything(s)).toEqual(was);
  });
});
