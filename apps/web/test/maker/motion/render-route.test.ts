// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Motion render route (M2) against a temp store: a fake browser that answers lavfi-made PNGs, real ffmpeg, and the frame
 * read swapped through `motionTestHooks` so a test can edit the frame during the render. Skipped without ffmpeg.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL } from "@stash/doc";
import type { BrowserLike, Launch } from "@stash/maker/export";
import { tempStore } from "../../agent/server/helpers";
import { ctx, FFMPEG, hasFfmpeg, req } from "../clip/helpers";

const dir = tempStore("motion-render");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { getStore, MakeStore } = await import("@stash/data");
const route = await import("@/app/api/makes/[makeId]/motion/render/route");
const { settleRenders } = await import("@/maker/clip/server/jobs");
const { cancelMotionRender, motionTestHooks } = await import("@/maker/motion/server/jobs");
const { motionFingerprint } = await import("@/maker/motion/fingerprint");

/** A motion frame, 64×36 at 30 fps for 0.5 s (15 frames), with one text layer. */
function snapshot(text: string) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "motion", width: 64, height: 36, x: 0, y: 0, name: "Promo" }, LOCAL);
  addText(doc, { frameId, text, width: 60, height: 20 }, LOCAL);
  const frame = { ...getFrame(doc, frameId)!, durationS: 0.5, fps: 30 as const };
  return { frame, children: frameChildren(doc, frameId) };
}

let png = Buffer.alloc(0);
const loads: string[] = [];
const launch: Launch = async () => {
  const browser: BrowserLike = {
    async newPage() {
      return {
        async route() {},
        async goto(url: string) {
          loads.push(url);
          return { status: () => 200 };
        },
        async screenshot() {
          return png;
        },
        async pdf() {
          return Buffer.alloc(0);
        },
      };
    },
    async close() {},
  };
  return browser;
};

let makeId = "";
const json = async (r: Response) => r.json() as Promise<Record<string, any>>;
const mp4s = () => {
  const d = join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", "makes", makeId, "motion");
  return existsSync(d) ? readdirSync(d, { withFileTypes: false }).map(String) : [];
};

beforeAll(() => {
  if (!hasFfmpeg) return;
  const p = join(dir, "frame.png");
  execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x3e46ff:s=64x36", "-frames:v", "1", p]);
  png = readFileSync(p);
  makeId = new MakeStore(getStore(fixtureScope("c_motion"))).ensure({ canvasId: "c_motion", frameId: "f_motion", makeType: "motion", title: "Promo" }).id;
  motionTestHooks().deps = { launch, executablePath: "/fake/chromium" };
});
afterAll(() => {
  delete motionTestHooks().deps;
  delete motionTestHooks().read;
});

