import { createHash } from "node:crypto";
import type { StoreScope, WorkspaceRole } from "@stash/schema";
import { randomAuthToken, SESSION_IDLE_MS } from "./auth";
import { liveAgentRun } from "./agent-store";
import { CANVAS_PHASE_VERSION, requireRunAuthorityShape } from "./canvas-schema";
import { runInTransaction, type IdentityStore } from "./store";
import { personalOwnerId } from "./personal-owner";

export type SyncMode = "open" | "google";
export type GrantActor = StoreScope & {
  sessionId: string | null;
  canvasId: string;
  purpose: "browser" | "job" | "run";
  runId?: string | null;
  jobId: string | null;
};
export type CheckedGrant = Readonly<GrantActor & { tokenHash: string; role: WorkspaceRole }>;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const tokenShape = /^[A-Za-z0-9_-]{43}$/;
const idShape = /^[A-Za-z0-9_-]{1,128}$/;

export function requireCanvasPhase(store: IdentityStore): void {
  if (!store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(CANVAS_PHASE_VERSION))
    throw new Error("unmigrated stash.db; apply canvas migration phase");
  requireRunAuthorityShape(store.db);
}

export function hasCanvasDocument(store: IdentityStore, identity: { workspaceId: string; canvasId: string; subdocGuid: string | null }): boolean {
  const { workspaceId, canvasId, subdocGuid } = identity;
  return !!store.db.prepare("SELECT 1 FROM canvases WHERE workspace_id=? AND id=? AND deleted_at IS NULL").get(workspaceId,canvasId)
    && (subdocGuid === null || !!store.db.prepare("SELECT 1 FROM canvas_subdocs WHERE workspace_id=? AND canvas_id=? AND guid=?").get(workspaceId,canvasId,subdocGuid));
}

function liveActor(store: IdentityStore, actor: GrantActor, mode: SyncMode, now: number): WorkspaceRole | null {
  if (!idShape.test(actor.workspaceId) || !idShape.test(actor.canvasId)) return null;
  const db = store.db;
  const member = db.prepare(`SELECT m.role FROM workspace_members m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=? AND m.user_id=? AND m.status='active' AND u.status='active'`).get(actor.workspaceId, actor.userId);
  if (!member || !hasCanvasDocument(store,{...actor,subdocGuid:null})) return null;
  if (mode === "open" && (actor.workspaceId !== "personal" || personalOwnerId(db) !== actor.userId)) return null;
  if (actor.purpose === "run") {
    if (mode!=="google" || !actor.runId || actor.jobId!==null) return null;
    const run=liveAgentRun(store,actor.runId,now);
    if (!run || run.canvasId!==actor.canvasId || run.workspaceId!==actor.workspaceId ||
      run.userId!==actor.userId || run.sessionId!==actor.sessionId || member.role!=="owner") return null;
  } else if (actor.purpose === "browser" && actor.jobId === null && !actor.runId) {
    if (mode === "google") {
      if (!actor.sessionId || !db.prepare(`SELECT 1 FROM sessions WHERE id=? AND user_id=? AND revoked_at IS NULL
        AND expires_at>? AND last_seen_at>?`).get(actor.sessionId,actor.userId,now,now-SESSION_IDLE_MS)) return null;
    } else if (actor.sessionId !== null) return null;
  } else if (actor.purpose === "job" && actor.sessionId === null && actor.jobId && !actor.runId) {
    if (!db.prepare(`SELECT 1 FROM generation_jobs WHERE workspace_id=? AND requester_id=? AND canvas_id=? AND id=?
      AND status IN ('initiated','in_progress')`).get(actor.workspaceId,actor.userId,actor.canvasId,actor.jobId)) return null;
  } else return null;
  return member.role as WorkspaceRole;
}

export function mintSyncGrant(store: IdentityStore, actor: GrantActor, mode: SyncMode, now = Date.now()) {
  requireCanvasPhase(store);
  return runInTransaction(store.db, () => {
    if (!liveActor(store,actor,mode,now)) return null;
    const token = randomAuthToken(), expiresAt = now + 300_000;
    store.db.prepare(`INSERT INTO sync_grants(token_hash,user_id,session_id,workspace_id,canvas_id,purpose,job_id,run_id,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(hash(token),actor.userId,actor.sessionId,actor.workspaceId,actor.canvasId,actor.purpose,actor.jobId,actor.runId??null,now,expiresAt);
    return { token, expiresAt };
  });
}

function readGrant(store: IdentityStore, tokenHash: string, mode: SyncMode, admission: boolean, now: number): CheckedGrant | null {
  try {
    requireCanvasPhase(store);
    const row = store.db.prepare(`SELECT g.workspace_id AS workspaceId,g.user_id AS userId,g.canvas_id AS canvasId,
      g.session_id AS sessionId,g.purpose,g.job_id AS jobId,g.run_id AS runId,m.role
      FROM sync_grants g JOIN workspace_members m ON m.workspace_id=g.workspace_id AND m.user_id=g.user_id
      JOIN users u ON u.id=g.user_id JOIN canvases c ON c.workspace_id=g.workspace_id AND c.id=g.canvas_id
      LEFT JOIN sessions s ON s.id=g.session_id AND s.user_id=g.user_id
      LEFT JOIN generation_jobs j ON j.workspace_id=g.workspace_id AND j.requester_id=g.user_id AND j.canvas_id=g.canvas_id AND j.id=g.job_id
      WHERE g.token_hash=? AND g.revoked_at IS NULL AND (?=0 OR g.expires_at>?)
      AND m.status='active' AND u.status='active' AND c.deleted_at IS NULL
      AND (?='google' OR (g.workspace_id='personal' AND m.role='owner'))
      AND ((g.purpose='browser' AND ((?='open' AND g.session_id IS NULL) OR
        (?='google' AND s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>? AND s.last_seen_at>?)))
        OR (g.purpose='job' AND j.status IN ('initiated','in_progress')) OR g.purpose='run')`)
      .get(tokenHash,Number(admission),now,mode,mode,mode,now,now-SESSION_IDLE_MS) as (GrantActor & {role:WorkspaceRole}) | undefined;
    return row && (row.purpose!=="run" || liveActor(store,row,mode,now)) ? Object.freeze({...row,tokenHash}) : null;
  } catch { return null; }
}

/** Admission never touches a session's idle clock. */
export function checkSyncGrant(store: IdentityStore, token: string, mode: SyncMode, admission = true, now = Date.now()): CheckedGrant | null {
  return tokenShape.test(token) ? readGrant(store,hash(token),mode,admission,now) : null;
}

/** Only a context that was already admitted may skip the five-minute admission expiry. */
export function recheckSyncGrant(store: IdentityStore, actor: CheckedGrant, mode: SyncMode, now = Date.now()): boolean {
  const live = readGrant(store,actor.tokenHash,mode,false,now);
  return !!live && (["workspaceId","userId","canvasId","sessionId","purpose","jobId","runId","role"] as const).every(k=>live[k]===actor[k]);
}
