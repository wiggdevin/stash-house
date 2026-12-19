import { randomBytes, randomUUID } from "node:crypto";
import type { StoreScope, WorkspaceMembership } from "@stash/schema";
import { runInTransaction, type IdentityStore } from "./store";
import { ensurePersonalOwnerRow, personalOwnerId, PERSONAL_WORKSPACE_ID } from "./personal-owner";
import { TABLES_PHASE_VERSION } from "./workspace-schema";
import { sha256 } from "./util";

export const SESSION_ABSOLUTE_MS = 12 * 3600_000, SESSION_IDLE_MS = 3600_000;
const INVITE_MS = 48 * 3600_000, tokenShape = /^[a-zA-Z0-9_-]{43}$/;
export { PERSONAL_WORKSPACE_ID } from "./personal-owner";
const normEmail = (e: string) => e.trim().toLowerCase();
export const randomAuthToken = () => randomBytes(32).toString("base64url");
export type AuthSession = Readonly<{ id: string; userId: string; email: string }>;

export const ensurePersonalOwner = (store: IdentityStore, now = Date.now()): StoreScope =>
  Object.freeze({ workspaceId: PERSONAL_WORKSPACE_ID, userId: personalOwnerId(store.db) ?? runInTransaction(store.db, () => ensurePersonalOwnerRow(store.db, now)) });

export const listWorkspaceMemberships = (store: IdentityStore, userId: string): WorkspaceMembership[] =>
  store.db.prepare("SELECT w.id AS workspaceId, w.name, m.role FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN users u ON u.id=m.user_id WHERE m.user_id=? AND m.status='active' AND u.status='active' ORDER BY w.id").all(userId) as WorkspaceMembership[];

export function readAuthSession(store: IdentityStore, token: string | null, now = Date.now()): AuthSession | null {
  if (!token || !tokenShape.test(token)) return null;
  const r = store.db.prepare("UPDATE sessions SET last_seen_at=max(last_seen_at,?) WHERE secret_hash=? AND revoked_at IS NULL AND expires_at>? AND last_seen_at>? AND user_id IN (SELECT id FROM users WHERE status='active') RETURNING id,user_id,verified_email")
    .get(now, sha256(token), now, now - SESSION_IDLE_MS) as { id: string; user_id: string; verified_email: string } | undefined;
  return r ? Object.freeze({ id: r.id, userId: r.user_id, email: r.verified_email }) : null;
}

export const revokeAuthSession = (store: IdentityStore, token: string | null, now = Date.now()): void => {
  if (token && tokenShape.test(token)) store.db.prepare("UPDATE sessions SET revoked_at=? WHERE secret_hash=? AND revoked_at IS NULL").run(now, sha256(token));
};

export function signInGoogle(store: IdentityStore, subject: string, address: string, ownerEmail: string, previousToken: string | null, now = Date.now()): string | null {
  return runInTransaction(store.db, () => {
    const db = store.db, email = normEmail(address);
    const existing = db.prepare("SELECT u.id, u.status FROM identities i JOIN users u ON u.id=i.user_id WHERE i.provider='google' AND i.subject=?").get(subject) as { id: string; status: string } | undefined;
    if (existing && existing.status !== "active") return null;
    const owner = personalOwnerId(db);
    const ownerLinked = owner && db.prepare("SELECT 1 FROM identities WHERE user_id=? AND provider='google'").get(owner);
    const hasMarker = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
    const reserved = hasMarker ? db.prepare("SELECT owner_email FROM schema_migrations WHERE version=?").get(TABLES_PHASE_VERSION)?.owner_email : null;
    const bootstrap = email === normEmail(ownerEmail) && (!reserved || reserved === email) && !ownerLinked &&
      (!existing || existing.id === owner) && (!!owner || !db.prepare("SELECT id FROM workspaces WHERE id=?").get(PERSONAL_WORKSPACE_ID));
    const invited = db.prepare(`SELECT 1 FROM invitations i JOIN workspace_members m ON m.workspace_id=i.workspace_id AND m.user_id=i.inviter_id
      JOIN users u ON u.id=m.user_id WHERE i.email=? AND (i.bound_user_id IS NULL OR i.bound_user_id=?) AND i.expires_at>? AND i.consumed_at IS NULL AND i.revoked_at IS NULL AND m.role='owner' AND m.status='active' AND u.status='active'`)
      .get(email, existing?.id ?? "", now);
    if (!bootstrap && !invited && (!existing || !listWorkspaceMemberships(store, existing.id).length)) return null;

    const userId = existing?.id ?? (bootstrap ? ensurePersonalOwnerRow(db, now) : randomUUID());
    if (!existing) {
      if (!bootstrap) db.prepare("INSERT INTO users(id,created_at) VALUES (?,?)").run(userId, now);
      db.prepare("INSERT INTO identities(provider,subject,user_id,email,verified_at) VALUES ('google',?,?,?,?)").run(subject, userId, email, now);
    } else db.prepare("UPDATE identities SET email=?, verified_at=? WHERE provider='google' AND subject=?").run(email, now, subject);
    db.prepare("UPDATE invitations SET bound_user_id=? WHERE email=? AND bound_user_id IS NULL AND expires_at>? AND consumed_at IS NULL AND revoked_at IS NULL").run(userId, email, now);
    revokeAuthSession(store, previousToken, now);
    const token = randomAuthToken();
    db.prepare("INSERT INTO sessions(id,user_id,verified_email,secret_hash,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?,?)")
      .run(randomUUID(), userId, email, sha256(token), now, now, now + SESSION_ABSOLUTE_MS);
    return token;
  });
}

