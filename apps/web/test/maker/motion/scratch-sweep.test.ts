// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * 3z W6: the first render route of a process fails the jobs a dead process left and also removes the scratch files
 * those renders left (motion frame folders, temp MP4s) under the makes home. A finished MP4 stays; nothing is removed
 * while a render of this process is running.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("motion-scratch");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { createRenderJob, getStore, makesHome, MakeStore } = await import("@stash/data");
const { clipGlobals, sweepStaleJobs } = await import("@/maker/clip/server/jobs");

function leftovers(makeId: string) {
  const m = join(makesHome(), makeId);
  mkdirSync(join(m, "motion/.frames-aaaaaaaaaaaa"), { recursive: true });
  writeFileSync(join(m, "motion/.frames-aaaaaaaaaaaa/00001.png"), "x");
  writeFileSync(join(m, "motion/.render-aaaaaaaaaaaa.tmp.mp4"), "x");
  writeFileSync(join(m, "motion/motion-f00d-aaaaaaaaaaaa.mp4"), "x");
  mkdirSync(join(m, "clip"), { recursive: true });
  writeFileSync(join(m, "clip/.render-bbbbbbbbbbbb.tmp.mp4"), "x");
  writeFileSync(join(m, "clip/clip-r1-bbbbbbbbbbbb.mp4"), "x");
  mkdirSync(join(m, "animatic"), { recursive: true });
  writeFileSync(join(m, "animatic/.shot-cccccccccccc-3.png"), "x");
  writeFileSync(join(m, "animatic/.render-cccccccccccc.tmp.mp4"), "x");
  writeFileSync(join(m, "animatic/animatic-2026-12-08T10-00-00-000Z.mp4"), "x");
  return m;
}

describe("3z W6: crash recovery removes render scratch", () => {
  it("removes the frame folders and temp MP4s a dead process left, keeps finished MP4s (3z W6)", () => {
    const store = getStore(fixtureScope("c_w6"));
    const make = new MakeStore(store).ensure({ canvasId: "c_w6", frameId: "f_w6", makeType: "motion", title: "Promo" });
    createRenderJob(store, make.id);
    const m = leftovers(make.id);
    const g = clipGlobals();
    g.swept = false;
    sweepStaleJobs(fixtureScope());
    expect(existsSync(join(m, "motion/.frames-aaaaaaaaaaaa"))).toBe(false);
    expect(existsSync(join(m, "motion/.render-aaaaaaaaaaaa.tmp.mp4"))).toBe(false);
    expect(existsSync(join(m, "clip/.render-bbbbbbbbbbbb.tmp.mp4"))).toBe(false);
    expect(existsSync(join(m, "motion/motion-f00d-aaaaaaaaaaaa.mp4"))).toBe(true);
    expect(existsSync(join(m, "clip/clip-r1-bbbbbbbbbbbb.mp4"))).toBe(true);
    expect(existsSync(join(m, "animatic/.shot-cccccccccccc-3.png"))).toBe(false);
    expect(existsSync(join(m, "animatic/.render-cccccccccccc.tmp.mp4"))).toBe(false);
    expect(existsSync(join(m, "animatic/animatic-2026-12-08T10-00-00-000Z.mp4"))).toBe(true);
  });

  it("removes nothing while a render of this process is running", () => {
    const make = new MakeStore(getStore(fixtureScope("c_w6b"))).ensure({ canvasId: "c_w6b", frameId: "f_w6b", makeType: "motion", title: "Live" });
    const m = leftovers(make.id);
    const g = clipGlobals();
    g.swept = false;
    g.running.set("job_live", { ...fixtureScope(), makeId: make.id, abort: new AbortController(), done: Promise.resolve() });
    try {
      sweepStaleJobs(fixtureScope());
    } finally {
      g.running.delete("job_live");
    }
    expect(existsSync(join(m, "motion/.frames-aaaaaaaaaaaa"))).toBe(true);
    expect(existsSync(join(m, "motion/.render-aaaaaaaaaaaa.tmp.mp4"))).toBe(true);
  });
});
