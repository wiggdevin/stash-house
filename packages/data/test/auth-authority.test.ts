import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  SESSION_IDLE_MS, Store, checkSyncGrant, endAgentRun, ensurePersonalOwner, liveAgentRun, mintSyncGrant,
  openIdentityStore, randomAuthToken, readAuthSession, requireCanvasPhase, signInGoogle, startAgentRun,
  takeAgentRunSearch, verifyAgentRun,
} from "../src";
import { IDENTITY_SCHEMA } from "../src/auth-schema";
import { STORE_PHASE_VERSION, TABLES_PHASE_VERSION, WORKSPACE_SCHEMA } from "../src/workspace-schema";
import { fixtureStore, hex32 } from "./fixture-store";

describe("auth, canvas delete, sync grants & agent run authority", () => {
  it("creates one open-mode owner, permanently binds Google, and reuses owner under write lock", () => {
    const store = fixtureStore(":memory:");
    try {
      const open = ensurePersonalOwner(store), token = signInGoogle(store, "fixture-owner", "owner@example.test", "owner@example.test", null);
      expect([ensurePersonalOwner(store), open.workspaceId, signInGoogle(store, "not-owner", "other@example.test", "owner@example.test", null), readAuthSession(store, token)?.userId, signInGoogle(store, "different-subject", "owner@example.test", "owner@example.test", null), store.db.prepare("SELECT count(*) AS n FROM users").get()!.n, store.db.prepare("SELECT count(*) AS n FROM workspace_members WHERE role='owner'").get()!.n])
        .toEqual([open, "personal", null, open.userId, null, 1, 1]);
    } finally { store.close(); }

    const root = dirname(process.env.STASH_DB!); mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "owner-lock-")), path = join(dir, "stash.db"), media = process.env.STASH_STORE_MEDIA;
    process.env.STASH_STORE_MEDIA = join(dir, "store");
    const first = openIdentityStore(path), second = openIdentityStore(path);
    try {
      const owner = ensurePersonalOwner(first); second.db.exec("PRAGMA busy_timeout=0"); first.db.exec("BEGIN IMMEDIATE");
      try { expect(ensurePersonalOwner(second)).toEqual(owner); } finally { first.db.exec("ROLLBACK"); }
    } finally {
      first.db.close(); second.db.close(); rmSync(dir, { recursive: true, force: true });
      if (media === undefined) delete process.env.STASH_STORE_MEDIA; else process.env.STASH_STORE_MEDIA = media;
    }
  });

  it("lists canvases newest first, soft-deletes revoking grants, and enforces grant expiry/membership/job rules", () => {
    const identity = openIdentityStore(":memory:"), db = identity.db, now = Date.now();
    try {
      const owner = ensurePersonalOwner(identity), store = new Store(owner, db);
      const actor = { ...owner, sessionId: null, canvasId: "old", purpose: "browser" as const, jobId: null };
      expect(mintSyncGrant(identity, actor, "open")).toBeNull();
      store.registerCanvas("old", "Old"); db.prepare("UPDATE canvases SET created_at='2026-01-01T00:00:00.000Z' WHERE id='old'").run();
      store.registerCanvas("new", "New");
      expect(store.listCanvasSummaries().map((c) => [c.id, c.title, c.makes])).toEqual([["new", "New", 0], ["old", "Old", 0]]);

      const grant = mintSyncGrant(identity, actor, "open", 1000)!;
      expect([grant.expiresAt, db.prepare("SELECT token_hash FROM sync_grants").get()?.token_hash, checkSyncGrant(identity, grant.token, "open", true, 301000)])
        .toEqual([301000, createHash("sha256").update(grant.token).digest("hex"), null]);
      expect(checkSyncGrant(identity, grant.token, "open", true, 1001)).toMatchObject(actor);
      expect(checkSyncGrant(identity, grant.token, "open", false, 301000)).toMatchObject(actor);

      expect([store.deleteCanvas("old"), store.deleteCanvas("old"), store.deleteCanvas("missing"), store.listCanvases(), checkSyncGrant(identity, grant.token, "open", false, 1003)])
        .toEqual([true, false, false, [{ id: "new", title: "New" }], null]);
      expect(() => store.assertCanvasReference("old")).toThrow();

      store.registerCanvas("one", "One");
      db.prepare("INSERT INTO users(id,created_at) VALUES ('member',?)").run(now);
      db.prepare("INSERT INTO workspace_members VALUES ('personal','member','member','active',?,?)").run(now, now);
      db.prepare("INSERT INTO sessions VALUES ('session','member','member@example.test','synthetic-hash',?,?,?,NULL)").run(now, now, now + 300_000);
      const mActor = { workspaceId: "personal", userId: "member", sessionId: "session", canvasId: "one", purpose: "browser" as const, jobId: null };
      const browser = mintSyncGrant(identity, mActor, "google")!;
      expect(checkSyncGrant(identity, browser.token, "google")).not.toBeNull();
      db.prepare("UPDATE workspace_members SET status='left',updated_at=? WHERE user_id='member'").run(now);
      db.prepare("UPDATE workspace_members SET status='active' WHERE user_id='member'").run();
      expect(checkSyncGrant(identity, browser.token, "google", false)).toBeNull();

      const job = { ...mActor, sessionId: null, purpose: "job" as const, jobId: "job" };
      expect(mintSyncGrant(identity, job, "google")).toBeNull();
      db.prepare("INSERT INTO generation_jobs VALUES ('personal','member','job','in_progress','item','one','{}','now','now')").run();
      expect([mintSyncGrant(identity, { ...job, canvasId: "new" }, "google"), mintSyncGrant(identity, { ...job, userId: owner.userId }, "google")]).toEqual([null, null]);
      const jg = mintSyncGrant(identity, job, "google")!;
      expect(checkSyncGrant(identity, jg.token, "google")).not.toBeNull();
      db.prepare("UPDATE generation_jobs SET status='success' WHERE id='job'").run();
      expect(checkSyncGrant(identity, jg.token, "google", false)).toBeNull();
    } finally { db.close(); }
  });

  it("enforces run authority shape, missing canvas phase, 300s cap, deadlines, search budget, and permanent end", () => {
    const store = openIdentityStore(":memory:"), now = Date.now();
    try {
      const cookie = signInGoogle(store, "fixture", "fixture@example.test", "fixture@example.test", null, now)!, session = readAuthSession(store, cookie, now)!, scope = { workspaceId: "personal", userId: session.userId };
      new Store(scope, store.db).registerCanvas("one", "One");
      const runId = `r_${hex32("c")}`, { token, deadlineAt } = startAgentRun(store, { ...scope, runId, sessionId: session.id, canvasId: "one", tools: ["search_web_references"] }, 1_800_000, now);
      expect([deadlineAt, !!verifyAgentRun(store, runId, token, now + 299_999), liveAgentRun(store, runId, now + 300_000), verifyAgentRun(store, runId, randomAuthToken(), now + 1), store.db.prepare("SELECT last_seen_at FROM sessions WHERE id=?").get(session.id)?.last_seen_at, [0, 1, 2, 3].map(() => takeAgentRunSearch(store, runId, 3, now))])
        .toEqual([now + 300_000, true, null, null, now, [true, true, true, false]]);
      store.db.prepare("UPDATE sessions SET last_seen_at=? WHERE id=?").run(now - SESSION_IDLE_MS, session.id);
      expect(verifyAgentRun(store, runId, token, now)).toBeNull();
      store.db.prepare("UPDATE sessions SET last_seen_at=?,expires_at=? WHERE id=?").run(now, now + 1000, session.id);
      expect(verifyAgentRun(store, runId, token, now + 1000)).toBeNull();
      endAgentRun(store, runId, now + 1);
      expect(verifyAgentRun(store, runId, token, now + 2)).toBeNull();
      expect(() => store.db.prepare("UPDATE agent_runs SET ended_at=NULL WHERE id=?").run(runId)).toThrow(/permanent/);
      store.db.exec("DROP TRIGGER agent_runs_end");
      expect(() => requireCanvasPhase(store)).toThrow(/rebuild from frozen input/);
    } finally { store.db.close(); }

    const dir = mkdtempSync(join(dirname(process.env.STASH_DB!), "missing-canvas-phase-")), path = join(dir, "stash.db");
    try {
      const db = new DatabaseSync(path); db.exec(IDENTITY_SCHEMA + WORKSPACE_SCHEMA);
      for (const v of [TABLES_PHASE_VERSION, STORE_PHASE_VERSION]) db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(v, "fixture", "fixture", "fixture@example.test");
      db.close();
      expect(() => openIdentityStore(path)).toThrow(/apply canvas migration phase/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
