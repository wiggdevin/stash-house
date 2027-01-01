import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const hex32 = () => crypto.randomUUID().replaceAll("-", "");
export const uid = (prefix: string) => `${prefix}_${hex32()}`;
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const nowIso = () => new Date().toISOString();
export const strictWorkspace = () => process.env.STASH_AUTH_MODE === "google";

export type SchemaObject = readonly [type: "table" | "index" | "trigger", name: string, sql: string];
export const normSql = (sql: string) =>
  sql.trim().replace(" IF NOT EXISTS", "").replace(/;$/, "").replace(/\s+/g, " ");

export function schemaObjectsMatch(db: DatabaseSync, objects: readonly SchemaObject[]): boolean {
  const get = db.prepare("SELECT sql FROM sqlite_schema WHERE type=? AND name=?");
  for (const [type, name, sql] of objects) {
    const row = get.get(type, name);
    if (typeof row?.sql !== "string" || normSql(row.sql) !== normSql(sql)) return false;
  }
  return true;
}

export function applySchemaObjects(
  db: DatabaseSync,
  objects: readonly SchemaObject[],
  version: string,
  digest: string,
  label: string,
): void {
  const get = db.prepare("SELECT type, sql FROM sqlite_schema WHERE name=?");
  for (const [type, name, sql] of objects) {
    const row = get.get(name);
    if (row && (row.type !== type || typeof row.sql !== "string" || normSql(row.sql) !== normSql(sql))) {
      throw new Error(`${label} object ${name} exists and differs; refusing`);
    }
  }
  for (const [, , sql] of objects) {
    db.exec(sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) (?!IF NOT EXISTS\b)/, "CREATE $1 IF NOT EXISTS "));
  }
  db.prepare("INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?,?)").run(version, nowIso(), digest, "");
}

export function neighborIndex(ids: readonly string[], id: string, before: string | null, after: string | null, opts: { allowBothNull: boolean; selfMsg: string; missingMsg: (other: string) => string; notAdjMsg: string; emptyMsg?: string }, err: (msg: string) => Error): number {
  if (before === id || after === id) throw err(opts.selfMsg);
  const idx = (other: string) => { const i = ids.indexOf(other); if (i < 0) throw err(opts.missingMsg(other)); return i; };
  if (before !== null) { const at = idx(before) + 1; if (after !== null && idx(after) !== at) throw err(opts.notAdjMsg); return at; }
  if (after !== null) return idx(after);
  if (opts.allowBothNull) return ids.length;
  if (ids.length > 0) throw err(opts.emptyMsg ?? opts.notAdjMsg);
  return 0;
}
