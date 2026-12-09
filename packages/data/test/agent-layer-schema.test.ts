import { fixtureStore } from "./fixture-store";
/** The agent-layer tables exist, and creating them twice (a running server's open database) changes nothing. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_LAYER_SCHEMA, Store } from "../src/store";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("agent layer schema", () => {
  it("creates its tables idempotently and keeps existing rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-agent-schema-"));
    dirs.push(dir);
    const path = join(dir, "stash.db");
    const a = fixtureStore(path);
    const board = a.createBoard({ title: "Keep me" });
    a.db.prepare("INSERT INTO favorites (workspace_id, user_id, item_id, created_at) VALUES (?, ?, 'x', '2026-12-07')").run(a.scope.workspaceId,a.scope.userId);
    a.db.exec(AGENT_LAYER_SCHEMA);
    a.close();
    const b = fixtureStore(path);
    const tables = (b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["favorites", "agent_conversations", "agent_messages", "generation_jobs", "generation_spend"]) expect(tables).toContain(t);
    expect(b.getBoard(board.id)?.title).toBe("Keep me");
    expect(b.db.prepare("SELECT count(*) AS n FROM favorites").get()).toEqual({ n: 1 });
    b.close();
  });
});
