// @vitest-environment node
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, makeFrames, setFrameMake } from "@stash/doc";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { ctx, fakeBrowser, hasFfmpeg, makeTestPng, req } from "../clip/helpers";

const dir = tempStore("motion-render");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { createRenderJob, getStore, latestRenderJob, makesHome, MakeStore } = await import("@stash/data");
const route = await import("@/app/api/makes/[makeId]/motion/render/route");
const { clipGlobals, settleRenders, sweepStaleJobs } = await import("@/maker/clip/server/jobs");
const { cancelMotionRender, motionTestHooks, startMotionRender } = await import("@/maker/motion/server/jobs");
const { motionFingerprint } = await import("@/maker/motion/fingerprint");
const { dropSnapshot, heldCount, holdSnapshot, SNAPSHOT_MAX } = await import("@/maker/motion/server/snapshots");
const { exportAnimatic } = await import("@/maker/storyboard/server/animatic-export");

function snapshot(text: string) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "motion", width: 64, height: 36, x: 0, y: 0, name: "Promo" }, LOCAL);
  addText(doc, { frameId, text, width: 60, height: 20 }, LOCAL);
  return { frame: { ...getFrame(doc, frameId)!, durationS: 0.5, fps: 30 as const }, children: frameChildren(doc, frameId) };
}

