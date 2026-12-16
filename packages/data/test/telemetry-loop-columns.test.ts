/**
 * Spec 2B fix batch 1 (finding 5): the loop columns of telemetry_runs are added once, safely, on a database made with
 * the old schema, even when another connection adds them at the same time.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { addLoopColumns } from "../src/telemetry";

const OLD = `CREATE TABLE telemetry_runs (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, conversationId TEXT, scope TEXT NOT NULL,
  door TEXT NOT NULL, driver TEXT NOT NULL, model TEXT NOT NULL, startedAt TEXT NOT NULL,
  endedAt TEXT, reason TEXT, state TEXT NOT NULL DEFAULT 'running',
  failed INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0)`;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function oldDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-cols-"));
  dirs.push(dir);
  const path = join(dir, "stash.db");
  const db = new DatabaseSync(path);
  db.exec(OLD);
  db.close();
  return path;
}
const columns = (db: DatabaseSync) => (db.prepare("PRAGMA table_info(telemetry_runs)").all() as { name: string }[]).map((c) => c.name);
const insertRun = (db: DatabaseSync) =>
  db.prepare(`INSERT INTO telemetry_runs (id,workspace,scope,door,driver,model,startedAt,loopId,seat,round) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run("r_1", "personal", "canvas:c", "chat", "codex-cli", "gpt-6.3-astra", "2026-12-15T00:00:00.000Z", "l_1", 2, 1);

/** The second connection's view of the table is read; `between` runs right after, as another connection would. */
function racing(db: DatabaseSync, between: () => void, stale = false): DatabaseSync {
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => {
        if (!sql.startsWith("PRAGMA table_info")) return target.prepare(sql);
        const rows = stale ? [] : target.prepare(sql).all();
        between();
        return { all: () => rows };
      };
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

it("adds the columns to an old database once; a second connection adds nothing and the first run row lands", () => {
  const path = oldDb();
  const a = new DatabaseSync(path);
  const b = new DatabaseSync(path);
  try {
    addLoopColumns(a);
    addLoopColumns(b);
    expect(columns(a).filter((c) => ["loopId", "seat", "round"].includes(c))).toEqual(["loopId", "seat", "round"]);
    insertRun(b);
    expect(a.prepare("SELECT loopId, seat, round FROM telemetry_runs").get()).toEqual({ loopId: "l_1", seat: 2, round: 1 });
  } finally {
    a.close();
    b.close();
  }
});

it("the check and the adds hold the write lock: another connection cannot add a column between them", () => {
  const path = oldDb();
  const a = new DatabaseSync(path);
  const b = new DatabaseSync(path);
  let other: string | null = null;
  try {
    a.exec("PRAGMA busy_timeout = 0");
    addLoopColumns(racing(b, () => {
      try {
        a.exec("ALTER TABLE telemetry_runs ADD COLUMN loopId TEXT");
        other = "added";
      } catch (e) {
        other = String((e as Error).message);
      }
    }));
    expect(other).toMatch(/locked|busy/i);
    insertRun(b);
  } finally {
    a.close();
    b.close();
  }
});

it("a column another connection added first is not an error (the loser keeps going and its run row lands)", () => {
  const path = oldDb();
  const a = new DatabaseSync(path);
  const b = new DatabaseSync(path);
  try {
    addLoopColumns(a);
    // b read the table before a's adds landed: every add it tries is a duplicate column.
    expect(() => addLoopColumns(racing(b, () => {}, true))).not.toThrow();
    insertRun(b);
  } finally {
    a.close();
    b.close();
  }
});
