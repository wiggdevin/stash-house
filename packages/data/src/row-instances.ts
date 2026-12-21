import type { Store } from "./store";

/**
 * Row instances: which row a board, item, save, kit member, canvas pick, toolbar config or favorite is, and which
 * order change last placed a board, save, kit member or pick (Devin's review of 19e6b47: undo compares which row
 * instance and which order change, never keys or values that can match by chance).
 *
 * - `agent_row_identities` holds, for each row there, its `identity` (32 random hex characters) and for ordered rows
 *   `placed_by` (the same form). Triggers on the row tables (agent-first-schema.ts) give every inserted row a new
 *   identity and `placed_by`, give a row a new `placed_by` whenever a write changes its place (order key, `ord`,
 *   board or parent), and drop the record with the row. Whoever writes the row, the store, a tool, a test or SQL by
 *   hand, the record follows.
 * - `agent_row_positions` logs where each save, kit member and pick sits: its identity, `placed_by` and order key
 *   after every write that adds, moves or removes it, under the workspace's change counter (agent_change_seq) at the
 *   write; the last write under one number wins. A change takes its number before it writes, so the entries numbered
 *   below it are the rows as they were right before it (readLastPlaces): undo puts rows back among those.
 * - Undo writes in quiet mode (`quietly`): a row it re-keys only to keep its place among others keeps its `placed_by`,
 *   and a row it puts back takes the identity and `placed_by` it recorded (setInstances), never new ones.
 *
 * Rows stored before the triggers (older stores) have no record until a change reads them: ensureInstances gives
 * them one, and logs them, before the change takes its number.
 */
export type InstanceEntity = "board" | "item" | "save" | "membership" | "pick" | "chrome" | "favorite";
/** The ordered rows whose places are logged and placed by undo. */
export type PlacedEntity = "save" | "membership" | "pick";

interface EntitySql { table: string; key: (t: string) => string; placed: boolean; logged: boolean; place: string[]; group?: string }
export const INSTANCE_ENTITIES: Record<InstanceEntity, EntitySql> = {
  board: { table: "boards", key: (t) => `${t}.id`, placed: true, logged: false, place: ["ord", "parent_id"] },
  item: { table: "items", key: (t) => `${t}.id`, placed: false, logged: false, place: [] },
  save: { table: "saves", key: (t) => `${t}.id`, placed: true, logged: true, place: ["ord", "board_id"], group: "board_id" },
  membership: { table: "memberships", key: (t) => `${t}.kit_id || char(0) || ${t}.item_id || char(0) || ifnull(${t}.part,'')`, placed: true, logged: true, place: ["ord"], group: "kit_id" },
  pick: { table: "canvas_picks", key: (t) => `${t}.canvas_id || char(0) || ${t}.item_id || char(0) || ${t}.part`, placed: true, logged: true, place: ["ord"], group: "canvas_id" },
  chrome: { table: "chrome_configs", key: (t) => `${t}.scope_key`, placed: false, logged: false, place: [] },
  favorite: { table: "favorites", key: (t) => `${t}.user_id || char(0) || ${t}.item_id`, placed: false, logged: false, place: [] },
};
export const NEW_ID = "lower(hex(randomblob(16)))";
const seqOf = (ws: string) => `COALESCE((SELECT n FROM agent_change_seq WHERE workspace_id=${ws}), 0)`;
const quiet = (ws: string) => `EXISTS (SELECT 1 FROM agent_quiet_writes WHERE workspace_id=${ws})`;

/**
 * The triggers that keep agent_row_identities and agent_row_positions (DDL, run by ensureAgentFirstTables). Named
 * with a version, so a later change to them adds triggers under new names rather than leaving old ones in place.
 */