describe.skipIf(!hasFfmpeg)("motion render route", () => {
  it("renders 15 frames to a checked MP4 and stores the frame fingerprint with it", async () => {
    const snap = snapshot("Hello");
    motionTestHooks().read = async () => snap;
    const start = await route.POST(req("POST", `/api/makes/${makeId}/motion/render`), ctx(makeId));
    expect(start.status).toBe(202);
    await settleRenders();
    const state = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    expect(state.job).toMatchObject({ status: "done", progress: 1 });
    expect(state.output).toMatchObject({ kind: "mp4", width: 64, height: 36 });
    expect(state.fingerprint).toBe(motionFingerprint(snap.frame, snap.children));
    expect(loads).toHaveLength(1);
    expect(new URL(loads[0]!).searchParams.get("t")).toBe("0");
    expect(mp4s().filter((f) => f.endsWith(".mp4") && !f.includes(".tmp"))).toHaveLength(1);
    expect(mp4s().some((f) => f.startsWith(".frames-") || f.includes(".tmp."))).toBe(false);
  });

  it("fails a render whose frame was edited meanwhile, keeps no MP4 and keeps the older output", async () => {
    const before = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    let reads = 0;
    motionTestHooks().read = async () => snapshot(reads++ === 0 ? "Hello" : "Hello, edited");
    expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(202);
    await settleRenders();
    const state = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    expect(state.job).toMatchObject({ status: "failed", error: "the frame was edited during the render; render again" });
    expect(state.output).toEqual(before.output);
    expect(state.fingerprint).toBe(before.fingerprint);
    expect(mp4s().filter((f) => f.endsWith(".mp4"))).toHaveLength(1);
  });

  it("a cancel that lands after the encode publishes nothing (3z W6)", async () => {
    const before = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    let reads = 0;
    let cancelled = false;
    const snap = snapshot("Hello");
    motionTestHooks().read = async () => {
      // The second read is the end-of-render check: the MP4 is encoded, nothing is published yet.
      if (reads++ === 1) cancelled = cancelMotionRender(makeId);
      return snap;
    };
    expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(202);
    await settleRenders();
    const state = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    expect(reads).toBe(2);
    expect(cancelled).toBe(true);
    expect(state.job).toMatchObject({ status: "failed", error: "render cancelled" });
    expect(state.output).toEqual(before.output);
    expect(mp4s().filter((f) => f.endsWith(".mp4"))).toHaveLength(1);
  });

  it("answers 503 at once when Chromium is missing, before any job is queued (3z N2)", async () => {
    const before = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    motionTestHooks().read = async () => snapshot("Hello");
    motionTestHooks().deps = { launch, executablePath: null };
    try {
      const res = await route.POST(req("POST", "/x"), ctx(makeId));
      expect(res.status).toBe(503);
      expect((await json(res)).error).toMatch(/Chromium/);
    } finally {
      motionTestHooks().deps = { launch, executablePath: "/fake/chromium" };
    }
    await settleRenders();
    expect((await json(await route.GET(req("GET", "/x"), ctx(makeId)))).job).toEqual(before.job);
  });

  it("holds one render at a time, cancels, and answers 409 with nothing to cancel", async () => {
    motionTestHooks().read = async () => snapshot("Hello");
    expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(202);
    expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(429);
    expect((await route.DELETE(req("DELETE", "/x"), ctx(makeId))).status).toBe(200);
    await settleRenders();
    expect((await json(await route.GET(req("GET", "/x"), ctx(makeId)))).job).toMatchObject({ status: "failed", error: "render cancelled" });
    expect((await route.DELETE(req("DELETE", "/x"), ctx(makeId))).status).toBe(409);
    expect(mp4s().some((f) => f.startsWith(".frames-") || f.includes(".tmp."))).toBe(false);
  });
});

describe.skipIf(!hasFfmpeg)("motion playback from chat", () => {
  it("resolves the exact finished job after another render and refuses a different canvas, make or unfinished job", async () => {
    const scope = fixtureScope("c_motion");
    const sibling = new MakeStore(getStore(scope)).ensure({ canvasId: "c_motion", frameId: "f_other", makeType: "motion", title: "Other" });
    const read = (jobId: string, canvasId = "c_motion", id = makeId) =>
      route.GET(req("GET", `/api/makes/${id}/motion/render?canvasId=${canvasId}&jobId=${jobId}`), ctx(id));
    const snap = snapshot("Loop");
    motionTestHooks().read = async () => snap;
    const start = await json(await route.POST(req("POST", "/x"), ctx(makeId)));
    const jobId = start.job.id;
    expect.soft((await read(jobId)).status).toBe(404);
    await settleRenders();
    const first = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    expect(first.job.status).toBe("done");
    await route.POST(req("POST", "/x"), ctx(makeId));
    await settleRenders();
    const latest = await json(await route.GET(req("GET", "/x"), ctx(makeId)));
    expect(latest.output.url).not.toBe(first.output.url);
    expect.soft((await json(await read(jobId))).output).toEqual(first.output);
    expect.soft((await read(jobId, "elsewhere")).status).toBe(404);
    expect.soft((await read(jobId, "c_motion", sibling.id)).status).toBe(404);
    expect.soft((await read("bad")).status).toBe(404);
  });
});
