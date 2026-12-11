import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { AgentStore, ensurePersonalOwner, openIdentityStore, Store } from "../src";
import { GENERATION_APPROVAL_VERSION, verifyGenerationApprovalSchema } from "../src/generation-approval";

it("audit 2 migration: dry-run preserves the old DB and apply/verify keep a legacy approval linked to its job", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "stash-approval-migration-"));
  const path = join(dir, "stash.db");
  const identity = openIdentityStore(":memory:");
  try {
    const scope = ensurePersonalOwner(identity);
    const store = new AgentStore(new Store(scope, identity.db));
    const now = new Date().toISOString();
    const job = store.putJob({
      id: "g_" + "1".repeat(32), itemId: "u_" + "1".repeat(32), approvalKey: "a_" + "1".repeat(32),
      status: "success", mode: "generate", provider: "mock", model: "mock-image-1",
      prompt: "approval migration fixture", sources: [], credits: 1, canvasId: null, nodeId: null,
      requestedBy: "user", errorCode: null, createdAt: now, updatedAt: now,
    });
    identity.db.exec("DROP INDEX generation_jobs_approval");
    identity.db.prepare("DELETE FROM schema_migrations WHERE version=?").run(GENERATION_APPROVAL_VERSION);
    await backup(identity.db, path);

    const cli = fileURLToPath(new URL("../../../tools/workspaces/migrate.mjs", import.meta.url));
    const run = (flag: string, status: string) => {
      const result = spawnSync(process.execPath, [cli, "--data", dir, "--phase", "generation-approval", flag], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ phase: "generation-approval", status });
    };
    const before = readFileSync(path);
    run("--dry-run", "dry-run");
    expect(readFileSync(path)).toEqual(before);
    run("--apply", "applied");
    const applied = readFileSync(path);
    run("--verify", "verified");
    run("--apply", "already-applied");
    expect(readFileSync(path)).toEqual(applied);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      verifyGenerationApprovalSchema(db);
      expect(JSON.parse(String(db.prepare("SELECT json FROM generation_jobs WHERE id=?").get(job.id)?.json))).toEqual(job);
    } finally {
      db.close();
    }
  } finally {
    identity.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
