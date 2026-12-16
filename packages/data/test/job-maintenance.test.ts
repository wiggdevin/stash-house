import { fixtureStore } from "./fixture-store";
import { describe, expect, it, vi } from "vitest";
import { recoverOutstandingGeneration } from "../src/job-maintenance";

function insertJob(db: ReturnType<typeof fixtureStore>["db"], workspace: string, user: string, id: string, status: string, json: string) {
  db.prepare("INSERT INTO generation_jobs VALUES (?,?,?,?,?,?,?,?,?)").run(workspace, user, id, status, "u_" + "e".repeat(32), null, json, "2026-12-08", "2026-12-08");
}

describe("recoverOutstandingGeneration (neon-pkg-data-r1-0)", () => {
  it("recovers readable open jobs when another open row no longer parses", () => {
    const store = fixtureStore(":memory:");
    const { workspaceId, userId } = store.scope;
    const good = "g_" + "a".repeat(32);
    const job = { id: good, status: "in_progress", mode: "generate", provider: "mock", model: "fixture", prompt: "synthetic", sources: [], credits: 1,
      itemId: "u_" + "e".repeat(32), canvasId: null, nodeId: null, requestedBy: "user", errorCode: null, createdAt: "2026-12-08", updatedAt: "2026-12-08" };
    insertJob(store.db, workspaceId, userId, "g_" + "b".repeat(32), "in_progress", "{not json");
    insertJob(store.db, workspaceId, userId, "g_" + "c".repeat(32), "initiated", JSON.stringify({ id: "g_" + "c".repeat(32), status: "initiated" }));
    insertJob(store.db, workspaceId, userId, good, "in_progress", JSON.stringify(job));
    const skippedInitiated = "g_" + "c".repeat(32);
    store.db.prepare("INSERT INTO generation_spend (workspace_id, requester_id, job_id, day, provider, credits, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(workspaceId, userId, skippedInitiated, "2026-12-08", "mock", 1, "2026-12-08");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const recovered = recoverOutstandingGeneration(store as never);
    expect(recovered.map((r) => r.job.id)).toEqual([good]);
    const status = (id: string) => (store.db.prepare("SELECT status FROM generation_jobs WHERE id=?").get(id) as { status: string }).status;
    expect(status(good)).toBe("failure");
    // Skipped rows stay open and an initiated one keeps its spend reservation.
    expect(status(skippedInitiated)).toBe("initiated");
    expect(status("g_" + "b".repeat(32))).toBe("in_progress");
    expect(store.db.prepare("SELECT credits FROM generation_spend WHERE job_id=?").get(skippedInitiated)).toEqual({ credits: 1 });
    // Only the count is logged, never row content.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual(["generation recovery skipped 2 unreadable open job row(s)"]);
    warn.mockRestore();
    store.close();
  });
});
