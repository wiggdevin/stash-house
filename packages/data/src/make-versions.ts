/**
 * Site versions (`make_versions` table, Maker-D): one row per build, edit or restore. A version and the rev bump are
 * written in ONE transaction (commitMakeVersion), so a rev never exists without its row. The files of the rev are
 * written before the commit by the caller; the row's json is the caller's version record (SiteVersionSchema for sites).
 */
import { MakeSchema, type Make, type MadeFrom } from "@stash/schema";
import { MakeRevConflict, MakeStore } from "./makes";
import type { Store } from "./store";

type Row = Record<string, unknown>;

export interface MakeVersionRow {
  rev: number;
  kind: string;
  createdAt: string;
  json: unknown;
}

const toRow = (r: Row): MakeVersionRow => ({ rev: Number(r.rev), kind: String(r.kind), createdAt: String(r.created_at), json: JSON.parse(String(r.json)) });

export function addMakeVersion(store: Store, makeId: string, rev: number, kind: string, json: unknown): void {
  store
    .prepare("INSERT INTO make_versions (workspace_id, created_by, make_id, rev, kind, json, created_at) VALUES (:workspace, :actor, ?,?,?,?,?)")
    .run(makeId, rev, kind, JSON.stringify(json), new Date().toISOString());
}

/** Newest first. */
export function listMakeVersions(store: Store, makeId: string, limit = 200, options: { skipInvalidJson?: boolean } = {}): MakeVersionRow[] {
  const rows = store.prepare("SELECT * FROM make_versions WHERE workspace_id = :workspace AND make_id = ? ORDER BY rev DESC LIMIT ?").all(makeId, limit) as Row[];
  return rows.flatMap(row => {
    try { return [toRow(row)]; }
    catch (e) {
      if (options.skipInvalidJson && e instanceof SyntaxError) return [];
      throw e;
    }
  });
}

export function getMakeVersion(store: Store, makeId: string, rev: number): MakeVersionRow | null {
  const r = store.prepare("SELECT * FROM make_versions WHERE workspace_id = :workspace AND make_id = ? AND rev = ?").get(makeId, rev) as Row | undefined;
  return r ? toRow(r) : null;
}

/**
 * Bump the make's rev by one and add its version row, in one transaction. Refuses (MakeRevConflict) when the stored
 * rev is not `expectRev`. `patch` may replace the spec (builds) and madeFrom (sources of the new rev).
 */
export function commitMakeVersion(
  store: Store,
  input: { makeId: string; expectRev: number; kind: string; json: (rev: number) => unknown; patch?: { spec?: Make["spec"]; madeFrom?: MadeFrom[] } },
): Make {
  return store.transaction(() => {
    const cur = new MakeStore(store).get(input.makeId);
    if (!cur) throw new Error(`make ${input.makeId} not found`);
    if (cur.rev !== input.expectRev) throw new MakeRevConflict(cur.rev);
    const now = new Date().toISOString();
    for (const source of input.patch?.madeFrom ?? []) store.assertItemReference(source.itemId);
    const next = MakeSchema.parse({ ...cur, ...input.patch, rev: cur.rev + 1, updatedAt: now });
    store.prepare("UPDATE makes SET rev = ?, json = ?, updated_at = ? WHERE workspace_id = :workspace AND id = ?").run(
      next.rev,
      JSON.stringify({ outputs: next.outputs, madeFrom: next.madeFrom, spec: next.spec }),
      now,
      input.makeId,
    );
    store.prepare("INSERT INTO make_versions (workspace_id, created_by, make_id, rev, kind, json, created_at) VALUES (:workspace, :actor, ?,?,?,?,?)").run(
      input.makeId,
      next.rev,
      input.kind,
      JSON.stringify(input.json(next.rev)),
      now,
    );
    return next;
  });
}
