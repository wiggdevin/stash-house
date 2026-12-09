import { fixtureStore } from "./fixture-store";
import { describe, expect, it } from "vitest";
import { MakeStore } from "../src/makes";
import {
  activeRenderJob,
  createRenderJob,
  failRenderJob,
  failStaleRenderJobs,
  finishRenderJob,
  getRenderJob,
  latestRenderJob,
  setRenderProgress,
} from "../src/render-jobs";
import { Store } from "../src/store";

function setup() {
  const store = fixtureStore(":memory:");
  store.registerCanvas("c1","Fixture");
  const make = new MakeStore(store).ensure({ canvasId: "c1", frameId: "f1", makeType: "clip", title: "Clip" });
  return { store, make };
}

describe("render jobs", () => {
  it("moves a job from queued to running to done", () => {
    const { store, make } = setup();
    const job = createRenderJob(store, make.id);
    expect(job).toMatchObject({ makeId: make.id, status: "queued", progress: 0, error: null });
    expect(job.id).toMatch(/^r_[0-9a-f]{32}$/);
    expect(activeRenderJob(store)?.id).toBe(job.id);
    setRenderProgress(store, job.id, 0.6);
    setRenderProgress(store, job.id, 0.4); // never backwards
    expect(getRenderJob(store, job.id)).toMatchObject({ status: "running", progress: 0.6 });
    expect(finishRenderJob(store, job.id)).toMatchObject({ status: "done", progress: 1 });
    setRenderProgress(store, job.id, 0.1);
    failRenderJob(store, job.id, "late");
    expect(getRenderJob(store, job.id)).toMatchObject({ status: "done", progress: 1, error: null });
    expect(activeRenderJob(store)).toBeNull();
  });

  it("keeps errors to one bounded line and finds the newest job per make", () => {
    const { store, make } = setup();
    const a = createRenderJob(store, make.id);
    failRenderJob(store, a.id, "line one\n  line two " + "x".repeat(900));
    const failed = getRenderJob(store, a.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error!.startsWith("line one line two")).toBe(true);
    expect(failed.error!.length).toBe(500);
    const b = createRenderJob(store, make.id);
    expect(latestRenderJob(store, make.id)?.id).toBe(b.id);
    expect(latestRenderJob(store, "m_missing")).toBeNull();
    expect(getRenderJob(store, "r_nope")).toBeNull();
  });

  it("fails stale jobs once, and jobs go with their make", () => {
    const { store, make } = setup();
    const a = createRenderJob(store, make.id);
    setRenderProgress(store, a.id, 0.3);
    createRenderJob(store, make.id);
    expect(failStaleRenderJobs(store)).toBe(2);
    expect(failStaleRenderJobs(store)).toBe(0);
    expect(getRenderJob(store, a.id)).toMatchObject({ status: "failed", error: "the server restarted during the render" });
    store.db.prepare("DELETE FROM makes WHERE id = ?").run(make.id);
    expect(getRenderJob(store, a.id)).toBeNull();
  });
});