let png: Buffer = Buffer.alloc(0); let makeId = "";
const loads: string[] = [];
const launch = fakeBrowser(() => png, { goto: async (url) => { loads.push(url); return { status: () => 200 }; } });
const json = async (r: Response) => r.json() as Promise<Record<string, any>>;
const mp4s = () => { const d = join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", "makes", makeId, "motion"); return existsSync(d) ? readdirSync(d).map(String) : []; };
const ms = (cid = "c_motion") => new MakeStore(getStore(fixtureScope(cid)));
const [post, get, del] = [() => route.POST(req("POST", "/x"), ctx(makeId)), () => route.GET(req("GET", "/x"), ctx(makeId)), () => route.DELETE(req("DELETE", "/x"), ctx(makeId))];

beforeAll(() => {
  if (!hasFfmpeg) return;
  png = makeTestPng(dir);
  makeId = ms().ensure({ canvasId: "c_motion", frameId: "f_motion", makeType: "motion", title: "Promo" }).id;
  motionTestHooks().deps = { launch, executablePath: "/fake/chromium" };
});
afterEach(() => { if (hasFfmpeg) motionTestHooks().deps = { launch, executablePath: "/fake/chromium" }; delete motionTestHooks().read; vi.useRealTimers(); });
afterAll(() => { delete motionTestHooks().deps; delete motionTestHooks().read; });

describe.skipIf(!hasFfmpeg)("motion render route & chat playback", () => {
  it("renders 15 frames with fingerprint, rejects edits/late-cancels, checks Chromium, and enforces concurrency", async () => {
    const snap = snapshot("Hello"); motionTestHooks().read = async () => snap;
    expect((await post()).status).toBe(202); await settleRenders();
    const first = await json(await get());
    expect([first.job, first.output]).toEqual([expect.objectContaining({ status: "done", progress: 1 }), expect.objectContaining({ kind: "mp4", width: 64, height: 36 })]);
    expect([first.fingerprint, loads.length, new URL(loads[0]!).searchParams.get("t"), mp4s().filter((f) => f.endsWith(".mp4") && !f.includes(".tmp")).length, mp4s().some((f) => f.startsWith(".frames-") || f.includes(".tmp."))]).toEqual([motionFingerprint(snap.frame, snap.children), 1, "0", 1, false]);

    let reads = 0; motionTestHooks().read = async () => snapshot(reads++ === 0 ? "Hello" : "Hello, edited");
    expect((await post()).status).toBe(202); await settleRenders();
    const edited = await json(await get());
    expect([edited.job.error, edited.output, edited.fingerprint]).toEqual(["the frame was edited during the render; render again", first.output, first.fingerprint]);

    reads = 0; let cancelled = false;
    motionTestHooks().read = async () => { if (reads++ === 1) cancelled = cancelMotionRender(makeId); return snap; };
    expect((await post()).status).toBe(202); await settleRenders();
    const lateCancel = await json(await get());
    expect([reads, cancelled, lateCancel.job.error, lateCancel.output]).toEqual([2, true, "render cancelled", first.output]);

    motionTestHooks().deps = { launch, executablePath: null };
    const noChr = await post();
    expect([noChr.status, (await json(noChr)).error]).toEqual([503, expect.stringMatching(/Chromium/)]);
    motionTestHooks().deps = { launch, executablePath: "/fake/chromium" };
    motionTestHooks().read = async () => snap;
    expect([(await post()).status, (await post()).status, (await del()).status]).toEqual([202, 429, 200]);
    await settleRenders();
    expect((await del()).status).toBe(409);
  });

  it("resolves exact finished job after another render and refuses other canvas, make or unfinished job", async () => {
    const sibling = ms().ensure({ canvasId: "c_motion", frameId: "f_other", makeType: "motion", title: "Other" });
    const read = (jobId: string, canvasId = "c_motion", id = makeId) => route.GET(req("GET", `/api/makes/${id}/motion/render?canvasId=${canvasId}&jobId=${jobId}`), ctx(id));
    const snap = snapshot("Loop"); motionTestHooks().read = async () => snap;
    const jobId = (await json(await post())).job.id;
    expect((await read(jobId)).status).toBe(404);
    await settleRenders(); const first = await json(await get());
    await post(); await settleRenders();
    expect([(await json(await get())).output.url, (await json(await read(jobId))).output]).toEqual([expect.not.stringMatching(first.output.url), first.output]);
    for (const r of [await read(jobId, "elsewhere"), await read(jobId, "c_motion", sibling.id), await read("bad")]) expect(r.status).toBe(404);
  });
});

describe("setup leaks & crash scratch sweep", () => {
  it.skipIf(!hasFfmpeg)("releases snapshots on deleted make or cap overflow during motion setup", async () => {
    const mk = (name: string) => {
      const make = ms("c_r7").ensure({ canvasId: "c_r7", frameId: `f_${name}`, makeType: "motion", title: name });
      const doc = createCanvasDoc(); const id = createFrame(doc, { makeType: "motion", width: 64, height: 36, x: 0, y: 0 }, LOCAL);
      setFrameMake(doc, id, make.id, LOCAL); const frame = makeFrames(doc, make.id)[0]!;
      return { make: { ...make, frameId: frame.id }, snap: { frame, children: frameChildren(doc, frame.id) } };
    };
    const delM = mk("deleted");
    motionTestHooks().read = async () => { ms("c_r7").delete(delM.make.id); return delM.snap as never; };
    const before = heldCount();
    await expect(startMotionRender(fixtureScope("c_r7"), delM.make, "http://127.0.0.1:5560")).rejects.toMatchObject({ status: 404 });
    expect([heldCount(), clipGlobals().running.size]).toEqual([before, 0]);

    const cap = mk("capped"); motionTestHooks().read = async () => cap.snap as never;
    const tokens: string[] = [];
    while (heldCount() < SNAPSHOT_MAX) tokens.push(holdSnapshot("c_other", `f${tokens.length}`, cap.snap as never));
    try {
      await expect(startMotionRender(fixtureScope("c_r7"), cap.make, "http://127.0.0.1:5560")).rejects.toMatchObject({ status: 429 });
      expect([heldCount(), clipGlobals().running.size, latestRenderJob(getStore(fixtureScope("c_r7")), cap.make.id)?.status]).toEqual([SNAPSHOT_MAX, 0, "failed"]);
    } finally { tokens.forEach(dropSnapshot); }
  });

  it("leaves no timer/listener on failed animatic setup and sweeps only dead-process scratch", async () => {
    const make = ms("c_r7").ensure({ canvasId: "c_r7", frameId: "f_board", makeType: "storyboard", title: "board" });
    const doc = createCanvasDoc(); const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0 }, LOCAL);
    setFrameMake(doc, id, make.id, LOCAL);
    const snaps = makeFrames(doc, make.id).map((frame) => ({ frame: { ...frame, width: 64, height: 36 }, children: frameChildren(doc, frame.id) }));
    ms("c_r7").delete(make.id);
    const ac = new AbortController(); const [add, rem] = [vi.spyOn(ac.signal, "addEventListener"), vi.spyOn(ac.signal, "removeEventListener")];
    vi.useFakeTimers(); const timers = vi.getTimerCount();
    await expect(exportAnimatic(fixtureScope("c_r7"), make, "http://127.0.0.1:5560", { read: async () => snaps, signal: ac.signal, executablePath: "/fake/chromium", clip: async () => { throw new Error("never"); } })).rejects.toThrow();
    expect([vi.getTimerCount(), add.mock.calls.length - rem.mock.calls.length, clipGlobals().running.size]).toEqual([timers, 0, 0]);

    const gone = ["motion/.frames-aaaaaaaaaaaa", "motion/.render-aaaaaaaaaaaa.tmp.mp4", "clip/.render-bbbbbbbbbbbb.tmp.mp4", "animatic/.shot-cccccccccccc-3.png", "animatic/.render-cccccccccccc.tmp.mp4"];
    const kept = ["motion/motion-f00d-aaaaaaaaaaaa.mp4", "clip/clip-r1-bbbbbbbbbbbb.mp4", "animatic/animatic-2026-12-08T10-00-00-000Z.mp4"];
    const mkLeftovers = (mid: string) => {
      const m = join(makesHome(), mid);
      for (const p of [...gone.map((g) => (g.endsWith("aaaa") ? `${g}/00001.png` : g)), ...kept]) { mkdirSync(join(m, p, ".."), { recursive: true }); writeFileSync(join(m, p), "x"); }
      return m;
    };
    const store = getStore(fixtureScope("c_w6"));
    const m1 = new MakeStore(store).ensure({ canvasId: "c_w6", frameId: "f_w6", makeType: "motion", title: "Promo" });
    createRenderJob(store, m1.id); const d1 = mkLeftovers(m1.id);
    clipGlobals().swept = false; sweepStaleJobs(fixtureScope("c_w6"));
    expect([...gone.map((p) => existsSync(join(d1, p))), ...kept.map((p) => existsSync(join(d1, p)))]).toEqual([...gone.map(() => false), ...kept.map(() => true)]);

    const m2 = ms("c_w6b").ensure({ canvasId: "c_w6b", frameId: "f_w6b", makeType: "motion", title: "Live" });
    const d2 = mkLeftovers(m2.id); clipGlobals().swept = false;
    clipGlobals().running.set("job_live", { ...fixtureScope("c_w6b"), makeId: m2.id, abort: new AbortController(), done: Promise.resolve() });
    try { sweepStaleJobs(fixtureScope("c_w6b")); } finally { clipGlobals().running.delete("job_live"); }
    expect([existsSync(join(d2, gone[0]!)), existsSync(join(d2, gone[1]!))]).toEqual([true, true]);
  });
});