export function instanceTriggers(hasTable: (name: string) => boolean): string {
  const out: string[] = [];
  for (const [entity, e] of Object.entries(INSTANCE_ENTITIES) as [InstanceEntity, EntitySql][]) {
    if (!hasTable(e.table)) continue;
    const name = `agent_instance_v1_${e.table}`, name2 = `agent_instance_v2_${e.table}`, where = (r: string) => `workspace_id=${r}.workspace_id AND entity='${entity}' AND row_key=${e.key(r)}`;
    const log = (r: string) => (e.logged
      ? `INSERT OR REPLACE INTO agent_row_positions (workspace_id, entity, row_key, seq, identity, placed_by, group_key, order_key) SELECT workspace_id, entity, row_key, ${seqOf(`${r}.workspace_id`)}, identity, placed_by, ${r}.${e.group}, ${r}.ord FROM agent_row_identities WHERE ${where(r)};`
      : "");
    // A new row is a new instance, also on a key or id used before; in quiet mode (undo putting a recorded row back)
    // the record undo wrote for it first is kept.
    out.push(`CREATE TRIGGER IF NOT EXISTS ${name}_in AFTER INSERT ON ${e.table} BEGIN
  DELETE FROM agent_row_identities WHERE ${where("NEW")} AND NOT ${quiet("NEW.workspace_id")};
  INSERT OR IGNORE INTO agent_row_identities (workspace_id, entity, row_key, identity, placed_by) VALUES (NEW.workspace_id, '${entity}', ${e.key("NEW")}, ${NEW_ID}, ${e.placed ? NEW_ID : "NULL"});
  ${log("NEW")}
END;`);
    if (e.placed) {
      out.push(`CREATE TRIGGER IF NOT EXISTS ${name}_move AFTER UPDATE OF ${e.place.join(", ")} ON ${e.table} WHEN ${e.place.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")} BEGIN
  UPDATE agent_row_identities SET placed_by=${NEW_ID} WHERE ${where("NEW")} AND NOT ${quiet("NEW.workspace_id")};
  ${log("NEW")}
END;`);
    }
    // A removal is logged under the current change number. Before the workspace's first change (number 0) no change
    // can ever read the row (every change reads entries numbered below its own, from 1), so its entry is dropped
    // instead of kept as a removal record (review of a50beea, W1). Version 2: drops the version 1 trigger, which kept
    // one record for every row removed at number 0.
    out.push(`DROP TRIGGER IF EXISTS ${name}_out;
CREATE TRIGGER IF NOT EXISTS ${name2}_out AFTER DELETE ON ${e.table} BEGIN
  DELETE FROM agent_row_identities WHERE ${where("OLD")};
  ${e.logged ? `DELETE FROM agent_row_positions WHERE ${where("OLD")} AND seq=0 AND ${seqOf("OLD.workspace_id")}=0;
  INSERT OR REPLACE INTO agent_row_positions (workspace_id, entity, row_key, seq, identity, placed_by, group_key, order_key) SELECT OLD.workspace_id, '${entity}', ${e.key("OLD")}, ${seqOf("OLD.workspace_id")}, NULL, NULL, OLD.${e.group}, NULL WHERE ${seqOf("OLD.workspace_id")}>0;` : ""}
END;`);
  }
  return out.join("\n");
}

/** A row's identity and, for an ordered row, the order change that placed it (absent: no record, an older row). */
export interface Instance { identity?: string; placedBy?: string }
/** The SQL that reads rows of one table (as `t`) with their instance record (as `identity`, `placed_by`). */
export const withInstances = (entity: InstanceEntity, columns = "t.*"): string => {
  const e = INSTANCE_ENTITIES[entity];
  return `SELECT ${columns}, i.identity AS identity, i.placed_by AS placed_by FROM ${e.table} t LEFT JOIN agent_row_identities i ON i.workspace_id=t.workspace_id AND i.entity='${entity}' AND i.row_key=${e.key("t")}`;
};
/** A read row's instance fields as a snapshot carries them. */
export const instanceOf = (r: Record<string, unknown>, placed: boolean): Instance => ({
  ...(r.identity == null ? {} : { identity: String(r.identity) }),
  ...(placed && r.placed_by != null ? { placedBy: String(r.placed_by) } : {}),
});

/**
 * Gives every row of the workspace that has no instance record (a row stored before the triggers, or an ordered row
 * recorded by 1825ed0 to 19e6b47 with an identity alone) its record, and logs where each ordered one sits. Run before
 * a change takes its number, so the log entries are numbered below it. One statement per table and step; rows that
 * have a full record are left alone.
 */
