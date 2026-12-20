import { PICKS_MAX, PickRecordSchema, type PickRecord } from "@stash/schema";
import { forgetOrderHistory, noteArrivals } from "./order-history";
import type { Store } from "./store";
import { nowIso } from "./util";

type Row = Record<string, unknown>;

const normPart = (part?: string | null): string => part ?? "";

function toPick(r: Row): PickRecord {
  const part = String(r.part ?? "");
  return PickRecordSchema.parse({
    canvasId: String(r.canvas_id),
    itemId: String(r.item_id),
    part: part === "" ? null : part,
    role: r.role == null ? null : String(r.role),
    ord: Number(r.ord),
    createdAt: String(r.created_at),
  });
}

export interface AddPickInput {
  itemId: string;
  part?: string | null;
  role?: string | null;
}

export class PickStore {
  constructor(readonly store: Store) {}

  /** The canvas's picks in its one listing order: `ord`, then creation time, then item and part (undo places picks in the same order). */
  list(canvasId: string): PickRecord[] {
    this.store.ensureAgentFirstTables();
    const rows = this.store
      .prepare(
        "SELECT canvas_id, item_id, part, role, ord, created_at FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ? ORDER BY ord, created_at, item_id, part",
      )
      .all(canvasId) as Row[];
    return rows.map(toPick);
  }

  add(canvasId: string, input: AddPickInput): PickRecord {
    this.store.ensureAgentFirstTables();
    const part = normPart(input.part);
    return this.store.transaction(() => {
      const existing = this.store
        .prepare(
          "SELECT canvas_id, item_id, part, role, ord, created_at FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ? AND item_id = ? AND part = ?",
        )
        .get(canvasId, input.itemId, part) as Row | undefined;
      if (existing) {
        if (input.role !== undefined) {
          this.store
            .prepare(
              "UPDATE canvas_picks SET role = ? WHERE workspace_id = :workspace AND canvas_id = ? AND item_id = ? AND part = ?",
            )
            .run(input.role, canvasId, input.itemId, part);
          const updated = this.store
            .prepare(
              "SELECT canvas_id, item_id, part, role, ord, created_at FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ? AND item_id = ? AND part = ?",
            )
            .get(canvasId, input.itemId, part) as Row;
          return toPick(updated);
        }
        return toPick(existing);
      }
      const count = Number(
        (
          this.store
            .prepare(
              "SELECT COUNT(*) AS n FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ?",
            )
            .get(canvasId) as { n: number }
        ).n,
      );
      if (count >= PICKS_MAX) {
        throw new Error(`a canvas holds at most ${PICKS_MAX} picks`);
      }
      const nextOrd = Number(
        (
          this.store
            .prepare(
              "SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ?",
            )
            .get(canvasId) as { next_ord: number }
        ).next_ord,
      );
      const createdAt = nowIso();
      const role = input.role ?? null;
      this.store
        .prepare(
          "INSERT INTO canvas_picks (workspace_id, canvas_id, item_id, part, role, ord, created_at) VALUES (:workspace, ?, ?, ?, ?, ?, ?)",
        )
        .run(canvasId, input.itemId, part, role, nextOrd, createdAt);
      // Numbered like agent changes, so undo of an earlier change keeps the picks it restores apart from this one.
      noteArrivals(this.store, "pick", [`${canvasId}\u0000${input.itemId}\u0000${part}`]);
      return toPick({
        canvas_id: canvasId,
        item_id: input.itemId,
        part,
        role,
        ord: nextOrd,
        created_at: createdAt,
      });
    });
  }

  remove(canvasId: string, itemId: string, part?: string | null): boolean {
    this.store.ensureAgentFirstTables();
    const res = this.store
      .prepare(
        "DELETE FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ? AND item_id = ? AND part = ?",
      )
      .run(canvasId, itemId, normPart(part));
    return Number(res.changes) > 0;
  }

  setRole(canvasId: string, itemId: string, role: string | null, part?: string | null): PickRecord | null {
    this.store.ensureAgentFirstTables();
    const p = normPart(part);
    return this.store.transaction(() => {
      const res = this.store
        .prepare(
          "UPDATE canvas_picks SET role = ? WHERE workspace_id = :workspace AND canvas_id = ? AND item_id = ? AND part = ?",
        )
        .run(role, canvasId, itemId, p);
      if (Number(res.changes) === 0) return null;
      const row = this.store
        .prepare(
          "SELECT canvas_id, item_id, part, role, ord, created_at FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ? AND item_id = ? AND part = ?",
        )
        .get(canvasId, itemId, p) as Row | undefined;
      return row ? toPick(row) : null;
    });
  }

  reorder(canvasId: string, items: readonly { itemId: string; part?: string | null }[]): PickRecord[] {
    this.store.ensureAgentFirstTables();
    this.store.transaction(() => {
      const existing = this.list(canvasId);
      const was = new Map(existing.map((p) => [`${p.itemId}\u0000${normPart(p.part)}`, p.ord])), moved: string[] = [];
      const stmt = this.store.prepare(
        "UPDATE canvas_picks SET ord = ? WHERE workspace_id = :workspace AND canvas_id = ? AND item_id = ? AND part = ?",
      );
      const seen = new Set<string>();
      let idx = 0;
      for (const item of items) {
        const key = `${item.itemId}\u0000${normPart(item.part)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const res = stmt.run(idx, canvasId, item.itemId, normPart(item.part));
        if (Number(res.changes) > 0) { if (was.get(key) !== idx) moved.push(key); idx++; }
      }
      for (const p of existing) {
        const key = `${p.itemId}\u0000${normPart(p.part)}`;
        if (seen.has(key)) continue;
        if (p.ord !== idx) moved.push(key);
        stmt.run(idx++, canvasId, p.itemId, normPart(p.part));
      }
      // A person's reorder ends the key-move history undo keeps for the picks it moved (an agent's keeps it; order-history.ts).
      forgetOrderHistory(this.store, "pick", moved.map((key) => `${canvasId}\u0000${key}`));
    });
    return this.list(canvasId);
  }

  clear(canvasId: string): number {
    this.store.ensureAgentFirstTables();
    const res = this.store
      .prepare("DELETE FROM canvas_picks WHERE workspace_id = :workspace AND canvas_id = ?")
      .run(canvasId);
    return Number(res.changes);
  }
}
