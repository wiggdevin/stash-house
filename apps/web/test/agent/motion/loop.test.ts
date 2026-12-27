// @vitest-environment node
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionStore } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";
import { MotionRunLog, type MotionRunEvent } from "@/agent-server/motion/follow";
import { editProject, openProject } from "@/agent-server/motion/projects";
import { motionGlobals } from "@/agent-server/motion/state";
import { sleep } from "../server/helpers";
import { bare, clip, fade, informed, lines, motion, pageCount, plan, project, run, runRoutes, scope, send, spec, tempStores } from "./kit";

tempStores("motion-loop");
const { begin, watch, end } = runRoutes();
const CLAUDE = "claude-opus-5-6", DEEPSEEK = "deepseek-flash", lineup = [{ model: DEEPSEEK, role: "maker" }, { model: CLAUDE, role: "auditor" }];
const until = async (is: () => boolean, ms: number) => { for (const over = Date.now() + ms; !is(); await sleep(20)) if (Date.now() > over) throw new Error("waited too long"); };
type Call = [string, unknown];
/** More pages than any brief here has: what is past the end is refused, and that costs nothing. */
const read: Call[] = Array.from({ length: 12 }, (_, i) => ["motion_get_brief", { page: i + 1 }]), look: Call = ["motion_view_frames", { timesMs: [0, 900] }];
const finding = { part: "title", t: 300, issue: "The title is too dark", fix: "colour #111111 to #444444" };
const audit = (verdict: "pass" | "fix", findings: unknown[] = []): Call => ["motion_report_audit", { verdict, summary: verdict === "pass" ? "It matches." : "One thing is off.", findings }];
const answer = (done: "fixed" | "left"): Call => ["motion_answer_findings", { answers: [{ finding: 1, done, why: done === "fixed" ? "The colour is lighter now." : "The video has it as dark as this." }] }];
const make: Call[] = [...read, look, ["motion_submit_spec", { baseRevision: 0, spec: spec() }]], patch: Call = ["motion_patch_spec", { baseRevision: 1, parts: ["card"], patch: fade() }];
/** What each run of a seat does, in order. */
const seats = (maker: unknown[], auditor: unknown[]) => ({ maker: plan("deepseek", { runs: maker }), auditor: plan("claude", { runs: auditor }) });
const story = (events: MotionRunEvent[]) => events.flatMap((e) => (e.type === "phase" ? [] : e.type === "seat" ? [`${e.role} ${e.status}`] : e.type === "version" ? [`version ${e.revision}`] : e.type === "audit" ? [`audit of ${e.revision}: ${e.verdict}`] : e.type === "finding" ? [`finding ${e.n} on ${e.revision}`] : e.type === "answer" ? [`answer ${e.finding}: ${e.done}`] : e.type === "done" ? [`done: ${e.check}`] : [`error: ${e.code}`]));
const views = (id: string) => openProject(scope(), id).versions.map((v) => [v.revision, v.check, v.audit?.verdict ?? null] as const).sort((a, b) => a[0] - b[0]);
const heard = (dir: string) => readFileSync(`${dir}/results.json`, "utf8");
const runsOf = (id: string) => motion().loopRuns(motion().lastRun(id)!.loopId);