const activeSession = (s: IdentityStore, a: AuthSession, now: number) =>
  s.db.prepare("SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.user_id=? AND s.verified_email=? AND s.revoked_at IS NULL AND s.expires_at>? AND s.last_seen_at>? AND u.status='active'")
    .get(a.id, a.userId, a.email, now, now - SESSION_IDLE_MS);
const isOwner = (s: IdentityStore, userId: string, workspaceId: string) =>
  s.db.prepare("SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.user_id=? AND m.workspace_id=? AND m.role='owner' AND m.status='active' AND u.status='active'")
    .get(userId, workspaceId);

export const createInvitation = (store: IdentityStore, session: AuthSession, workspaceId: string, address: string, now = Date.now()) =>
  runInTransaction(store.db, () => {
    if (!activeSession(store, session, now) || !isOwner(store, session.userId, workspaceId)) return null;
    const token = randomAuthToken(), id = randomUUID();
    store.db.prepare("INSERT INTO invitations(id,workspace_id,email,role,inviter_id,token_hash,created_at,expires_at) VALUES (?,?,?,'member',?,?,?,?)")
      .run(id, workspaceId, normEmail(address), session.userId, sha256(token), now, now + INVITE_MS);
    return { id, token };
  });

export const revokeInvitation = (store: IdentityStore, session: AuthSession, id: string, now = Date.now()): boolean =>
  runInTransaction(store.db, () => {
    const row = store.db.prepare("SELECT workspace_id FROM invitations WHERE id=?").get(id) as { workspace_id: string } | undefined;
    return !!row && !!activeSession(store, session, now) && !!isOwner(store, session.userId, row.workspace_id) &&
      store.db.prepare("UPDATE invitations SET revoked_at=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL").run(now, id).changes === 1;
  });

export function acceptInvitation(store: IdentityStore, session: AuthSession, token: string, now = Date.now()): boolean {
  if (!tokenShape.test(token)) return false;
  return runInTransaction(store.db, () => {
    if (!activeSession(store, session, now)) return false;
    const inv = store.db.prepare("SELECT id,workspace_id,inviter_id FROM invitations WHERE token_hash=? AND email=? AND bound_user_id=? AND expires_at>? AND consumed_at IS NULL AND revoked_at IS NULL")
      .get(sha256(token), session.email, session.userId, now) as { id: string; workspace_id: string; inviter_id: string } | undefined;
    if (!inv || !isOwner(store, inv.inviter_id, inv.workspace_id)) return false;
    store.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'member',?,?) ON CONFLICT(workspace_id,user_id) DO UPDATE SET status='active', role='member', joined_at=excluded.joined_at, updated_at=excluded.updated_at WHERE workspace_members.status='left' AND workspace_members.role='member'").run(inv.workspace_id, session.userId, now, now);
    if (store.db.prepare("UPDATE invitations SET consumed_at=? WHERE id=? AND consumed_at IS NULL").run(now, inv.id).changes !== 1) throw new Error("invitation already consumed");
    return true;
  });
}

export const leaveWorkspace = (store: IdentityStore, session: AuthSession, workspaceId: string, now = Date.now()): boolean =>
  runInTransaction(store.db, () => !!activeSession(store, session, now) &&
    store.db.prepare("UPDATE workspace_members SET status='left', updated_at=? WHERE workspace_id=? AND user_id=? AND role='member' AND status='active'").run(now, workspaceId, session.userId).changes === 1);

export const isBoundOperator = (store: IdentityStore, userId: string): boolean =>
  personalOwnerId(store.db) === userId && !!store.db.prepare("SELECT 1 FROM identities WHERE provider='google' AND user_id=?").get(userId);

export const removeWorkspaceMember = (store: IdentityStore, session: AuthSession, workspaceId: string, userId: string, now = Date.now()): boolean =>
  runInTransaction(store.db, () => session.userId !== userId && !!activeSession(store, session, now) && !!isOwner(store, session.userId, workspaceId) &&
    store.db.prepare("UPDATE workspace_members SET status='left', updated_at=? WHERE workspace_id=? AND user_id=? AND role='member' AND status='active'").run(now, workspaceId, userId).changes === 1);

export function provisionWorkspace(store: IdentityStore, operatorId: string, id: string, name: string, now = Date.now()): boolean {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || id === PERSONAL_WORKSPACE_ID || !name.trim()) return false;
  return runInTransaction(store.db, () => {
    if (!isBoundOperator(store, operatorId) || store.db.prepare("SELECT 1 FROM workspaces WHERE id=?").get(id)) return false;
    store.db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES (?,?,?)").run(id, name, now);
    store.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'owner',?,?)").run(id, operatorId, now, now);
    return true;
  });
}
