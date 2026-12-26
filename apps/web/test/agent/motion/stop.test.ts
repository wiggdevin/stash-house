// @vitest-environment node
/** One Stop ends the run it was meant for, and all of it; and a change of the project never reaches a run at work. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspaceMediaPath } from "@stash/data";
import { POST as call } from "@/app/api/motion/call/route";
import { motionCall } from "@/agent-server/motion/calls";
import { liveLoopOf } from "@/agent-server/motion/loop";
import { addLook, openProject, removeLook } from "@/agent-server/motion/projects";
import { startMotionRun, stopMotionRun, type LiveMotionRun } from "@/agent-server/motion/runner";
import { looksNow } from "@/agent-server/motion/sources";
import { motionGlobals } from "@/agent-server/motion/state";
import { agentGlobals } from "@/agent-server/state";
import { post, sleep } from "../server/helpers";
import { headers, informed, motion, plan, project, run, runRoutes, scope, send, spec, tempStores } from "./kit";

const view = vi.hoisted(() => ({ sheet: null as null | ((signal: AbortSignal) => Promise<unknown>), crops: null as null | (() => void), cuts: null as null | number }));
vi.mock("@/agent-server/motion/frames", async (real) => { const m = await real<typeof import("@/agent-server/motion/frames")>(); return { ...m, contactSheet: (...a: Parameters<typeof m.contactSheet>) => (view.sheet ? view.sheet(a[3]) : m.contactSheet(...a)), cropSheet: async (...a: Parameters<typeof m.cropSheet>) => { if (!view.crops) return m.cropSheet(...a); view.crops(); return Buffer.from("x"); } }; });
vi.mock("@/agent-server/motion/slots", async (real) => { const m = await real<typeof import("@/agent-server/motion/slots")>(); return { ...m, fillSlots: (...a: Parameters<typeof m.fillSlots>) => (view.cuts === null ? m.fillSlots(...a) : Promise.resolve({ spec: a[2], notes: [], cuts: Array.from({ length: view.cuts }, () => ({ slot: "photo", width: 1, height: 1, atMs: 0, cutout: false, png: Buffer.alloc(0) })) })) }; });

tempStores("motion-stop");
const { begin, end } = runRoutes(), lineup = [{ model: "deepseek-flash", role: "maker" }];
afterEach(() => { view.sheet = view.crops = view.cuts = null; });
const until = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { if (i > 500) throw new Error("waited too long"); await sleep(20); } };
const token = (runId: string) => readFileSync(join(dirname(process.env.STASH_DB!), "agent-run-credentials", runId, "credential"), "utf8");
/** A run at work that does nothing by itself. */
async function working(p = project()) {
  const dir = plan("deepseek", { calls: [], hang: true }), res = await begin(p.id, { lineup }), id = liveLoopOf(scope(), p.id)!.id;
  await until(() => existsSync(join(dir, "pids.json")));
  return { p, id, res, r: { run: { id }, token: token(id) } };
}
/** A run as the routes see it, with nothing behind it. */
const fake = (over: Partial<LiveMotionRun> = {}, settledAt: number | null = 1) => ({ scope: scope(), projectId: "p", loopId: "first", report: { settledAt, finishedAt: 1 }, settled: Promise.resolve(), calls: new Set(), stop: vi.fn(), exit: vi.fn(), ...over }) as unknown as LiveMotionRun;