describe.skipIf(!resolveFfmpeg() || !resolveChromium())("a maker and its auditor", () => {
  it("make, check, fix and check again as one run, which a reload and a restart can still tell", async () => {
    const p = project(undefined, clip()), dirs = seats([{ calls: make }, { calls: [...read, look, patch, answer("fixed")] }], [{ delayMs: 400, calls: [...read, look, audit("fix", [{ ...finding, part: "nothing" }]), audit("fix", [finding])] }, { calls: [...read, look, audit("pass")] }]);
    const res = await begin(p.id, { lineup, instruction: "Keep it calm." }), all = lines(res);
    await until(() => runsOf(p.id).length === 2, 20_000);
    // While the auditor works it is still the run the person started.
    const { run: live, versions } = openProject(scope(), p.id);
    expect(live).toEqual({ id: runsOf(p.id)[0]!.id, input: { baseRevision: 0, lineup, instruction: "Keep it calm.", selection: null, fixRounds: 1 }, startedAt: expect.any(Number) });
    expect([live!.startedAt <= runsOf(p.id)[0]!.createdAt, versions[0]!.check, (await begin(p.id)).status]).toEqual([true, null, 409]);
    const events = await all;
    expect(story(events)).toEqual([
      "auditor Waiting", "maker Working", "version 1", "maker Done", "auditor Working", "auditor Done", "audit of 1: fix", "finding 1 on 1",
      "maker Working", "version 2", "maker Done", "answer 1: fixed", "auditor Working", "auditor Done", "audit of 2: pass", "done: passed",
    ]);
    expect(bare(events).find((e) => e.type === "finding")).toEqual({ type: "finding", revision: 1, n: 1, ...finding });
    expect(events.filter((e) => e.type === "phase").map((e) => e.phase)).toContain("Comparing it with the video");
    expect(views(p.id)).toEqual([[1, "open", "fix"], [2, "passed", "pass"]]);
    expect(openProject(scope(), p.id).versions.find((v) => v.revision === 1)!.audit).toEqual({ model: "Claude Opus 5.6", verdict: "fix", summary: "One thing is off.", findings: [{ n: 1, ...finding }], answers: [{ finding: 1, done: "fixed", why: "The colour is lighter now." }] });
    // Four runs, each with a credential of its own; the closing auditor got the findings and the answers.
    const rows = runsOf(p.id);
    expect(rows.map((r) => [r.role, r.model, r.startRevision, r.status, r.given?.findings.length ?? 0, r.given?.answers?.length ?? 0])).toEqual([["maker", DEEPSEEK, 0, "done", 0, 0], ["auditor", CLAUDE, 1, "done", 0, 0], ["maker", DEEPSEEK, 1, "done", 1, 0], ["auditor", CLAUDE, 2, "done", 1, 1]]);
    expect(heard(dirs.maker)).toContain("The title is too dark"); expect(heard(dirs.auditor)).toContain("The colour is lighter now.");
    expect(await lines(await watch(p.id))).toEqual(events);
    for (const l of motionGlobals().loops.values()) await l.settled; motionGlobals().loops.clear();
    expect(story(await lines(await watch(p.id)))).toEqual(["maker Done", "version 1", "auditor Done", "audit of 1: fix", "finding 1 on 1", "maker Done", "version 2", "answer 1: fixed", "auditor Done", "audit of 2: pass", "done: passed"]);
    expect(views(p.id)).toEqual([[1, "open", "fix"], [2, "passed", "pass"]]);
  }, 120_000);

  it("lets the maker leave a finding with a reason, and stops after the rounds it has", async () => {
    const p = project(undefined, clip()), fix = { calls: [...read, look, audit("fix", [finding])] }, leave = { calls: [...read, look, answer("left")] };
    seats([{ calls: make }, leave, leave, leave], [fix, fix, fix, fix]);
    const events = await lines(await begin(p.id, { lineup, fixRounds: 2 }));
    expect(story(events).filter((s) => /^(audit of|answer|done|version)/.test(s))).toEqual(["version 1", "audit of 1: fix", "answer 1: left", "audit of 1: fix", "answer 1: left", "audit of 1: fix", "done: open"]);
    expect([views(p.id), motion().project(p.id)!.revision, runsOf(p.id).length]).toEqual([[[1, "open", "fix"]], 1, 6]);
    expect(openProject(scope(), p.id).last).toEqual({ lineup, fixRounds: 2 }); expect(openProject(scope(), project().id).last).toBeNull();
  }, 120_000);
});

it("keeps one fix round for a run that nobody checks, whatever was asked", async () => {
  const p = project(); plan("deepseek", { runs: [{ calls: [] }] });
  const all = lines(await begin(p.id, { lineup: [lineup[0]], fixRounds: 2 })); expect(openProject(scope(), p.id).run!.input.fixRounds).toBe(1); await all;
  expect(openProject(scope(), p.id).last).toEqual({ lineup: [lineup[0]], fixRounds: 1 });
}, 60_000);