export function ensureInstances(store: Store): void {
  store.ensureAgentFirstTables();
  for (const [entity, e] of Object.entries(INSTANCE_ENTITIES) as [InstanceEntity, EntitySql][]) {
    const missing = `SELECT ${e.key("t")} AS k FROM ${e.table} t WHERE t.workspace_id=:workspace AND NOT EXISTS (SELECT 1 FROM agent_row_identities i WHERE i.workspace_id=t.workspace_id AND i.entity='${entity}' AND i.row_key=${e.key("t")}${e.placed ? " AND i.placed_by IS NOT NULL" : ""})`;
    const keys = (store.prepare(missing).all() as { k: string }[]).map((r) => String(r.k));
    if (!keys.length) continue;
    const json = JSON.stringify(keys);
    // `WHERE true` keeps SQLite from reading the upsert's ON CONFLICT as a join constraint of the SELECT.
    store.prepare(
      `INSERT INTO agent_row_identities (workspace_id, entity, row_key, identity, placed_by) SELECT :workspace, '${entity}', value, ${NEW_ID}, ${e.placed ? NEW_ID : "NULL"} FROM json_each(?) WHERE true ` +
      `ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET placed_by=${e.placed ? NEW_ID : "NULL"}`,
    ).run(json);
    if (e.logged) logPlacements(store, entity as PlacedEntity, keys);
  }
}

/** Gives the row on each key the identity and `placed_by` listed for it (undo and put-back writing a recorded row back). */
export function setInstances(store: Store, entity: InstanceEntity, rows: ReadonlyMap<string, Instance>): void {
  const known = [...rows].filter(([, r]) => r.identity !== undefined);
  if (!known.length) return;
  store.ensureAgentFirstTables();
  const placed = INSTANCE_ENTITIES[entity].placed;
  store.prepare(
    "INSERT INTO agent_row_identities (workspace_id, entity, row_key, identity, placed_by) SELECT :workspace, ?, value->>0, value->>1, value->>2 FROM json_each(?) WHERE true " +
    "ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET identity=excluded.identity, placed_by=coalesce(excluded.placed_by, placed_by)",
  ).run(entity, JSON.stringify(known.map(([k, r]) => [k, r.identity, placed ? r.placedBy ?? null : null])));
}

/** Logs where these rows sit now (or that they are gone), under the workspace's current change number. */
export function logPlacements(store: Store, entity: PlacedEntity, rowKeys: readonly string[]): void {
  if (!rowKeys.length) return;
  store.ensureAgentFirstTables();
  const e = INSTANCE_ENTITIES[entity], json = JSON.stringify([...new Set(rowKeys)]);
  store.prepare(
    `INSERT OR REPLACE INTO agent_row_positions (workspace_id, entity, row_key, seq, identity, placed_by, group_key, order_key) ` +
    `SELECT :workspace, '${entity}', k.value, ${seqOf(":workspace")}, i.identity, i.placed_by, t.${e.group}, t.ord FROM json_each(?) k ` +
    `LEFT JOIN ${e.table} t ON t.workspace_id=:workspace AND ${e.key("t")}=k.value ` +
    `LEFT JOIN agent_row_identities i ON i.workspace_id=:workspace AND i.entity='${entity}' AND i.row_key=k.value`,
  ).run(json);
}

/**
 * The position-log reads below take their rows from the JSON list of keys: `CROSS JOIN` makes that list the outer loop
 * (SQLite never reorders a CROSS JOIN), so each key is one primary-key lookup on agent_row_positions. With a plain JOIN
 * the planner scanned every entry of the workspace and entity and, for each, the whole key list: undoing one move on a
 * board of 10,000 saves took about 17 s inside the write transaction (review of a50beea, B3). Exported for the
 * query-plan test.
 */
export const LAST_PLACES_SQL =
  "SELECT p.row_key, p.order_key, (SELECT min(n.seq) FROM agent_row_positions n WHERE n.workspace_id=:workspace AND n.entity=p.entity AND n.row_key=p.row_key AND n.seq>p.seq) AS next_seq " +
  "FROM json_each(?) k CROSS JOIN agent_row_positions p ON p.workspace_id=:workspace AND p.entity=? AND p.row_key=k.value->>0 " +
  "AND p.seq=(SELECT max(q.seq) FROM agent_row_positions q WHERE q.workspace_id=:workspace AND q.entity=p.entity AND q.row_key=p.row_key AND q.seq<? AND q.identity=k.value->>1 AND q.group_key=k.value->>2)";
