import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FrictionReport, TelemetryQuery } from "@stash/schema";
import { getIdentityStore, runInTransaction } from "./store";

type Query = ReturnType<typeof TelemetryQuery.parse>;
type Run = {
  id: string; scope: string; door: NonNullable<Query["door"]>; driver: string; model: string;
  conversationId?: string; startedAt?: string;
  /** A design loop seat run (Spec 2B): its loop, seat and round. */
  loop?: { loopId: string; seat: number; round: number };
};
type Reason = "finished"|"error"|"cancelled"|"idle"|"ceiling"|"expired"|"server_restart";
type Entry = Run & {
  runId: string; startedAt: string; endedAt: string|null; reason: Reason|null;
  state: "running"|"finished"|"killed"|"error"|"cancelled"; unreported: number;
  at: string; kind: FrictionReport["kind"]|"run"|"tool"|"limit"; feature: string|null;
  what: string|null; idea: string|null; severity: string|null; tool: string|null;
  durationMs: number|null; error: string|null; friction: number;
};

/**
 * Spec 2B: design loop seat runs carry their loop, seat and round. An older database gets the columns once. The check
 * and the adds run in one BEGIN IMMEDIATE, and a column another connection added first is not an error.
 */
export function addLoopColumns(db: DatabaseSync): void {
  runInTransaction(db, () => {
    const cols = new Set((db.prepare("PRAGMA table_info(telemetry_runs)").all() as { name: string }[]).map((c) => c.name.toLowerCase()));
    for (const [name, type] of [["loopId", "TEXT"], ["seat", "INTEGER"], ["round", "INTEGER"]] as const) {
      if (cols.has(name.toLowerCase())) continue;
      try {
        db.exec(`ALTER TABLE telemetry_runs ADD COLUMN ${name} ${type}`);
      } catch (e) {
        if (!/duplicate column/i.test(String((e as Error).message))) throw e;
      }
    }
  });
}

