// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveFfmpeg } from "@stash/maker/clip";
import { MOTION_RUN_HEADER } from "@stash/schema";
import { MotionRunLog, type MotionRunEvent } from "@/agent-server/motion/follow";
import { liveLoopOf } from "@/agent-server/motion/loop";
import { motionGlobals } from "@/agent-server/motion/state";
import { sleep } from "../server/helpers";
import { bare, clip, lines, motion, pageCount, plan, project, runRoutes, scope, spec, tempStores } from "./kit";

tempStores("motion-follow");
const { begin, watch, end } = runRoutes();
const seat = { type: "seat", model: "claude-opus-5-6", role: "maker", status: "Working" };
const phases = (events: MotionRunEvent[]) => events.flatMap((e) => (e.type === "phase" ? [e.phase] : []));
/** A project and a CLI that reads everything, sends one bad spec and then a good one. */
function working(delayMs = 0) {
  const p = project(undefined, clip()), pages = Array.from({ length: pageCount(p) }, (_, i) => ["motion_get_brief", { page: i + 1 }]);
  plan("claude", { delayMs, calls: [...pages, ["motion_view_frames", { timesMs: [0, 500] }], ["motion_submit_spec", { baseRevision: 0, spec: { version: 2 } }], ["motion_submit_spec", { baseRevision: 0, spec: spec() }]] });
  return p;
}

describe.skipIf(!resolveFfmpeg())("the events of a run", () => {
  it("come from what it does, and are the same for whoever follows later", async () => {
    const p = working(), events = await lines(await begin(p.id));
    expect(bare(events).slice(0, 2)).toEqual([seat, { type: "phase", phase: "Starting" }]);
    expect(phases(events)).toEqual(["Starting", "Reading the measurements", "Looking at the video", "Working on the component", "Checking the component", "Fixing what the check found", "Checking the component"]);
    expect(bare(events).slice(-3)).toEqual([{ type: "version", revision: 1, score: null }, { ...seat, status: "Done" }, { type: "done", check: null }]);
    expect(events.map((e) => e.atMs!)).toEqual(events.map((e) => e.atMs!).sort((a, b) => a - b));
    expect(await lines(await watch(p.id))).toEqual(events);
    // With the server that ran it gone, only its end is known.
    for (const l of motionGlobals().loops.values()) await l.settled; motionGlobals().loops.clear();
    expect(await lines(await watch(p.id))).toEqual([{ ...seat, status: "Done" }, { type: "version", revision: 1, score: null }, { type: "done", check: null }]);
  }, 30_000);

  it("closing the stream never stops the run; who comes back sees it from the start", async () => {
    const p = working(600), quit = new AbortController(), res = await begin(p.id, {}, quit.signal), reader = res.body!.getReader();
    await reader.read(); quit.abort(); await reader.cancel();
    expect(liveLoopOf(scope(), p.id)).not.toBeNull();
    const events = await lines(await watch(p.id));
    expect(phases(events)[0]).toBe("Starting"); expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(motion().project(p.id)!.revision).toBe(1);
  }, 30_000);
});

describe("starting and stopping by project", () => {
  it("takes one run at a time, and ends with the reason when it is stopped", async () => {
    const p = project(); plan("deepseek", { calls: [["motion_get_brief", { page: 1 }]], hang: true });
    const lineup = [{ model: "deepseek-flash", role: "maker" }, { model: "claude-opus-5-6", role: "auditor" }], first = lines(await begin(p.id, { lineup }));
    await sleep(50);
    const again = await begin(p.id); expect([again.status, (await again.json() as { code: string }).code]).toEqual([409, "busy"]);
    const res = await end(p.id);
    expect([res.status, await res.json()]).toEqual([200, { stopped: true }]);
    const events = bare(await first);
    expect(events.slice(0, 2)).toEqual([{ type: "seat", model: "claude-opus-5-6", role: "auditor", status: "Waiting" }, { type: "seat", model: "deepseek-flash", role: "maker", status: "Working" }]);
    expect(events.at(-2)).toEqual({ type: "seat", model: "deepseek-flash", role: "maker", status: "Stopped" });
    expect(events.at(-1)).toEqual({ type: "error", code: "stopped", message: "The run was stopped." });
    expect(await (await end(p.id)).json()).toEqual({ stopped: false });
  }, 30_000);
  it("refuses a lineup that cannot work, and answers for a project without a run", async () => {
    const p = project(), maker = { model: "claude-opus-5-6", role: "maker" };
    for (const lineup of [[], [maker, maker], [{ ...maker, role: "auditor" }], [maker, { model: "deepseek-flash", role: "auditor" }], [maker, { ...maker, role: "auditor" }]]) expect((await begin(p.id, { lineup })).status).toBe(400);
    expect((await begin(p.id, { selection: ["card"] })).status).toBe(400);
    for (const fixRounds of [0, 3, 1.5]) expect((await begin(p.id, { fixRounds })).status).toBe(400);
    expect((await begin(`mp_${"0".repeat(32)}`)).status).toBe(404);
    expect((await watch(p.id)).status).toBe(400);
    expect(await lines(await watch(p.id, "gone"))).toEqual([{ type: "error", code: "missing", message: "This project has no such run." }]);
  });
  it("answers for the run that is named, not for a newer one or one of another project", async () => {
    const p = project(), hang = () => plan("claude", { calls: [["motion_get_brief", { page: 1 }]], hang: true });
    hang(); const one = await begin(p.id), first = one.headers.get(MOTION_RUN_HEADER)!, told = lines(one);
    await sleep(50); await end(p.id); await told;
    hang(); const two = await begin(p.id, { instruction: "Second" }); await sleep(50);
    expect((await lines(await watch(p.id, first))).at(-1)).toMatchObject({ type: "error", code: "stopped" });
    expect(await lines(await watch(project().id, first))).toMatchObject([{ type: "error", code: "missing" }]);
    await end(p.id); await lines(two);
  }, 30_000);
  it("keeps one end, and leaves out a phase that repeats", () => {
    const log = new MotionRunLog(Date.now());
    for (const e of [{ type: "phase", phase: "A" }, { type: "phase", phase: "A" }, { type: "done", check: null }, { type: "error", code: "x", message: "late" }] as const) log.emit(e);
    expect(bare(log.events)).toEqual([{ type: "phase", phase: "A" }, { type: "done", check: null }]);
  });
});
