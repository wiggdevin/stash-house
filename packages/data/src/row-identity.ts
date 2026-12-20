import type { Store } from "./store";

/**
 * Row identities (agent_row_identities): which row a kit member, canvas pick or favorite on a key is. Its key (kit,
 * item and part; canvas, item and part; user and item) can hold one row after another, and nothing in the row itself
 * tells them apart: the same role, `ord` and creation time can come back on a new row, and arrival numbers repeat
 * when no change ran in between. So every insert gives the row a new identity (32 random hex characters), a change
 * records the identity of each row it reads, and undo and put-back give a row they write back the identity it had.
 * Undo then acts on a row only while it holds the identity its change recorded (Devin's review of 3955844).
 *
 * The record outlives its row (the next insert on the key replaces it), so an identity is read only for a row that is
 * there. Rows from before identities existed have none until a change reads them (the ensure* functions below).
 */
export type IdentityEntity = "membership" | "pick" | "favorite";

const keysJson = (rowKeys: readonly string[]) => JSON.stringify([...new Set(rowKeys)]);
const idsJson = (ids: Iterable<string>) => JSON.stringify([...new Set(ids)]);
const NEW = "lower(hex(randomblob(16)))";

/** New identities for rows just inserted on these keys (a row put on a key is never the row there before it). */
export function newIdentities(store: Store, entity: IdentityEntity, rowKeys: readonly string[]): void {
  if (!rowKeys.length) return;
  store.ensureAgentFirstTables();
  // `WHERE true` keeps SQLite from reading the upsert's ON CONFLICT as a join constraint of the SELECT.
  store.prepare(
    `INSERT INTO agent_row_identities (workspace_id, entity, row_key, identity) SELECT :workspace, ?, value, ${NEW} FROM json_each(?) WHERE true ` +
    "ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET identity=excluded.identity",
  ).run(entity, keysJson(rowKeys));
}

/** A new identity for the favorite the store's actor just made of this item (row key `userId\0itemId`). */
export function newFavoriteIdentity(store: Store, itemId: string): void {
  store.ensureAgentFirstTables();
  store.prepare(
    `INSERT INTO agent_row_identities (workspace_id, entity, row_key, identity) VALUES (:workspace, 'favorite', :actor || char(0) || ?, ${NEW}) ` +
    "ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET identity=excluded.identity",
  ).run(itemId);
}

/** Gives the row on each key the identity listed for it (undo and put-back writing a recorded row back). */
export function setIdentities(store: Store, entity: IdentityEntity, identities: ReadonlyMap<string, string>): void {
  if (!identities.size) return;
  store.ensureAgentFirstTables();
  store.prepare(
    "INSERT INTO agent_row_identities (workspace_id, entity, row_key, identity) SELECT :workspace, ?, key, value FROM json_each(?) WHERE true " +
    "ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET identity=excluded.identity",
  ).run(entity, JSON.stringify(Object.fromEntries(identities)));
}

/** The identity records on these keys: row key -> identity (only meaningful for a row that is there). */
export function readIdentities(store: Store, entity: IdentityEntity, rowKeys: readonly string[]): Map<string, string> {
  if (!rowKeys.length) return new Map();
  store.ensureAgentFirstTables();
  const rows = store.prepare("SELECT row_key, identity FROM agent_row_identities WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?))")
    .all(entity, keysJson(rowKeys)) as { row_key: string; identity: string }[];
  return new Map(rows.map((r) => [String(r.row_key), String(r.identity)]));
}

/*
 * Identities for rows that have none yet (rows from before identities existed), so a change reading them records
 * one. Each runs one statement; a row that has an identity keeps it.
 */

/** Every pick on these canvases. */
export function ensureCanvasPickIdentities(store: Store, canvasIds: Iterable<string>): void {
  store.ensureAgentFirstTables();
  store.prepare(
    `INSERT OR IGNORE INTO agent_row_identities (workspace_id, entity, row_key, identity) SELECT workspace_id, 'pick', canvas_id || char(0) || item_id || char(0) || part, ${NEW} ` +
    "FROM canvas_picks WHERE workspace_id=:workspace AND canvas_id IN (SELECT value FROM json_each(?))",
  ).run(idsJson(canvasIds));
}

/** Every pick of these items, every kit membership they are the kit or a member of, and every favorite of them. */
export function ensureItemRowIdentities(store: Store, itemIds: Iterable<string>): void {
  store.ensureAgentFirstTables();
  const ids = idsJson(itemIds);
  store.prepare(
    `INSERT OR IGNORE INTO agent_row_identities (workspace_id, entity, row_key, identity) SELECT workspace_id, 'pick', canvas_id || char(0) || item_id || char(0) || part, ${NEW} ` +
    "FROM canvas_picks WHERE workspace_id=:workspace AND item_id IN (SELECT value FROM json_each(?))",
  ).run(ids);
  store.prepare(
    `INSERT OR IGNORE INTO agent_row_identities (workspace_id, entity, row_key, identity) SELECT workspace_id, 'membership', kit_id || char(0) || item_id || char(0) || ifnull(part,''), ${NEW} ` +
    "FROM memberships WHERE workspace_id=:workspace AND (item_id IN (SELECT value FROM json_each(?)) OR kit_id IN (SELECT value FROM json_each(?)))",
  ).run(ids, ids);
  store.prepare(
    `INSERT OR IGNORE INTO agent_row_identities (workspace_id, entity, row_key, identity) SELECT workspace_id, 'favorite', user_id || char(0) || item_id, ${NEW} ` +
    "FROM favorites WHERE workspace_id=:workspace AND item_id IN (SELECT value FROM json_each(?))",
  ).run(ids);
}

/** The kit members and picks on these row keys that are there. */
export function ensureRowIdentities(store: Store, entity: "membership" | "pick", rowKeys: readonly string[]): void {
  if (!rowKeys.length) return;
  store.ensureAgentFirstTables();
  const sql = entity === "pick"
    ? `SELECT workspace_id, 'pick', canvas_id || char(0) || item_id || char(0) || part AS k, ${NEW} FROM canvas_picks WHERE workspace_id=:workspace AND k IN (SELECT value FROM json_each(?))`
    : `SELECT workspace_id, 'membership', kit_id || char(0) || item_id || char(0) || ifnull(part,'') AS k, ${NEW} FROM memberships WHERE workspace_id=:workspace AND k IN (SELECT value FROM json_each(?))`;
  store.prepare(`INSERT OR IGNORE INTO agent_row_identities (workspace_id, entity, row_key, identity) ${sql}`).run(keysJson(rowKeys));
}
