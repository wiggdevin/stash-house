import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { describeFailure, type FrictionReport, type TelemetryQuery, type ToolFailure } from "@stash/schema";
import { getIdentityStore, runInTransaction } from "./store";
import { nowIso } from "./util";

type Query = ReturnType<typeof TelemetryQuery.parse>;
type Run = { id: string; scope: string; door: NonNullable<Query["door"]>; driver: string; model: string; conversationId?: string; startedAt?: string; loop?: { loopId: string; seat: number; round: number } };
type Reason = "finished" | "error" | "cancelled" | "idle" | "ceiling" | "expired" | "server_restart";
type Entry = Run & {
  runId: string; startedAt: string; endedAt: string | null; reason: Reason | null; state: "running" | "finished" | "killed" | "error" | "cancelled";
  unreported: number; at: string; kind: FrictionReport["kind"] | "run" | "tool" | "limit"; feature: string | null;
  what: string | null; idea: string | null; severity: string | null; tool: string | null; durationMs: number | null; error: string | null; code: string | null; status: number | null; friction: number;
};

function addColumns(db: DatabaseSync, table: "telemetry_runs" | "telemetry_events", columns: readonly (readonly [string, string])[]): void {
  runInTransaction(db, () => {
    const cols = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name.toLowerCase()));
    for (const [name, type] of columns) {
      if (cols.has(name.toLowerCase())) continue;
      try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); }
      catch (e) { if (!/duplicate column/i.test(String((e as Error).message))) throw e; }
    }
  });
}
export const addLoopColumns = (db: DatabaseSync): void => addColumns(db, "telemetry_runs", [["loopId", "TEXT"], ["seat", "INTEGER"], ["round", "INTEGER"]]);
/** A failed call's machine code and HTTP status; `error` keeps the readable reason. Rows from before have neither. */
export const addFailureColumns = (db: DatabaseSync): void => addColumns(db, "telemetry_events", [["code", "TEXT"], ["status", "INTEGER"]]);