describe.skipIf(!resolveFfmpeg() || !resolveChromium())("DeepSeek's 20 minutes", () => {
  const MIN = 60_000, emit = MotionRunLog.prototype.emit, now = Date.now;
  afterEach(() => { vi.restoreAllMocks(); });
  /** Moves the clock on while a seat works: `minutes` for each seat, in order. */
  function clock(minutes: number[]) {
    let ahead = 0, due = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
    vi.spyOn(MotionRunLog.prototype, "emit").mockImplementation(function (this: MotionRunLog, e) {
      if (e.type === "seat" && e.status === "Working") due = minutes.shift() ?? 0;
      else if (e.type === "phase" && e.phase === "Looking at the video") { ahead += due * MIN; due = 0; }
      else if (e.type === "phase" && e.phase === "Comparing it with the video") { ahead += due * MIN; due = 0; }
      emit.call(this, e);
    });
  }
  const fix = { calls: [...read, look, audit("fix", [finding])] }, limits = (dir: string) => readFileSync(`${dir}/limits.txt`, "utf8").trim().split("\n").map(Number);
  it("are for all its seats together, without the auditor's time, and end the run open when too little is left", async () => {
    const p = project(undefined, clip()), dirs = seats([{ calls: make }, { calls: [...read, look, patch, answer("fixed")] }, { exit: 9 }], [fix, fix, fix]);
    clock([14, 30, 3, 30]);
    const events = await lines(await begin(p.id, { lineup, fixRounds: 2 })), rows = runsOf(p.id);
    // 20 minutes less 14, and less the 20 seconds kept back; the auditor's 30 are not taken off.
    const given = rows.filter((r) => r.role === "maker").map((r) => (r.deadlineAt - r.createdAt) / 1000);
    expect([given.length, given[0]]).toEqual([2, 1180]); expect(given[1]).toBeLessThanOrEqual(340); expect(given[1]).toBeGreaterThan(300);
    expect(limits(dirs.maker).filter((s) => s <= 340).length).toBeGreaterThan(0);
    expect(story(events).slice(-4)).toEqual(["auditor Done", "audit of 2: fix", "finding 1 on 2", "done: open"]);
    expect(events.at(-1)).toMatchObject({ note: expect.stringMatching(/^DeepSeek's 20 minutes for one run are used up/) });
    expect([rows.map((r) => r.role), views(p.id), openProject(scope(), p.id).run]).toEqual([["maker", "auditor", "maker", "auditor"], [[1, "open", "fix"], [2, "open", "fix"]], null]);
  }, 120_000);
  it("cover the fix round of a maker without an auditor too", async () => {
    const asked = { instruction: "Add a hover.", lineup: [{ model: DEEPSEEK, role: "maker" }] };
    const p = project(undefined, clip()); seats([{ calls: make }, { calls: [...read, look, patch] }], []);
    clock([14, 1]);
    await lines(await begin(p.id, asked));
    const given = runsOf(p.id).map((r) => (r.deadlineAt - r.createdAt) / 1000);
    expect([given.length, given[1]! <= 340, given[1]! > 300]).toEqual([2, true, true]);
    vi.restoreAllMocks();
    const q = project(undefined, clip()); seats([{ exit: 9 }, { exit: 9 }, { calls: make }], []); // Two runs are counted already.
    clock([17]);
    const events = await lines(await begin(q.id, asked));
    expect([runsOf(q.id).length, story(events).at(-1)]).toEqual([1, "done: null"]); expect(events.at(-1)).toMatchObject({ note: expect.stringMatching(/^DeepSeek's 20 minutes/) });
  }, 120_000);
  it("start no fix turn with less than three minutes to work", async () => {
    const p = project(undefined, clip()); seats([{ calls: make }, { exit: 9 }], [fix]);
    clock([17]);
    const events = await lines(await begin(p.id, { lineup }));
    expect(story(events).slice(-1)).toEqual(["done: open"]); expect(events.at(-1)).toHaveProperty("note");
    expect(runsOf(p.id).map((r) => r.role)).toEqual(["maker", "auditor"]);
  }, 60_000);
});

describe.skipIf(!resolveFfmpeg() || !resolveChromium())("a maker that was cut short", () => {
  const alone = { instruction: "Add a hover.", lineup: [{ model: DEEPSEEK, role: "maker" }] }, broke = { calls: [...make, ["Bash", {}]] };
  it.each(["alone", "audited"] as const)("gets no other round after breaking a rule, and what it stored is kept (%s)", async (how) => {
    const p = project(undefined, clip()); seats([broke, { calls: [...read, look, patch, answer("fixed")] }], [{ calls: [...read, look, audit("fix", [finding])] }]);
    const events = await lines(await begin(p.id, how === "alone" ? alone : { ...alone, lineup })), rows = runsOf(p.id);
    expect([rows[0]!.status, rows.map((r) => r.role)]).toEqual(["failed", how === "alone" ? ["maker"] : ["maker", "auditor"]]);
    expect([story(events).at(-1), motion().project(p.id)!.revision]).toEqual([how === "alone" ? "done: null" : "done: open", 1]);
    expect(events.at(-1)).toMatchObject({ note: expect.stringMatching(/The run was stopped: /) });
  }, 60_000);
  it("still gets its round when its program only failed as it ended", async () => {
    const p = project(undefined, clip()); seats([{ calls: make, cutOff: true }, { calls: [...read, look, patch] }], []);
    await lines(await begin(p.id, alone)); expect(runsOf(p.id).length).toBe(2);
  }, 60_000);
  it("is told as stopped while the match is measured, when an interaction that was asked for is still to be made", async () => {
    const p = project(undefined, clip()), { emit } = MotionRunLog.prototype; seats([{ calls: make }, { calls: [...read, look, patch] }], []);
    // Right after its first round, so while the score is on its way.
    vi.spyOn(MotionRunLog.prototype, "emit").mockImplementation(function (this: MotionRunLog, e) { emit.call(this, e); if (e.type === "seat" && e.status === "Done") queueMicrotask(() => queueMicrotask(() => { for (const l of motionGlobals().loops.values()) l.stop("stopped"); })); });
    const all = await lines(await begin(p.id, alone)); vi.restoreAllMocks();
    expect([story(all).at(-1), runsOf(p.id).length]).toEqual(["error: stopped", 1]);
  }, 60_000);
  it.each(["alone", "audited"] as const)("gets no other round when its program is stopped at its time limit after it said it was done (%s)", async (how) => {
    const p = project(undefined, clip()); seats([{ calls: make, exit: 124, lingerMs: 1500 }, { calls: [...read, look, patch, answer("fixed")] }], [{ calls: [...read, look, audit("fix", [finding])] }]);
    const events = await lines(await begin(p.id, how === "alone" ? alone : { ...alone, lineup }));
    expect([runsOf(p.id).filter((r) => r.role === "maker").length, story(events).at(-1)]).toEqual([1, how === "alone" ? "done: null" : "done: open"]); expect(events.at(-1)).toMatchObject({ note: expect.stringContaining("time limit") });
  }, 60_000);
  it("is told as stopped when that comes between its two rounds, and not as done", async () => {
    const p = project(undefined, clip()); seats([{ calls: make }, { calls: [...read, look, patch] }], []);
    const { instructions } = MotionStore.prototype;
    // Stopped just after it was decided that the maker goes on, while the processes of its first round may still end.
    vi.spyOn(MotionStore.prototype, "instructions").mockImplementation(function (this: MotionStore, id) {
      if (runsOf(p.id)[0]!.status !== "running") queueMicrotask(() => { for (const l of motionGlobals().loops.values()) l.stop("stopped"); });
      return instructions.call(this, id);
    });
    const all = await lines(await begin(p.id, alone)); vi.restoreAllMocks();
    expect(story(all).at(-1)).toMatch(/stopped/); expect(runsOf(p.id).length).toBe(1);
  }, 60_000);
});

describe.skipIf(!resolveFfmpeg())("a check that does not come to its end", () => {
  it("counts for nothing, even with a report, when its run broke a rule", async () => {
    const p = project(undefined, clip()); seats([{ calls: make }], [{ calls: [...read, look, audit("pass")], extraTools: ["Bash"] }]);
    const events = await lines(await begin(p.id, { lineup }));
    expect(story(events).slice(-1)).toEqual(["done: unfinished"]); expect(story(events).some((s) => s.startsWith("audit of"))).toBe(false);
    expect([views(p.id), runsOf(p.id)[1]!.status]).toEqual([[[1, "unfinished", null]], "failed"]);
  }, 60_000);
  it("counts for nothing, even with a report, when the auditor stopped with an error", async () => {
    const p = project(undefined, clip()); seats([{ calls: make }], [{ calls: [...read, look, audit("pass")], cutOff: true }]);
    const events = await lines(await begin(p.id, { lineup }));
    expect(story(events).slice(-2)).toEqual(["auditor Did not finish", "done: unfinished"]);
    expect([views(p.id), runsOf(p.id).map((r) => r.status)]).toEqual([[[1, "unfinished", null]], ["done", "failed"]]);
    // Nor does it count for someone who comes back after a restart of the server.
    for (const l of motionGlobals().loops.values()) await l.settled; motionGlobals().loops.clear();
    const later = story(await lines(await watch(p.id))); expect(later.at(-1)).toBe("done: unfinished"); expect(later.some((s) => s.startsWith("audit of"))).toBe(false);
  }, 60_000);
  it("keeps the maker's version, and never calls it checked", async () => {
    const p = project(undefined, clip()); seats([{ calls: make }], [{ calls: read }]);
    const events = await lines(await begin(p.id, { lineup }));
    expect(story(events).slice(-3)).toEqual(["auditor Working", "auditor Did not finish", "done: unfinished"]);
    expect(events.at(-1)).toMatchObject({ note: expect.stringMatching(/^The check did not finish\. The agent finished without/) });
    expect(views(p.id)).toEqual([[1, "unfinished", null]]);
    for (const l of motionGlobals().loops.values()) await l.settled; motionGlobals().loops.clear();
    expect(story(await lines(await watch(p.id))).at(-1)).toBe("done: unfinished");
  }, 60_000);
  it("one Stop ends the auditor too, and nothing else starts", async () => {
    const p = project(undefined, clip()), dirs = seats([{ calls: make }], [{ calls: [read[0]!], hang: true }]), all = begin(p.id, { lineup }).then(lines);
    await until(() => { try { readFileSync(`${dirs.auditor}/pids.json`); return true; } catch { return false; } }, 20_000);
    expect(await (await end(p.id)).json()).toEqual({ stopped: true });
    expect(story(await all).slice(-2)).toEqual(["auditor Stopped", "error: stopped"]);
    const [, , mcp] = JSON.parse(readFileSync(`${dirs.auditor}/pids.json`, "utf8")) as number[];
    expect(() => process.kill(mcp!, 0)).toThrow();
    expect([runsOf(p.id).map((r) => r.status), openProject(scope(), p.id).run, views(p.id)]).toEqual([["done", "stopped"], null, [[1, "unfinished", null]]]);
  }, 60_000);
  it("an edit between two seats ends it: the next one never starts", async () => {
    const p = project(undefined, clip()), emit = MotionRunLog.prototype.emit; seats([{ calls: make }], [{ calls: read }]);
    const spy = vi.spyOn(MotionRunLog.prototype, "emit").mockImplementation(function (this: MotionRunLog, e) { emit.call(this, e); if (e.type === "seat" && e.role === "maker" && e.status === "Done") editProject(scope(), p.id, 1, { op: "copy", target: { slot: "words" }, value: "Mine" }); });
    try {
      const events = await lines(await begin(p.id, { lineup }));
      expect(story(events).slice(-2)).toEqual(["maker Done", "error: stale"]);
      expect(events.at(-1)).toMatchObject({ message: expect.stringMatching(/changed to revision 2.*is kept/) });
      expect([runsOf(p.id).length, views(p.id)]).toEqual([1, [[1, "unfinished", null], [2, null, null]]]);
    } finally { spy.mockRestore(); }
  }, 60_000);
  it("says before the maker starts that the auditor cannot run", async () => {
    vi.stubEnv("STASH_CLAUDE_BIN", "/nowhere/claude");
    const p = project(); seats([{ calls: make }], []);
    const res = await begin(p.id, { lineup });
    expect([res.status, motion().lastRun(p.id)]).toEqual([503, null]);
  });
});

describe("a report", () => {
  it("is refused when a finding names no part of the piece or a time outside it, with every reason at once", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const r = informed(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }), report = (findings: unknown[], verdict = "fix") => send(r, "motion_report_audit", { verdict, summary: "", findings });
    const bad = await report([finding, { ...finding, part: "logo" }, { ...finding, part: "title.7" }, { ...finding, t: 1001 }]);
    expect(bad.status).toBe(422);
    for (const s of ['finding 2: the piece has no part "logo"', 'finding 3: the piece has no part "title.7"', "finding 4: 1001 ms is after the end of the piece, which lasts 1000 ms", "the parts are: card, title (its members title.0 to title.6), other"]) expect(bad.error).toContain(s);
    expect(bad.error).not.toContain("finding 1");
    expect((await report([])).error).toContain("no finding to work on");
    expect(motion().run(r.run.id)!.audit).toBeNull();
    expect((await report([{ ...finding, part: "title.6" }])).status).toBe(200);
  });
  it("stays inside the selection the maker was held to", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const r = informed(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1, selection: ["card"] }), report = (part: string) => send(r, "motion_report_audit", { verdict: "fix", summary: "", findings: [{ ...finding, part }] });
    expect((await report("other")).error).toContain('"other" is not one of the parts the maker could change');
    expect((await report("title.2")).status).toBe(200);
  });
  it("starts from a brief with the maker's own report, the server's remarks and how to compare", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec({ report: { recreated: ["The card and its shine"], reused: [], notRecreated: [], confidence: "high" } }) });
    const n = pageCount(motion().project(p.id)!), r = run(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }), pages = await Promise.all(Array.from({ length: n + 1 }, async (_, i) => (await send(r, "motion_get_brief", { page: i + 1 })).text ?? "")), text = pages.join("\n");
    for (const s of ["HOW TO COMPARE", "What the maker says of its own work", "The card and its shine", "second measurements"]) expect(text).toContain(s);
    expect(text).not.toContain("CHANGES (motion_patch_spec)");
  });
});