export const STATES_AT_SQL =
  "SELECT p.row_key, p.identity, p.placed_by, p.group_key, p.order_key FROM json_each(?) k CROSS JOIN agent_row_positions p ON p.workspace_id=:workspace AND p.entity=? AND p.row_key=k.value " +
  "AND p.seq=(SELECT max(q.seq) FROM agent_row_positions q WHERE q.workspace_id=:workspace AND q.entity=p.entity AND q.row_key=p.row_key AND q.seq<=?)";

/**
 * Where each of these rows, as the instance it is now (its identity), last sat in its group (`group`: its board, kit or
 * canvas) before the change numbered `before`: its order key in its last log entry numbered below it with that
 * identity in that group, and `at`, the last change number whose state that entry still gives: `before - 1` while the
 * row stayed, or the number right before the change that next took it away (removed it, moved it to another group or
 * replaced it), when that came before `before`. A row absent from the result was not there as this instance before
 * the change (it was added, moved in, or removed and added again, since). A row removed by an earlier change and put
 * back by its undo is the same instance, so it reads where it sat before that removal, as of right before it.
 */
export function readLastPlaces(store: Store, entity: PlacedEntity, rows: readonly { rowKey: string; identity: string | null; group: string }[], before: number): Map<string, { key: string | number; at: number }> {
  const out = new Map<string, { key: string | number; at: number }>(), known = rows.filter((r) => r.identity !== null);
  if (!known.length) return out;
  store.ensureAgentFirstTables();
  const found = store.prepare(LAST_PLACES_SQL).all(JSON.stringify(known.map((r) => [r.rowKey, r.identity, r.group])), entity, before) as Record<string, unknown>[];
  for (const r of found) {
    if (r.order_key === null || r.order_key === undefined) continue;
    const next = r.next_seq === null || r.next_seq === undefined ? null : Number(r.next_seq);
    out.set(String(r.row_key), { key: r.order_key as string | number, at: next === null || next >= before ? before - 1 : next - 1 });
  }
  return out;
}

/** What the log says about each of these rows as of the end of the change numbered `at`: its last entry numbered `at` or below. */
export function readStatesAt(store: Store, entity: PlacedEntity, rowKeys: readonly string[], at: number): Map<string, { identity: string | null; placedBy: string | null; group: string | null; key: string | number | null }> {
  const out = new Map<string, { identity: string | null; placedBy: string | null; group: string | null; key: string | number | null }>();
  if (!rowKeys.length) return out;
  store.ensureAgentFirstTables();
  const found = store.prepare(STATES_AT_SQL).all(JSON.stringify([...new Set(rowKeys)]), entity, at) as Record<string, unknown>[];
  const opt = (v: unknown) => (v === null || v === undefined ? null : String(v));
  for (const r of found) out.set(String(r.row_key), { identity: opt(r.identity), placedBy: opt(r.placed_by), group: opt(r.group_key), key: r.order_key === null || r.order_key === undefined ? null : (r.order_key as string | number) });
  return out;
}

/**
 * Runs undo's writes in quiet mode: a write that moves a row keeps its `placed_by`, and an inserted row keeps the record
 * written for it beforehand (setInstances). The rows' places are still logged. Nested calls are counted.
 */
export function quietly<T>(store: Store, fn: () => T): T {
  store.ensureAgentFirstTables();
  store.prepare("INSERT INTO agent_quiet_writes (workspace_id, depth) VALUES (:workspace, 1) ON CONFLICT(workspace_id) DO UPDATE SET depth=depth+1").run();
  try { return fn(); } finally {
    store.prepare("UPDATE agent_quiet_writes SET depth=depth-1 WHERE workspace_id=:workspace").run();
    store.prepare("DELETE FROM agent_quiet_writes WHERE workspace_id=:workspace AND depth<=0").run();
  }
}
