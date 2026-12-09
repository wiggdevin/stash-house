/** Wave 4 identity migration. Additive, idempotent; memberships already means kit contents. */
export const IDENTITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS identities (
  provider TEXT NOT NULL CHECK(provider = 'google'), subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id), email TEXT NOT NULL, verified_at INTEGER NOT NULL,
  PRIMARY KEY(provider, subject)
);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('owner','member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','left')),
  joined_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS workspace_members_by_user ON workspace_members(user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_one_owner ON workspace_members(workspace_id)
  WHERE role = 'owner' AND status = 'active';
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  email TEXT NOT NULL, role TEXT NOT NULL CHECK(role = 'member'),
  inviter_id TEXT NOT NULL REFERENCES users(id), bound_user_id TEXT REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER, revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS invitations_by_email ON invitations(email, expires_at);
CREATE INDEX IF NOT EXISTS invitations_by_workspace ON invitations(workspace_id, expires_at);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), verified_email TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(user_id, expires_at);
`;