const ready = new WeakSet<DatabaseSync>();
function database() {
  const db = getIdentityStore().db;
  if (!ready.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS telemetry_runs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, conversationId TEXT, scope TEXT NOT NULL, door TEXT NOT NULL, driver TEXT NOT NULL, model TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT, reason TEXT, state TEXT NOT NULL DEFAULT 'running', failed INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS telemetry_thread ON telemetry_runs(conversationId);
      CREATE TABLE IF NOT EXISTS telemetry_events (id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES telemetry_runs(id) ON DELETE CASCADE, at TEXT NOT NULL, kind TEXT NOT NULL, feature TEXT, what TEXT, idea TEXT, severity TEXT, tool TEXT, durationMs INTEGER, error TEXT);
      CREATE INDEX IF NOT EXISTS telemetry_run ON telemetry_events(runId);`);
    addLoopColumns(db);
    addFailureColumns(db);
    db.prepare("UPDATE telemetry_runs SET endedAt=?, state='killed', reason='server_restart' WHERE endedAt IS NULL AND door IN ('connect-mcp','observer','companion') AND startedAt<?").run(nowIso(), new Date(performance.timeOrigin).toISOString());
    ready.add(db);
  }
  return db;
}

const clean = (s: string, max: number) =>
  /bearer\s|\b(?:sk-|gh[pousr]_|xox[baprs]-)|password|secret|credential|api[ _-]?key|token\s*[:=]|data:|base64|[a-z0-9_+/-]{32,}|:\/\/\S+@|\bprompt\s*[:=]/i
    .test(s.replace(/(?<![a-z0-9_+/-])(?:[crmg]_[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(?![a-z0-9_+/-])/gi, " ")) ? "[redacted]" : s.slice(0, max);

export function telemetry(workspace: string) {
  const snapshots = (field: "conversationId" | "scope", value: string) => new Map(
    database().prepare(`SELECT r.conversationId,r.id,r.state,r.endedAt,r.reason,count(e.id) AS toolCalls,count(e.error) AS toolErrors,
      json_group_array(e.tool ORDER BY e.rowid) FILTER (WHERE e.error IS NOT NULL) AS failedTools
      FROM telemetry_runs r LEFT JOIN telemetry_events e ON e.runId=r.id AND e.kind='tool' AND e.tool!='report_friction'
      WHERE r.rowid IN (SELECT max(rowid) FROM telemetry_runs WHERE workspace=? AND ${field}=? AND conversationId IS NOT NULL GROUP BY conversationId) GROUP BY r.id`).all(workspace, value)
      .map(({ conversationId, failedTools, ...run }) => [conversationId, { ...run, failedTools: JSON.parse(String(failedTools)) as string[] }]),
  );
  return {
    start(run: Run) {
      const db = database();
      runInTransaction(db, () => {
        const door = run.door === "connect-mcp" && run.driver === "observer" ? "observer" : run.door;
        db.prepare("INSERT INTO telemetry_runs(id,workspace,conversationId,scope,door,driver,model,startedAt,loopId,seat,round) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .run(run.id, workspace, run.conversationId ?? null, run.scope.slice(0, 80), door, clean(run.driver, 60), clean(run.model, 60), run.startedAt ?? nowIso(), run.loop?.loopId ?? null, run.loop?.seat ?? null, run.loop?.round ?? null);
        db.prepare("INSERT INTO telemetry_events(id,runId,at,kind) VALUES(?,?,?,'run')").run(run.id, run.id, nowIso());
        db.exec("DELETE FROM telemetry_runs WHERE rowid <= (SELECT rowid FROM telemetry_runs ORDER BY rowid DESC LIMIT 1 OFFSET 2000)");
      });
    },
    finish: (id: string, reason: Reason) => {
      const state = reason === "idle" || reason === "ceiling" || reason === "expired" || reason === "server_restart" ? "killed" : reason;
      database().prepare("UPDATE telemetry_runs SET endedAt=?,state=?,reason=? WHERE workspace=? AND id=? AND endedAt IS NULL").run(nowIso(), state, reason, workspace, id);
    },
    tool(id: string, name: string, ms: number, error?: string | ToolFailure) {
      const db = database(), failed = error === undefined ? null : describeFailure(name, error);
      runInTransaction(db, () => {
        const n = Number(db.prepare("SELECT count(*) AS n FROM telemetry_events WHERE runId=? AND kind IN ('tool','limit')").get(id)!.n);
        if (n === 500) db.prepare("INSERT INTO telemetry_events(id,runId,at,kind,error) SELECT ?,id,?,'limit','Log limit reached' FROM telemetry_runs WHERE workspace=? AND id=? AND endedAt IS NULL").run(randomUUID(), nowIso(), workspace, id);
        else if (n < 500) db.prepare("INSERT INTO telemetry_events(id,runId,at,kind,tool,durationMs,error,code,status) SELECT ?,id,?,'tool',?,?,?,?,? FROM telemetry_runs WHERE workspace=? AND id=? AND endedAt IS NULL").run(randomUUID(), nowIso(), name.slice(0, 64), Math.max(0, Math.round(ms)), failed?.reason ?? null, failed?.code ?? null, failed?.status ?? null, workspace, id);
        if (error !== undefined) db.prepare("UPDATE telemetry_runs SET failed=1 WHERE workspace=? AND id=?").run(workspace, id);
      });
    },
    report(id: string, r: FrictionReport) {
      const db = database();
      return runInTransaction(db, () => {
        if (!db.prepare("UPDATE telemetry_runs SET reports=reports+1 WHERE workspace=? AND id=? AND endedAt IS NULL AND reports<50").run(workspace, id).changes) return null;
        const key = randomUUID();
        db.prepare("INSERT INTO telemetry_events(id,runId,at,kind,feature,what,idea,severity) VALUES(?,?,?,?,?,?,?,?)").run(key, id, nowIso(), r.kind, clean(r.feature, 80), clean(r.what, 600), clean(r.idea, 600), r.severity ?? null);
        return key;
      });
    },
    latest: (conversationId: string) => snapshots("conversationId", conversationId).get(conversationId) ?? null,
    latestByScope: (scope: string) => snapshots("scope", scope),
    list(q: Query) {
      const rows = database().prepare(`SELECT e.*, r.scope,r.door,r.driver,r.model,r.conversationId,r.startedAt,r.endedAt,r.state,r.reason,
        (e.kind='tool' AND e.error IS NOT NULL) AS friction, ((r.failed OR r.state IN ('error','killed')) AND r.reports=0) AS unreported
        FROM telemetry_events e JOIN telemetry_runs r ON e.runId=r.id WHERE r.workspace=? AND e.at>=? AND (? IS NULL OR r.door=?)
        AND (? IS NULL OR e.kind=? OR (?='friction' AND friction) OR (?='unreported' AND e.kind='run' AND unreported)) ORDER BY e.rowid DESC LIMIT ?`)
        .all(workspace, q.since ? new Date(q.since).toISOString() : "", q.door ?? null, q.door ?? null, q.kind ?? null, q.kind ?? null, q.kind ?? null, q.kind ?? null, q.limit) as unknown as Entry[];
      return rows.map((row) => ({ ...row, friction: !!row.friction, unreported: !!row.unreported, ok: row.tool ? row.error === null : null }));
    },
  };
}