describe("Stop", () => {
  it("names the run it is meant for, and leaves another one alone", async () => {
    const { p, id, res } = await working();
    expect([res.headers.get("x-stash-motion-run"), openProject(scope(), p.id).run]).toEqual([id, expect.objectContaining({ id })]);
    const other = await end(p.id, `mr_${"0".repeat(32)}`);
    expect([other.status, await other.json(), liveLoopOf(scope(), p.id)?.id]).toEqual([200, { stopped: false, other: true }, id]);
    expect(await (await end(p.id, id)).json()).toEqual({ stopped: true });
    expect(liveLoopOf(scope(), p.id)).toBeNull();
    // Nothing is at work any more, whichever run is named.
    expect(await (await end(p.id, id)).json()).toEqual({ stopped: false });
  }, 20_000);
  it.each([["at work", false], ["already told to stop", true]])("by the id of an earlier seat waits for the seat of now, when the run is %s", async (_, over) => {
    const g = motionGlobals(); let ended!: () => void, back = false;
    const settled = new Promise<void>((ok) => { ended = ok; }), stop = vi.fn();
    g.runs.set("first", fake()); g.loops.set("first", { id: "first", scope: scope(), over, settled, stop, input: { projectId: "p" } } as never);
    try {
      const answer = stopMotionRun(scope(), "first").then((gone) => { back = true; return gone; });
      await sleep(30); expect([back, stop.mock.calls.length]).toEqual([false, over ? 0 : 1]);
      expect(await stopMotionRun(scope(), "first", 10)).toBe(false);
      ended(); expect(await answer).toBe(true);
    } finally { ended(); g.runs.delete("first"); g.loops.delete("first"); }
  });
  it("ends the work of a call that is under way, and says so", async () => {
    const { p, id, r } = await working(); let cut: AbortSignal | null = null;
    view.sheet = (signal) => new Promise((_, no) => { cut = signal; signal.addEventListener("abort", () => no(new Error("killed"))); });
    const answer = send(r, "motion_view_frames", { timesMs: [0] });
    await until(() => cut !== null); await end(p.id, id);
    expect(cut!.aborted).toBe(true);
    expect(await answer).toMatchObject({ status: 409, code: "stopped" });
    expect(motion().run(id)!.framesSeen).toEqual([]);
  }, 20_000);
  it("is over only when the call under way has cleaned up, and doesn't wait for one that never ends", async () => {
    for (const cleans of [true, false]) {
      const { p, id, r } = await working(); let begun = false, clean = false;
      view.sheet = (signal) => new Promise((_, no) => { begun = true; if (cleans) signal.addEventListener("abort", () => setTimeout(() => { clean = true; no(new Error("killed")); }, 4400)); });
      void send(r, "motion_view_frames", { timesMs: [0] });
      await until(() => begun);
      expect([(await end(p.id, id)).status, clean]).toEqual([200, cleans]);
    }
  }, 40_000);
  it("makes no more sheets of the cuts for a caller who is gone", async () => {
    const p = project(), r = informed(p.id), gone = new AbortController(), made = vi.fn(() => gone.abort());
    view.cuts = 60; view.crops = made;
    await motionCall(scope(), r.run.id, r.token, "motion_submit_spec", { baseRevision: 0, spec: spec() }, gone.signal);
    expect([made.mock.calls.length, motion().project(p.id)!.revision]).toEqual([1, 1]);
  });
});

it("signals only runs that have not ended when the server goes", () => {
  const key = Symbol.for("stash.motion-layer"), all = globalThis as unknown as Record<symbol, unknown>, was = all[key], before = new Set(agentGlobals().onExit ?? []), once = vi.spyOn(process, "once").mockImplementation(() => process);
  delete all[key];
  try {
    const g = motionGlobals(), stop = [...agentGlobals().onExit!].filter((f) => !before.has(f)), exit = once.mock.calls.filter(([name]) => name === "exit").map(([, f]) => f as () => void);
    expect([stop.length, exit.length]).toEqual([1, 1]);
    // The second has said its end and its processes are still going.
    const over = fake(), ending = fake({}, null); g.runs.set("over", over); g.runs.set("ending", ending);
    stop[0]!(); exit[0]!();
    expect([over.stop, over.exit, ending.stop, ending.exit].map((f) => vi.mocked(f).mock.calls.length)).toEqual([0, 0, 1, 1]);
  } finally { once.mockRestore(); for (const f of [...agentGlobals().onExit!]) if (!before.has(f)) agentGlobals().onExit!.delete(f); all[key] = was; }
});

