import { AgentReceiptSchema, type AgentReceipt } from "@stash/schema";
import type { Store } from "./store";
import { mediaHoldIdsOf, releaseMediaHolds } from "./uploads";
import { nowIso, uid } from "./util";

type Row = Record<string, unknown>;

export interface RecordReceiptInput {
  id?: string;
  runId: string;
  scope: string;
  summary: string;
  changes: Record<string, unknown>[];
}

export interface TrashEntry<T = unknown> {
  id: string;
  entityType: string;
  entityId: string;
  payload: T;
  deletedAt: string;
  restoredAt: string | null;
}

function toReceipt(r: Row): AgentReceipt {
  return AgentReceiptSchema.parse({
    id: String(r.id),
    runId: String(r.run_id),
    scope: String(r.scope),
    summary: String(r.summary),
    changes: JSON.parse(String(r.changes_json)),
    createdAt: String(r.created_at),
    undoneAt: r.undone_at == null ? null : String(r.undone_at),
  });
}

function toTrash<T = unknown>(r: Row): TrashEntry<T> {
  return {
    id: String(r.id),
    entityType: String(r.entity_type),
    entityId: String(r.entity_id),
    payload: JSON.parse(String(r.payload_json)) as T,
    deletedAt: String(r.deleted_at),
    restoredAt: r.restored_at == null ? null : String(r.restored_at),
  };
}

export class ReceiptStore {
  constructor(readonly store: Store) {}

  /**
   * Stores a receipt. In the same transaction it releases the media holds its changes carry (`mediaHoldId`): from
   * here on the receipt itself keeps that media until it is undone.
   */
  record(input: RecordReceiptInput): AgentReceipt {
    this.store.ensureAgentFirstTables();
    return this.store.transaction(() => {
      const receipt = this.insert(input);
      releaseMediaHolds(this.store, mediaHoldIdsOf(receipt.changes));
      return receipt;
    });
  }

  private insert(input: RecordReceiptInput): AgentReceipt {
    const receipt = AgentReceiptSchema.parse({
      id: input.id ?? uid("rc"),
      runId: input.runId,
      scope: input.scope,
      summary: input.summary,
      changes: input.changes,
      createdAt: nowIso(),
      undoneAt: null,
    });
    this.store
      .prepare(
        "INSERT INTO agent_receipts (id, workspace_id, run_id, scope, summary, changes_json, created_at, undone_at) VALUES (?, :workspace, ?, ?, ?, ?, ?, NULL)",
      )
      .run(
        receipt.id,
        receipt.runId,
        receipt.scope,
        receipt.summary,
        JSON.stringify(receipt.changes),
        receipt.createdAt,
      );
    return receipt;
  }

  get(id: string): AgentReceipt | null {
    this.store.ensureAgentFirstTables();
    const row = this.store
      .prepare("SELECT * FROM agent_receipts WHERE workspace_id = :workspace AND id = ?")
      .get(id) as Row | undefined;
    return row ? toReceipt(row) : null;
  }

  list(scope?: string, limit = 50): AgentReceipt[] {
    this.store.ensureAgentFirstTables();
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = (
      scope !== undefined
        ? this.store
            .prepare(
              "SELECT * FROM agent_receipts WHERE workspace_id = :workspace AND scope = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            )
            .all(scope, n)
        : this.store
            .prepare(
              "SELECT * FROM agent_receipts WHERE workspace_id = :workspace ORDER BY created_at DESC, rowid DESC LIMIT ?",
            )
            .all(n)
    ) as Row[];
    return rows.map(toReceipt);
  }

  listByRun(runId: string): AgentReceipt[] {
    this.store.ensureAgentFirstTables();
    const rows = this.store
      .prepare(
        "SELECT * FROM agent_receipts WHERE workspace_id = :workspace AND run_id = ? ORDER BY created_at DESC, rowid DESC",
      )
      .all(runId) as Row[];
    return rows.map(toReceipt);
  }

  markUndone(id: string): AgentReceipt | null {
    this.store.ensureAgentFirstTables();
    return this.store.transaction(() => {
      this.store
        .prepare(
          "UPDATE agent_receipts SET undone_at = ? WHERE workspace_id = :workspace AND id = ? AND undone_at IS NULL",
        )
        .run(nowIso(), id);
      return this.get(id);
    });
  }

  trashEntity<T = unknown>(entityType: string, entityId: string, payload: T): TrashEntry<T> {
    this.store.ensureAgentFirstTables();
    const id = uid("tr");
    const deletedAt = nowIso();
    this.store
      .prepare(
        "INSERT INTO trash_entries (id, workspace_id, entity_type, entity_id, payload_json, deleted_at, restored_at) VALUES (?, :workspace, ?, ?, ?, ?, NULL)",
      )
      .run(id, entityType, entityId, JSON.stringify(payload), deletedAt);
    return {
      id,
      entityType,
      entityId,
      payload,
      deletedAt,
      restoredAt: null,
    };
  }

  getTrash<T = unknown>(trashId: string): TrashEntry<T> | null {
    this.store.ensureAgentFirstTables();
    const row = this.store
      .prepare("SELECT * FROM trash_entries WHERE workspace_id = :workspace AND id = ?")
      .get(trashId) as Row | undefined;
    return row ? toTrash<T>(row) : null;
  }

  listTrash(entityType?: string, limit = 50): TrashEntry[] {
    this.store.ensureAgentFirstTables();
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = (
      entityType !== undefined
        ? this.store
            .prepare(
              "SELECT * FROM trash_entries WHERE workspace_id = :workspace AND entity_type = ? ORDER BY deleted_at DESC, rowid DESC LIMIT ?",
            )
            .all(entityType, n)
        : this.store
            .prepare(
              "SELECT * FROM trash_entries WHERE workspace_id = :workspace ORDER BY deleted_at DESC, rowid DESC LIMIT ?",
            )
            .all(n)
    ) as Row[];
    return rows.map((r) => toTrash(r));
  }

  restoreTrash<T = unknown>(trashId: string): TrashEntry<T> | null {
    this.store.ensureAgentFirstTables();
    return this.store.transaction(() => {
      const now = nowIso();
      const res = this.store
        .prepare(
          "UPDATE trash_entries SET restored_at = ? WHERE workspace_id = :workspace AND id = ? AND restored_at IS NULL",
        )
        .run(now, trashId);
      if (Number(res.changes) === 0) return null;
      return this.getTrash<T>(trashId);
    });
  }
}