it.skipIf(!resolveFfmpeg() || !resolveChromium())("shows an auditor the video and the piece side by side, at one scale and the same times", async () => {
  const p = project(undefined, clip()), plain = spec({ background: "#ff0000" });
  await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: plain });
  const r = run(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }), out = await send(r, "motion_view_frames", { timesMs: [0, 520, 900, 950] });
  expect([out.status, out.images?.length]).toEqual([200, 2]);
  expect(out.text).toContain("1 = 0 ms, 2 = 500 ms, 3 = 900 ms, 4 = 900 ms");
  const img = sharp(Buffer.from(out.images![1]!.data, "base64")), { width, height } = await img.metadata(), { data, info } = await img.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [...data.subarray((Math.round(y) * info.width + Math.round(x)) * info.channels, (Math.round(y) * info.width + Math.round(x)) * info.channels + 3)];
  // The lower right of each side: white in the video by then, red in the piece.
  expect(at(width! * 0.4, height! - 14).every((v) => v > 230)).toBe(true);
  const [red, green, blue] = at(width! * 0.85, height! - 14); expect([red! > 200, green! < 60, blue! < 60]).toEqual([true, true, true]);
  expect(motion().run(r.run.id)!.framesSeen).toEqual([[0, 500, 900, 900]]);
  // A maker's first run still sees the video alone.
  expect((await send(run(p.id, { baseRevision: 1 }), "motion_view_frames", { timesMs: [0] })).text).toContain("One picture with 1 frame");
}, 60_000);
