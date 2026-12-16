// @vitest-environment node
/**
 * Audit 2026-12-15 (instrumentation.ts:15): open-mode startup fails render_jobs rows that an earlier process left
 * queued or running, so `tools/switch/live.mjs switch` no longer counts them as open jobs and rolls back. Finished
 * render rows and generation jobs are left as they are.
 */
import type { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";

const { MakeStore, createRenderJob, failRenderJob, finishRenderJob, getIdentityStore, getRenderJob, getStore, setRenderProgress } = await import("@stash/data");

it("open-mode startup fails abandoned queued and running renders; finished renders and generation jobs are untouched", async () => {
  expect(process.env.STASH_AUTH_MODE).toBe("open");
  const scope = fixtureScope("startup-renders");
  const store = getStore(scope);
  const make = new MakeStore(store).ensure({ canvasId: "startup-renders", frameId: "frame", makeType: "clip", title: "Startup" });
  const queued = createRenderJob(store, make.id);
  const running = createRenderJob(store, make.id);
  setRenderProgress(store, running.id, 0.4);
  const done = finishRenderJob(store, createRenderJob(store, make.id).id)!;
  const failed = failRenderJob(store, createRenderJob(store, make.id).id, "ffmpeg exited 1")!;
  expect(getRenderJob(store, running.id)?.status).toBe("running");
  // A finished generation job: open-mode generation recovery reads only open ones, and render recovery none.
  const db = getIdentityStore().db;
  const at = new Date(0).toISOString();
  db.prepare("INSERT INTO generation_jobs (workspace_id,requester_id,id,status,item_id,canvas_id,json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(scope.workspaceId, scope.userId, "g_done", "success", "item-1", null, "{\"kept\":true}", at, at);
  const generationBefore = db.prepare("SELECT * FROM generation_jobs ORDER BY rowid").all();

  vi.stubEnv("NEXT_RUNTIME", "nodejs"); vi.stubEnv("NEXT_PHASE", undefined);
  const key = Symbol.for("stash.agent.startup"), global = globalThis as Record<symbol, unknown>;
  delete global[key];
  const events = ["exit", "SIGTERM", "SIGINT"] as const;
  const emitter = process as unknown as EventEmitter;
  const before = events.map((e) => new Set(emitter.listeners(e)));
  try {
    await (await import("@/instrumentation")).register();
  } finally {
    for (const [i, e] of events.entries()) for (const fn of emitter.listeners(e)) if (!before[i]!.has(fn)) emitter.removeListener(e, fn as () => void);
    delete global[key];
    vi.unstubAllEnvs();
  }

  expect(getRenderJob(store, queued.id)).toMatchObject({ status: "failed", error: "the server restarted during the render" });
  expect(getRenderJob(store, running.id)).toMatchObject({ status: "failed", error: "the server restarted during the render" });
  expect(getRenderJob(store, done.id)).toEqual(done);
  expect(getRenderJob(store, failed.id)).toEqual(failed);
  expect(db.prepare("SELECT count(*) n FROM render_jobs WHERE status IN ('queued','running')").get()?.n).toBe(0);
  expect(db.prepare("SELECT * FROM generation_jobs ORDER BY rowid").all()).toEqual(generationBefore);
});