const ready = new WeakSet<DatabaseSync>();
function database() {
  const db = getIdentityStore().db;
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS telemetry_runs (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, conversationId TEXT, scope TEXT NOT NULL,
        door TEXT NOT NULL, driver TEXT NOT NULL, model TEXT NOT NULL, startedAt TEXT NOT NULL,
        endedAt TEXT, reason TEXT, state TEXT NOT NULL DEFAULT 'running',
        failed INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS telemetry_thread ON telemetry_runs(conversationId);
      CREATE TABLE IF NOT EXISTS telemetry_events (
        id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES telemetry_runs(id) ON DELETE CASCADE,
        at TEXT NOT NULL, kind TEXT NOT NULL, feature TEXT, what TEXT, idea TEXT, severity TEXT,
        tool TEXT, durationMs INTEGER, error TEXT
      );
      CREATE INDEX IF NOT EXISTS telemetry_run ON telemetry_events(runId);
    `);
    addLoopColumns(db);
    // Pairings live only in the web process. Route bundles may initialize independently.
    const boot = new Date(performance.timeOrigin).toISOString();
    db.prepare(`UPDATE telemetry_runs SET endedAt=?, state='killed', reason='server_restart'
      WHERE endedAt IS NULL AND door IN ('connect-mcp','observer','companion') AND startedAt<?`).run(now(),boot);
    ready.add(db);
  }
  return db;
}
const now = () => new Date().toISOString();
// Free text is opt-in. Drop entire suspicious fields, including bare Connect tokens.
function clean(s: string, max: number) {
  const inspected = s.replace(/(?<![a-z0-9_+/-])(?:[crmg]_[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(?![a-z0-9_+/-])/gi, " ");
  return /bearer\s|\b(?:sk-|gh[pousr]_|xox[baprs]-)|password|secret|credential|api[ _-]?key|token\s*[:=]|data:|base64|[a-z0-9_+/-]{32,}|:\/\/\S+@|\bprompt\s*[:=]/i.test(inspected)
    ? "[redacted]" : s.slice(0,max);
}
// Never copy arbitrary CLI text, validator input, item titles or prompt fragments into the log.
function safeError(text: string) {
  if (/^this run may (view images|call view_items|make|start|remove) at most \d+ (times|tool calls|generations|nodes)\b/i.test(text))
    return text.split(/[;(]/,1)[0]!.slice(0,80).replace(/(times|tool calls|generations|nodes).*/,"$1");
  if (/this run did not start that job/i.test(text)) return "This run did not start that job";
  if (/palette/i.test(text)) return "Palette selection refused";
  if (/not found/i.test(text)) return "Not found";
  if (/cannot start a generation/i.test(text)) return "Generation requires approval";
  if (/limit|at most|too many/i.test(text)) return "Tool limit reached";
  if (/invalid|argument/i.test(text)) return "Invalid tool input";
  return "Tool failed or refused";
}

export function telemetry(workspace: string) {
  function snapshots(field: "conversationId"|"scope", value: string) {
    // Derive outcomes from retained results, including histories written before these API fields existed.
    const rows = database().prepare(`SELECT r.conversationId,r.id,r.state,r.endedAt,r.reason,
      count(e.id) AS toolCalls, count(e.error) AS toolErrors,
      json_group_array(e.tool ORDER BY e.rowid) FILTER (WHERE e.error IS NOT NULL) AS failedTools
      FROM telemetry_runs r LEFT JOIN telemetry_events e
      ON e.runId=r.id AND e.kind='tool' AND e.tool!='report_friction'
      WHERE r.rowid IN (SELECT max(rowid) FROM telemetry_runs
        WHERE workspace=? AND ${field}=? AND conversationId IS NOT NULL GROUP BY conversationId)
      GROUP BY r.id`).all(workspace,value);
    return new Map(rows.map(({conversationId,failedTools,...run}) =>
      [conversationId,{...run,failedTools:JSON.parse(String(failedTools)) as string[]}]));
  }
  return {
    start(run: Run) {
      const db = database();
      runInTransaction(db, () => {
        const door = run.door === "connect-mcp" && run.driver === "observer" ? "observer" : run.door;
        db.prepare("INSERT INTO telemetry_runs(id,workspace,conversationId,scope,door,driver,model,startedAt,loopId,seat,round) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .run(run.id,workspace,run.conversationId??null,run.scope.slice(0,80),door,clean(run.driver,60),clean(run.model,60),run.startedAt ?? now(),
            run.loop?.loopId ?? null,run.loop?.seat ?? null,run.loop?.round ?? null);
        db.prepare("INSERT INTO telemetry_events(id,runId,at,kind) VALUES(?,?,?,'run')").run(run.id,run.id,now());
        // Keep whole histories together. Each run also has a per-run event ceiling.
        db.exec("DELETE FROM telemetry_runs WHERE rowid <= (SELECT rowid FROM telemetry_runs ORDER BY rowid DESC LIMIT 1 OFFSET 2000)");
      });
    },
    finish(id: string, reason: Reason) {
      const state = reason==="idle" || reason==="ceiling" || reason==="expired" ? "killed" : reason;
      database().prepare("UPDATE telemetry_runs SET endedAt=?,state=?,reason=? WHERE workspace=? AND id=? AND endedAt IS NULL")
        .run(now(),state,reason,workspace,id);
    },
    tool(id: string, name: string, ms: number, error?: string) {
      const db = database();
      runInTransaction(db, () => {
        const row = db.prepare(`SELECT count(*) AS n FROM telemetry_events
          WHERE runId=? AND kind IN ('tool','limit')`).get(id)!;
        if (row.n === 500) {
          db.prepare(`INSERT INTO telemetry_events(id,runId,at,kind,error)
            SELECT ?,id,?,'limit','Log limit reached' FROM telemetry_runs WHERE workspace=? AND id=? AND endedAt IS NULL`)
            .run(randomUUID(),now(),workspace,id);
        } else if (Number(row.n) < 500) {
          db.prepare(`INSERT INTO telemetry_events(id,runId,at,kind,tool,durationMs,error)
            SELECT ?,id,?,'tool',?,?,? FROM telemetry_runs WHERE workspace=? AND id=? AND endedAt IS NULL`)
            .run(randomUUID(),now(),name.slice(0,64),Math.max(0,Math.round(ms)),error===undefined?null:safeError(error),workspace,id);
        }
        if (error!==undefined) db.prepare("UPDATE telemetry_runs SET failed=1 WHERE workspace=? AND id=?").run(workspace,id);
      });
    },
    report(id: string, r: FrictionReport) {
      const db = database();
      return runInTransaction(db, () => {
        const changed = db.prepare("UPDATE telemetry_runs SET reports=reports+1 WHERE workspace=? AND id=? AND endedAt IS NULL AND reports<50")
          .run(workspace,id);
        if (!changed.changes) return null;
        const key = randomUUID();
        db.prepare("INSERT INTO telemetry_events(id,runId,at,kind,feature,what,idea,severity) VALUES(?,?,?,?,?,?,?,?)")
          .run(key,id,now(),r.kind,clean(r.feature,80),clean(r.what,600),clean(r.idea,600),r.severity??null);
        return key;
      });
    },
    latest(conversationId: string) {
      return snapshots("conversationId",conversationId).get(conversationId) ?? null;
    },
    latestByScope(scope: string) {
      return snapshots("scope",scope);
    },
    list(q: Query) {
      const rows = database().prepare(`SELECT e.*, r.scope,r.door,r.driver,r.model,r.conversationId,r.startedAt,r.endedAt,r.state,r.reason,
        (e.kind='tool' AND e.error IS NOT NULL) AS friction, ((r.failed OR r.state IN ('error','killed')) AND r.reports=0) AS unreported
        FROM telemetry_events e JOIN telemetry_runs r ON e.runId=r.id WHERE r.workspace=?
        AND e.at>=? AND (? IS NULL OR r.door=?)
        AND (? IS NULL OR e.kind=? OR (?='friction' AND friction) OR (?='unreported' AND e.kind='run' AND unreported))
        ORDER BY e.rowid DESC LIMIT ?`).all(workspace,q.since?new Date(q.since).toISOString():"",q.door??null,q.door??null,
          q.kind??null,q.kind??null,q.kind??null,q.kind??null,q.limit) as unknown as Entry[];
      return rows.map(row=>({...row,friction:!!row.friction,unreported:!!row.unreported,ok:row.tool ? row.error===null : null}));
    },
  };
}
