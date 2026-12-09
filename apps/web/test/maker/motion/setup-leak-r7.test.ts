// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Verify R7: a render that fails while it sets up keeps nothing. Before the fix the motion render held its snapshot
 * before the job row existed, and the animatic started its deadline timer and its caller-abort listener before the
 * job row existed; a row insert that failed (the make deleted while the frame read awaited: render_jobs.make_id is a
 * foreign key) left the snapshot, the timer and the listener behind. The held snapshots also had no hard cap that a
 * render answered cleanly: a hold past the cap must refuse with 429, evict nothing and leave no queued job row.
 */
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createCanvasDoc, createFrame, frameChildren, LOCAL, makeFrames, setFrameMake } from "@stash/doc";
import { tempStore } from "../../agent/server/helpers";
import { hasFfmpeg } from "../clip/helpers";

const dir = tempStore("r7-setup-leak");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { getStore, latestRenderJob, MakeStore } = await import("@stash/data");
const { clipGlobals } = await import("@/maker/clip/server/jobs");
const { motionTestHooks, startMotionRender } = await import("@/maker/motion/server/jobs");
const { dropSnapshot, heldCount, holdSnapshot, SNAPSHOT_MAX } = await import("@/maker/motion/server/snapshots");
const { exportAnimatic } = await import("@/maker/storyboard/server/animatic-export");

const ORIGIN = "http://127.0.0.1:5560";
const ms = () => new MakeStore(getStore(fixtureScope("c_r7")));

function motionMake(name: string) {
  const make = ms().ensure({ canvasId: "c_r7", frameId: `f_${name}`, makeType: "motion", title: name });
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", width: 64, height: 36, x: 0, y: 0 }, LOCAL);
  setFrameMake(doc, id, make.id, LOCAL);
  const frame = makeFrames(doc, make.id)[0]!;
  return { make: { ...make, frameId: frame.id }, snap: { frame, children: frameChildren(doc, frame.id) } };
}

afterEach(() => {
  delete motionTestHooks().read;
  delete motionTestHooks().deps;
  vi.useRealTimers();
});

describe.skipIf(!hasFfmpeg)("verify R7: the motion render's setup", () => {
  it("a make deleted while the frame read awaits answers 404 and holds no snapshot", async () => {
    const { make, snap } = motionMake("deleted");
    motionTestHooks().deps = { executablePath: "/fake/chromium" };
    motionTestHooks().read = async () => {
      ms().delete(make.id);
      return snap as never;
    };
    const before = heldCount();
    const err = await startMotionRender(fixtureScope(), make, ORIGIN).catch((e: unknown) => e);
    expect(heldCount()).toBe(before);
    expect(err).toMatchObject({ status: 404 });
    expect(clipGlobals().running.size).toBe(0);
  });

  it("a hold past the cap answers 429, evicts no held snapshot and leaves no queued job", async () => {
    const { make, snap } = motionMake("capped");
    motionTestHooks().deps = { executablePath: "/fake/chromium" };
    motionTestHooks().read = async () => snap as never;
    const tokens: string[] = [];
    while (heldCount() < SNAPSHOT_MAX) tokens.push(holdSnapshot("c_other", `f${tokens.length}`, snap as never));
    try {
      await expect(startMotionRender(fixtureScope(), make, ORIGIN)).rejects.toMatchObject({ status: 429 });
      expect(heldCount()).toBe(SNAPSHOT_MAX);
      expect(latestRenderJob(getStore(fixtureScope()), make.id)).toMatchObject({ status: "failed" });
      expect(clipGlobals().running.size).toBe(0);
    } finally {
      tokens.forEach(dropSnapshot);
    }
  });
});

describe("verify R7: the animatic's setup", () => {
  it("a job row that cannot be created leaves no deadline timer and no caller-abort listener", async () => {
    const make = ms().ensure({ canvasId: "c_r7", frameId: "f_board", makeType: "storyboard", title: "board" });
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0 }, LOCAL);
    setFrameMake(doc, id, make.id, LOCAL);
    const snaps = makeFrames(doc, make.id).map((frame) => ({ frame: { ...frame, width: 64, height: 36 }, children: frameChildren(doc, frame.id) }));
    ms().delete(make.id);
    const ac = new AbortController();
    const add = vi.spyOn(ac.signal, "addEventListener");
    const remove = vi.spyOn(ac.signal, "removeEventListener");
    vi.useFakeTimers();
    const timers = vi.getTimerCount();
    await expect(
      exportAnimatic(fixtureScope(), make, ORIGIN, { read: async () => snaps, signal: ac.signal, executablePath: "/fake/chromium", clip: async () => { throw new Error("never"); } }),
    ).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(timers);
    expect(add.mock.calls.length - remove.mock.calls.length).toBe(0);
    expect(clipGlobals().running.size).toBe(0);
  });
});