describe("what a run has seen", () => {
  const ask = (r: { run: { id: string }; token: string }, tool: string, input: unknown, signal: AbortSignal) => call(new Request(post("/api/motion/call", { tool, input }, headers(r)), { signal }));
  it("holds no page and no frame whose caller had gone before the answer", async () => {
    const p = project(), r = run(p.id), g = motionGlobals(), gone = new AbortController();
    await ask(r, "motion_get_brief", { page: 1 }, AbortSignal.abort());
    expect(motion().run(r.run.id)!.pagesRead).toEqual([]);
    // The frames are read, and the answer still waits for a score.
    view.sheet = async () => ({ jpeg: Buffer.from("x"), frames: [{ n: 1, frame: 0, atMs: 0 }] });
    g.runs.set(r.run.id, fake({ untold: { revision: 0, score: new Promise(() => {}) }, signal: new AbortController().signal }, null));
    try {
      const answer = ask(r, "motion_view_frames", { timesMs: [0] }, gone.signal); await sleep(30); gone.abort(); await answer;
      expect(motion().run(r.run.id)!.framesSeen).toEqual([]);
    } finally { g.runs.delete(r.run.id); }
    await send(r, "motion_get_brief", { page: 1 }); await send(r, "motion_view_frames", { timesMs: [0] });
    expect(motion().run(r.run.id)).toMatchObject({ pagesRead: [1], framesSeen: [[0]] });
  });
  it("is the look the project had when the run began", async () => {
    const png = async (background: string) => ({ bytes: new Uint8Array(await sharp({ create: { width: 20, height: 20, channels: 3, background } }).png().toBuffer()), name: "Mood.png" }), p = project();
    const [red] = await addLook(scope(), p.id, await png("#ff0000")), { r } = await working(p);
    await addLook(scope(), p.id, await png("#0000ff")); removeLook(scope(), p.id, red!.id);
    const { images } = await send(r, "motion_get_brief", { page: 1 });
    expect(images).toHaveLength(1);
    const { dominant } = await sharp(Buffer.from(images![0]!.data, "base64")).stats(); expect([dominant.r > 200, dominant.b < 60]).toEqual([true, true]);
    // A run that is over is kept for its report, without the pictures.
    const kept = motionGlobals().runs.get(r.run.id)!, opts = { apiBase: "http://127.0.0.1:1", looks: Promise.resolve([Buffer.from("x")]) as Promise<readonly Buffer[]> };
    motionGlobals().loops.get(kept.loopId)!.stop("stopped"); await kept.settled;
    const next = startMotionRun(scope(), { projectId: p.id, model: "deepseek-flash", role: "maker", baseRevision: 0, selection: null, instruction: "" }, opts);
    next.stop("stopped"); await next.settled;
    expect([await kept.looks, await motionGlobals().runs.get(next.runId)!.looks, await opts.looks]).toEqual([[], [], []]);
    // The next one starts from the pictures of now.
    expect((await send(informed(p.id), "motion_get_brief", { page: 1 })).images).toHaveLength(1);
  }, 20_000);
  it("starts no conversion of a look picture before it holds them all", async () => {
    const red = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#ff0000" } }).png().toBuffer(), p = project();
    await addLook(scope(), p.id, { bytes: new Uint8Array(red), name: "One.png" }); await addLook(scope(), p.id, { bytes: new Uint8Array(red), name: "Two.png" });
    const [one, two] = motion().looks(p.id).map((l) => workspaceMediaPath(scope(), l.file)), loose = vi.fn();
    writeFileSync(one!, "damaged"); rmSync(two!);
    process.on("unhandledRejection", loose);
    try { await expect(looksNow(scope(), motion(), p.id)).rejects.toThrow(/ENOENT/); await sleep(100); expect(loose).not.toHaveBeenCalled(); } finally { process.off("unhandledRejection", loose); }
  });
});
