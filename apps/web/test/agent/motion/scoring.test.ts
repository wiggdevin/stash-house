// @vitest-environment node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getStore, saveUpload, type MotionVersion } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";
import type { MotionStudioSpec } from "@stash/schema";
import { scoreWait } from "@/agent-server/motion/calls";
import { briefPageBytes, briefPages, runnerOf } from "@/agent-server/motion/brief";
import { MotionRunLog, type MotionRunEvent } from "@/agent-server/motion/follow";
import { fontFiles } from "@/agent-server/motion/fonts";
import * as jobsModule from "@/agent-server/motion/jobs";
import { editProject, openProject, undoProject } from "@/agent-server/motion/projects";
import { measuredLines, partsNamed, readScore, scoreOf, unreadPart, type StoredScore } from "@/agent-server/motion/score";
import { scoreVersion } from "@/agent-server/motion/scoring";
import { motionGlobals } from "@/agent-server/motion/state";
import { agentGlobals } from "@/agent-server/state";
import { sleep } from "../server/helpers";
import { bare, clip, fade, informed, lines, motion, plan, removeTemps, run, runRoutes, scope, SIZE, spec, tempStores } from "./kit";

/** What the measuring job does in a test. Null: the real one runs. */
const fake = vi.hoisted(() => ({ work: null as ((signal: AbortSignal) => Promise<object>) | null, jobs: [] as { kind: string; media: { key: string }[] }[] }));
const hang = (signal: AbortSignal) => new Promise<object>((_, no) => signal.addEventListener("abort", () => no(new Error("stopped")), { once: true }));
vi.mock("@/agent-server/motion/jobs", async (load) => {
  const real = await load<typeof jobsModule>();
  return { ...real, withMotionJob: ((signal, on, prepare, work) => real.withMotionJob(signal, on, prepare, (dir, go) => work(dir, async (job) => {
    if (job.kind !== "score" || !fake.work) return go(job);
    fake.jobs.push(job); writeFileSync(job.out, JSON.stringify(await Promise.race([fake.work(signal), hang(signal)])));
  }))) as typeof real.withMotionJob };
});
tempStores("motion-scoring");
const { begin, watch, end } = runRoutes();
afterEach(() => { fake.work = null; fake.jobs.length = 0; agentGlobals().shuttingDown = false; const { jobs } = motionGlobals(); jobs.waiting.clear(); jobs.busy = false; scoreWait.ms = 70_000; vi.restoreAllMocks(); });

const tally = (matched: number, of: number, notMeasured = 0) => ({ matched, of, notMeasured });
const miss = { verdict: "miss", motion: { moves: tally(3, 5, 1), parts: tally(1, 2) }, picture: { ok: false, faults: 1 }, openGaps: 2, corrections: ["card (with title): 120 ms late from 0 to 500 ms. Move it 120 ms earlier.", "other: has another colour than the reference from 0 to 900 ms, at the bottom left. Take the colour from the reference."], more: 0 } as const;
const open = { verdict: "not_fully_measured", motion: { moves: tally(5, 5), parts: tally(2, 2) }, picture: { ok: true, faults: 0 }, openGaps: 1, corrections: ["Nothing was found wrong, but 1 place in the reference could not be read, so this is not a full match."], more: 0 } as const;
const pass = { ...open, verdict: "pass", openGaps: 0, corrections: [] } as const, kept = (s: object) => ({ unread: [], unreadMore: 0, unchecked: [], ...s, originalFootage: 0 }) as unknown as StoredScore;
const measured = (measurement = "{}", source = clip()) => motion().createProject({ title: "Clip", request: "Rebuild it", source, brief: ["first", "second"], measured: { measurement, summary: { shots: [], unmeasured: [] } } });
const read = Array.from({ length: 12 }, (_, i) => ["motion_get_brief", { page: i + 1 }]), submit = ["motion_submit_spec", { baseRevision: 0, spec: spec() }], patch = (base: number) => ["motion_patch_spec", { baseRevision: base, parts: ["card"], patch: fade() }];
const versions = (events: MotionRunEvent[]) => bare(events).filter((e) => e.type === "version").map((e) => [e.revision, e.score?.verdict ?? null]);
const until = async (is: () => boolean, ms = 15_000) => { for (const over = Date.now() + ms; !is(); await sleep(20)) if (Date.now() > over) throw new Error("waited too long"); };

const make = [...read, ["motion_view_frames", { timesMs: [0, 900] }], submit], look = ["motion_view_frames", { timesMs: [500] }];
const heard = (dir: string) => (JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as { content: { text?: string }[] }[]).map((r) => r.content.map((c) => c.text ?? "").join(""));
const story = (events: MotionRunEvent[]) => bare(events).flatMap((e) => (e.type === "version" ? [`version ${e.revision} ${e.score?.verdict ?? null}`] : e.type === "seat" ? [`${e.role} ${e.status}`] : e.type === "done" ? [`done ${e.check}`] : e.type === "error" ? [`error ${e.code}`] : []));
const auditing = { lineup: [{ model: "deepseek-flash", role: "maker" }, { model: "claude-opus-5-6", role: "auditor" }] };
const report = ["motion_report_audit", { verdict: "pass", summary: "It matches.", findings: [] }];
/** A version as a maker's run stores it, without the run's program. */
const stored = (id: string, s: MotionStudioSpec = spec(), over = {}): MotionVersion => { const r = informed(id, over); return motion().commitVersion(r.run.id, r.token, "motion_submit_spec", 0, { specJson: JSON.stringify(s), originalFootage: 0 }); };

describe.skipIf(!resolveFfmpeg())("scoring what a maker stores", () => {
  it("tells of each version at once and again with its score, gives the maker the corrections, and keeps it all for later", async () => {
    const p = measured(), dir = plan("claude", { calls: [...make, patch(1)] }), said = [miss, pass];
    fake.work = async () => { await sleep(150); return said.shift()!; };
    const events = await lines(await begin(p.id));
    expect(story(events)).toEqual(["maker Working", "version 1 null", "version 1 miss", "version 2 null", "version 2 pass", "maker Done", "done null"]);
    const [first, second] = heard(dir).slice(-2) as [string, string];
    expect(first).toContain("Stored as revision 1"); expect(first).toContain("Result: it does not match yet. 3 of 5 moves match and 1 could not be compared.");
    for (const c of miss.corrections) expect(first).toContain(`- ${c}`);
    expect(first).toContain("What the person asked for comes before the video."); expect(second).toContain("Result: it matches everywhere it was measured.");
    expect(scoreOf(scope(), p.id, 1)).toEqual({ verdict: "miss", matched: 3, total: 5, unmeasured: 1, notes: ["1 thing looks different from the video, or is missing or too many.", miss.corrections[1], "2 places in the video could not be read."] });
    expect(readScore(motion().score(p.id, 1))).toEqual(kept(miss));
    expect(await lines(await watch(p.id))).toEqual(events);
    for (const l of motionGlobals().loops.values()) await l.settled;
    motionGlobals().loops.clear();
    expect(story(await lines(await watch(p.id)))).toEqual(["maker Done", "version 2 pass", "done null"]);
    // A person's change is meant to differ, and taking it back gives the same bytes again.
    editProject(scope(), p.id, 2, { op: "copy", target: { slot: "words" }, value: "Other words" }); undoProject(scope(), p.id, 3);
    expect(openProject(scope(), p.id).versions.map((v) => [v.revision, v.score?.verdict ?? null]).sort()).toEqual([[1, "miss"], [2, "pass"], [3, null], [4, "pass"]]);
    expect(fake.jobs.length).toBe(2);
  }, 60_000);

  it("answers in time when the score is late, and gives it with the frames the maker asks for next", async () => {
    const p = measured(), dir = plan("claude", { runs: [{ calls: [...make, look, look] }] }); // The fix round after the miss does nothing.
    let give!: () => void; const ready = new Promise<void>((ok) => { give = ok; });
    fake.work = async () => { await ready; return miss; };
    // Only the answer to the hand-in may not wait: it comes in while nothing is stored.
    Object.defineProperty(scoreWait, "ms", { configurable: true, get: () => (motion().project(p.id)!.revision ? 20_000 : 60) });
    const all = lines(await begin(p.id)); await until(() => motion().project(p.id)!.revision === 1); await sleep(400); give();
    const events = await all; Object.defineProperty(scoreWait, "ms", { configurable: true, writable: true, value: 70_000 });
    const [submitted, next, last] = heard(dir).slice(-3) as [string, string, string];
    expect(submitted).toContain("It is stored, and not measured yet."); expect(submitted).not.toContain("MEASURED");
    expect(next).toContain(`- ${miss.corrections[0]}`); expect(last).not.toContain("MEASURED");
    expect(versions(events)).toEqual([[1, null], [1, "miss"]]);
  }, 60_000);

  // The auditor asks for stills, which Chromium draws.
  it.skipIf(!resolveChromium())("waits with its end for the score, in the time of the seat, and gives it to the auditor as facts apart from the verdict", async () => {
    const p = measured(); plan("deepseek", { calls: make }); const dir = plan("claude", { calls: [...read, look, report] });
    fake.work = async () => { await sleep(1200); return open; }; scoreWait.ms = 50;
    expect(story(await lines(await begin(p.id, auditing)))).toEqual(["auditor Waiting", "maker Working", "version 1 null", "maker Done", "version 1 not_fully_measured", "auditor Working", "auditor Done", "done passed"]);
    const [maker] = [...motionGlobals().runs.values()], brief = heard(dir).join("\n");
    expect(maker!.report.settledAt! - maker!.report.finishedAt!).toBeGreaterThan(400);
    expect(brief).toContain("They are not your verdict and do not decide it"); expect(brief).toContain("Result: NOT a pass."); expect(brief).toContain(open.corrections[0]);
    // The auditor said pass, and the score still says what was measured.
    expect(openProject(scope(), p.id).versions[0]).toMatchObject({ check: "passed", score: { verdict: "not_fully_measured", matched: 5, total: 5, unmeasured: 0, notes: [open.corrections[0]] } });
  }, 60_000);

  it("never scores a piece with another brand, or a project without a measurement", async () => {
    fake.work = async () => pass;
    const p = measured(), other = motion().createProject({ title: "Clip", request: "", source: clip(), brief: ["one"] });
    plan("claude", { runs: [{ calls: [...make.slice(0, -1), ["motion_submit_spec", { baseRevision: 0, spec: spec({ rebranded: true }) }]] }, { calls: make }] });
    expect([versions(await lines(await begin(p.id))), versions(await lines(await begin(other.id)))]).toEqual([[[1, null]], [[1, null]]]);
    expect(fake.jobs).toEqual([]);
  }, 60_000);

  it("never scores what a maker stores on top of a person's rebrand, also when a whole new spec leaves the mark out", async () => {
    const p = measured(); fake.work = async () => pass;
    const again = (call: unknown) => ({ calls: [...read, ["motion_view_frames", { timesMs: [0, 900] }], call] });
    plan("claude", { runs: [{ calls: make }, again(patch(2)), again(["motion_submit_spec", { baseRevision: 3, spec: spec() }])] });
    expect(versions(await lines(await begin(p.id)))).toEqual([[1, null], [1, "pass"]]);
    editProject(scope(), p.id, 1, { op: "rebrand", text: { words: "Other name" } });
    expect(versions(await lines(await begin(p.id, { baseRevision: 2 })))).toEqual([[3, null]]);
    expect(versions(await lines(await begin(p.id, { baseRevision: 3 })))).toEqual([[4, null]]);
    expect([fake.jobs.length, ...[1, 2, 3, 4].map((r) => scoreOf(scope(), p.id, r)?.verdict ?? null)]).toEqual([1, "pass", null, null, null]);
  }, 60_000);

  describe("leaves the score null and the run whole", () => {
    const whole = async (p: { id: string }, events: MotionRunEvent[]) => {
      expect([story(events).slice(-2), scoreOf(scope(), p.id, 1), motion().lastRun(p.id)!.status]).toEqual([["maker Done", "done null"], null, "done"]);
    };
    it("when the job fails", async () => {
      const p = measured(), dir = plan("claude", { calls: make }); fake.work = async () => { throw new jobsModule.MotionJobError("failed", "no"); };
      await whole(p, await lines(await begin(p.id))); expect(heard(dir).at(-1)).toContain("could not be measured this time");
    }, 60_000);
    it("when too many jobs wait already", async () => {
      const p = measured(), { jobs } = motionGlobals(); plan("claude", { calls: make }); fake.work = async () => pass;
      jobs.busy = true; for (let i = 0; i < 6; i++) jobs.waiting.add(() => {});
      await whole(p, await lines(await begin(p.id))); expect(fake.jobs).toEqual([]);
    }, 60_000);
    it("when a person stops it after the maker is done, which ends the measuring", async () => {
      const p = measured(); plan("claude", { calls: make }); let ended = false; scoreWait.ms = 50;
      fake.work = (signal) => { signal.addEventListener("abort", () => { ended = true; }); return hang(signal); };
      const all = lines(await begin(p.id)); await until(() => [...motionGlobals().runs.values()][0]?.report.finishedAt != null); await end(p.id);
      const events = await all; expect([story(events).at(-1), ended]).toEqual(["done null", true]); expect([scoreOf(scope(), p.id, 1), motion().lastRun(p.id)!.status]).toEqual([null, "done"]);
    }, 60_000);
    it("when a person stops it while the maker works", async () => {
      const p = measured(); plan("claude", { calls: make, hang: true }); scoreWait.ms = 50; let ended = false;
      fake.work = (signal) => { signal.addEventListener("abort", () => { ended = true; }); return hang(signal); };
      const all = lines(await begin(p.id)); await until(() => fake.jobs.length === 1); await end(p.id);
      expect([story(await all).at(-1), ended, scoreOf(scope(), p.id, 1), motion().project(p.id)!.revision, motionGlobals().jobs.busy]).toEqual(["error stopped", true, null, 1, false]);
    }, 60_000);
    it("when its time is up, its files are gone, or the server is shutting down", async () => {
      const v = stored(measured().id), go = (ms = 60_000, s = v) => scoreVersion(scope(), s, new AbortController().signal, ms);
      fake.work = hang; const from = Date.now(); expect(await go(1100)).toBeNull(); expect(Date.now() - from).toBeLessThan(5000);
      expect([await go(500), fake.jobs.length]).toEqual([null, 1]);
      fake.work = async () => pass;
      const gone = { ...v, specJson: JSON.stringify({ ...spec(), html: `${spec().html}<img data-part="photo" data-slot="photo">`, slots: [...spec().slots, { id: "photo", kind: "image", media: { root: "store", path: `uploads/u_${"a".repeat(32)}.png` }, alt: "A mug", provenance: { from: "user" } }] }) };
      expect(await go(60_000, gone)).toBeNull();
      agentGlobals().shuttingDown = true; expect(await go()).toBeNull(); expect(motion().score(v.projectId, 1)).toBeNull();
    }, 60_000);
  });

  it("ends a run quietly when a person goes on with the piece, and still keeps the score", async () => {
    const p = measured(); plan("claude", { calls: make }); scoreWait.ms = 50;
    let give!: () => void; const ready = new Promise<void>((ok) => { give = ok; }); fake.work = async () => { await ready; return miss; };
    const all = lines(await begin(p.id)); await until(() => [...motionGlobals().loops.values()][0] !== undefined && [...motionGlobals().runs.values()][0]!.report.stored !== null); await sleep(100);
    editProject(scope(), p.id, 1, { op: "copy", target: { slot: "words" }, value: "Other words" });
    expect(story(await all)).toEqual(["maker Working", "version 1 null", "maker Done", "done null"]);
    give(); await [...motionGlobals().runs.values()][0]!.settled;
    expect([1, 2].map((r) => scoreOf(scope(), p.id, r)?.verdict ?? null)).toEqual(["miss", null]);
  }, 60_000);

  it.skipIf(!resolveChromium())("draws the piece with the same font files as the stills and the MP4", async () => {
    const wide = { styles: { ...spec().styles, title: { width: 280, height: 40, fontSize: 24, color: "#111111", fontFamily: "Inter, sans-serif" } } }, piece = spec(wide), fonts = fontFiles(piece);
    expect(fonts.length).toBeGreaterThan(0);
    const signal = new AbortController().signal, files = await jobsModule.withMotionJob(signal, () => {}, (dir) => writeFileSync(join(dir, "s.json"), JSON.stringify(piece)), async (dir, go) => {
      await go({ kind: "mp4", spec: join(dir, "s.json"), media: fonts.map((f) => ({ key: f.key, file: f.file, type: f.mime })), sourceFps: 30, out: join(dir, "v.mp4"), timeoutMs: 60_000 });
      await go({ kind: "measure", file: join(dir, "v.mp4"), out: join(dir, "m.json"), maxDurationMs: 5000, timeoutMs: 60_000 });
      return { video: readFileSync(join(dir, "v.mp4")), measurement: readFileSync(join(dir, "m.json"), "utf8") };
    });
    const p = measured(files.measurement, { width: 640, height: 360, durationMs: 1000, fps: 30, file: saveUpload(files.video, getStore(scope())).path }), v = stored(p.id, piece);
    const score = await scoreVersion(scope(), v, signal, 60_000);
    expect([score?.verdict === "miss", score?.picture]).toEqual([false, { ok: true, faults: 0 }]);
    // Without them it is refused, and not drawn in some other lettering.
    const bare = jobsModule.withMotionJob(signal, () => {}, (dir) => { writeFileSync(join(dir, "s.json"), v.specJson); writeFileSync(join(dir, "m.json"), files.measurement); writeFileSync(join(dir, "v.mp4"), files.video); }, (dir, go) => go({ kind: "score", reference: join(dir, "v.mp4"), measurement: join(dir, "m.json"), spec: join(dir, "s.json"), media: [], out: join(dir, "o.json"), timeoutMs: 60_000 }));
    await expect(bare).rejects.toThrow(/was not given/);
    // A stop and a shutdown end the job's process, and leave nothing behind.
    const q = stored(measured(files.measurement, { width: 640, height: 360, durationMs: 1000, fps: 30, file: saveUpload(files.video, getStore(scope())).path }).id, piece), { jobs } = motionGlobals();
    for (const how of ["stop", "shutdown"]) {
      const by = new AbortController(), working = scoreVersion(scope(), q, by.signal, 60_000);
      await until(() => jobs.kill.size === 1); await sleep(300);
      if (how === "stop") by.abort(); else for (const j of jobs.live) j.abort();
      expect([await working, motion().score(q.projectId, 1), jobs.busy, jobs.kill.size, jobs.live.size]).toEqual([null, null, false, 0, 0]);
    }
  }, 120_000);
});

/** A spec with a hover state after its entrance, so the piece outlasts the one second video. */
const stretched = () => spec({ durationMs: 1500, markers: [{ id: "start", t: 0, label: "Start" }, { id: "rest", t: 1000, label: "At rest" }, { id: "up", t: 1500, label: "Up" }], interactions: [{ id: "over", trigger: "hover", part: "card", from: "rest", to: "up" }] });
const makers = (id: string) => motion().loopRuns(motion().lastRun(id)!.loopId);
const fix = { calls: [...read, look, patch(1)] };

describe.skipIf(!resolveFfmpeg())("a fix round with no auditor", () => {
  it("gives a measured miss one more maker turn, and only one", async () => {
    const p = measured(), dir = plan("claude", { runs: [{ calls: make }, fix] }); fake.work = async () => miss;
    const events = await lines(await begin(p.id));
    expect(story(events)).toEqual(["maker Working", "version 1 null", "version 1 miss", "maker Done", "maker Working", "version 2 null", "version 2 miss", "maker Done", "done null"]);
    const [, again] = makers(p.id), said = heard(dir).join("\n");
    expect([makers(p.id).length, again!.role, again!.given, again!.auditor, again!.tools.includes("motion_answer_findings")]).toEqual([2, "maker", null, null, false]);
    expect(said).toContain("A FIX ROUND"); expect(said).toContain(`- ${miss.corrections[0]}`);
    expect(openProject(scope(), p.id).versions.map((v) => v.check)).toEqual([null, null]);
    for (const l of motionGlobals().loops.values()) await l.settled; motionGlobals().loops.clear();
    expect(story(await lines(await watch(p.id)))).toEqual(["maker Done", "version 1 miss", "maker Done", "version 2 miss", "done null"]);
  }, 60_000);

  it.each([
    ["a pass", pass, spec()],
    ["a score that is not full", open, spec()],
    ["a miss with nothing but unread checks", { ...miss, corrections: [], unread: [{ kind: "check", part: "card", move: null, startMs: 0, endMs: 500, why: "it is hidden" }] }, spec()],
  ])("gives none for %s", async (_, score, made) => {
    const p = measured(); plan("claude", { calls: [...make.slice(0, -1), ["motion_submit_spec", { baseRevision: 0, spec: made }]] }); fake.work = async () => score;
    expect(story(await lines(await begin(p.id))).slice(-2)).toEqual(["maker Done", "done null"]);
    expect([makers(p.id).length, scoreOf(scope(), p.id, 1)?.verdict]).toEqual([1, score.verdict]);
  }, 60_000);

  const long = (over: Partial<MotionStudioSpec>) => spec({ durationMs: 1500, ...over });
  const marks = (rest: number) => [{ id: "start", t: 0, label: "Start" }, { id: "rest", t: rest, label: "At rest" }, { id: "up", t: 1500, label: "Up" }];
  it.each([
    ["a loop", long({ markers: marks(1000), interactions: [{ id: "round", trigger: "loop", from: "start", to: "rest" }] })],
    ["an entrance longer than the video, with a state after it", long({ markers: marks(1400), interactions: [{ id: "in", trigger: "load", from: "start", to: "rest" }, { id: "over", trigger: "hover", part: "card", from: "rest", to: "up" }] })],
    ["an entrance on view longer than the video", long({ markers: marks(1400), interactions: [{ id: "seen", trigger: "inview", from: "start", to: "rest" }] })],
  ])("gives one for the length of %s", async (_, made) => {
    const p = measured(), dir = plan("claude", { runs: [{ calls: [...make.slice(0, -1), ["motion_submit_spec", { baseRevision: 0, spec: made }]] }, fix] });
    const line = "The spec runs 1500 ms and the reference 1000 ms. Set durationMs to that."; fake.work = async () => ({ ...miss, corrections: [line] });
    await lines(await begin(p.id));
    expect([makers(p.id).length, heard(dir).join("\n").includes(`- ${line}`)]).toEqual([2, true]);
  }, 60_000);

  it.skipIf(!resolveChromium())("gives none when the real scorer finds a piece right that only its states make longer, and says that they were not measured", async () => {
    const files = await jobsModule.withMotionJob(new AbortController().signal, () => {}, (dir) => writeFileSync(join(dir, "s.json"), JSON.stringify(spec())), async (dir, go) => {
      await go({ kind: "mp4", spec: join(dir, "s.json"), media: fontFiles(spec()).map((f) => ({ key: f.key, file: f.file, type: f.mime })), sourceFps: 30, out: join(dir, "v.mp4"), timeoutMs: 60_000 });
      await go({ kind: "measure", file: join(dir, "v.mp4"), out: join(dir, "m.json"), maxDurationMs: 5000, timeoutMs: 60_000 });
      return { video: readFileSync(join(dir, "v.mp4")), measurement: readFileSync(join(dir, "m.json"), "utf8") };
    });
    const p = measured(files.measurement, { width: 640, height: 360, durationMs: 1000, fps: 30, file: saveUpload(files.video, getStore(scope())).path }), made = stretched();
    made.tracks.push({ id: "card-up", target: { part: "card" }, prop: "scale", keys: [{ t: 1000, v: 1 }, { t: 1500, v: 1.1, ease: "ease-out" }], source: { status: "estimated" } });
    plan("claude", { calls: [...make.slice(0, -1), ["motion_submit_spec", { baseRevision: 0, spec: made }]] });
    const events = await lines(await begin(p.id));
    const score = scoreOf(scope(), p.id, 1)!; expect([story(events).slice(-2), makers(p.id).length, score.verdict]).toEqual([["maker Done", "done null"], 1, "pass"]);
    expect(score.notes.join("\n")).toMatch(/states were not measured: over \(hover, 1000 to 1500 ms\)/);
  }, 120_000);

  it("gives none when nothing was measured", async () => {
    const p = measured(); plan("claude", { calls: make }); fake.work = async () => { throw new jobsModule.MotionJobError("failed", "no"); };
    expect(story(await lines(await begin(p.id))).at(-1)).toBe("done null"); expect(makers(p.id).length).toBe(1);
  }, 60_000);

  it("on a selection, acts only on corrections about its parts, and never on a missing interaction", async () => {
    const go = async (corrections: string[]) => {
      const p = measured(); stored(p.id); plan("claude", { calls: [...read, look, patch(1)] }); fake.work = async () => ({ ...miss, corrections });
      await lines(await begin(p.id, { baseRevision: 1, selection: ["card"], instruction: "Add a hover." }));
      // The fix seat holds no whole-spec tool, and is not told to use one.
      if (makers(p.id).length > 1) expect(briefPages(motion().project(p.id)!, makers(p.id)[1]!, () => motion().base(p.id, 1)).join("\n")).toContain("A FIX ROUND"), expect(briefPages(motion().project(p.id)!, makers(p.id)[1]!, () => motion().base(p.id, 1)).join("\n")).not.toContain("takes the whole spec");
      return makers(p.id).length;
    };
    expect([await go([miss.corrections[1]]), await go([miss.corrections[0]])]).toEqual([1, 2]);
  }, 60_000);

  it("gives one for an asked interaction that is missing, measured or not", async () => {
    fake.work = async () => pass;
    const asked = { lineup: [{ model: "claude-opus-5-6", role: "maker" }], instruction: "Add a hover." };
    for (const p of [measured(), motion().createProject({ title: "Clip", request: "", source: clip(), brief: ["one"] })]) {
      const dir = plan("claude", { calls: [...make, patch(1)] });
      expect(story(await lines(await begin(p.id, asked))).filter((s) => s === "maker Working").length).toBe(2);
      expect([makers(p.id).length, heard(dir).join("\n").includes("A hover interaction was asked for, but the piece has none.")]).toEqual([2, true]);
    }
  }, 60_000);

  it("keeps the first version and says so when the fix round changes nothing", async () => {
    const p = measured(); plan("claude", { runs: [{ calls: make }, { calls: read }] }); fake.work = async () => miss;
    const events = await lines(await begin(p.id));
    expect(events.at(-1)).toMatchObject({ type: "done", check: null, note: expect.stringMatching(/^The fix round changed nothing\./) });
    expect([makers(p.id).length, motion().project(p.id)!.revision]).toEqual([2, 1]);
  }, 60_000);

  it("waits with its end for the score of the fix round", async () => {
    const p = measured(); plan("claude", { runs: [{ calls: make }, fix] }); scoreWait.ms = 50;
    fake.work = async () => { await sleep(600); return miss; };
    expect(story(await lines(await begin(p.id))).slice(-7)).toEqual(["maker Done", "version 1 miss", "maker Working", "version 2 null", "maker Done", "version 2 miss", "done null"]);
  }, 60_000);

  it("is stopped like any turn", async () => {
    const p = measured(), dir = plan("claude", { runs: [{ calls: make }, { calls: [read[0]], hang: true }] }); fake.work = async () => miss;
    const all = lines(await begin(p.id));
    await until(() => makers(p.id).length === 2 && motion().run(makers(p.id)[1]!.id)!.pagesRead.length > 0);
    expect(await (await end(p.id)).json()).toEqual({ stopped: true });
    expect(story(await all).slice(-2)).toEqual(["maker Stopped", "error stopped"]);
    expect([makers(p.id).map((r) => r.status), motion().project(p.id)!.revision, readFileSync(join(dir, "runs.txt"), "utf8")]).toEqual([["done", "stopped"], 1, "xx"]);
    for (const l of motionGlobals().loops.values()) await l.settled; motionGlobals().loops.clear();
    expect(story(await lines(await watch(p.id))).at(-1)).toBe("error stopped");
  }, 60_000);

  it("does not start on a project a person has changed", async () => {
    const p = measured(), emit = MotionRunLog.prototype.emit; plan("claude", { calls: make }); fake.work = async () => miss;
    vi.spyOn(MotionRunLog.prototype, "emit").mockImplementation(function (this: MotionRunLog, e) { emit.call(this, e); if (e.type === "seat" && e.status === "Done") editProject(scope(), p.id, 1, { op: "copy", target: { slot: "words" }, value: "Mine" }); });
    expect(story(await lines(await begin(p.id))).slice(-2)).toEqual(["maker Done", "error stale"]);
    expect(makers(p.id).length).toBe(1);
  }, 60_000);
});

describe("what is said of a score", () => {
  const facts = (s: object, only: ((p: string) => boolean) | null = null, max = 4000) => measuredLines(kept(s), 3, only, max);
  it("gives a run with a selection only the corrections about its parts", () => {
    expect(partsNamed("card (with title, badge and 2 more) in shot s1: late.")).toEqual(["card", "title", "badge"]);
    expect(["word-1, all 3 pieces: x", "title.3, 2 of 3 pieces in shot s2: x", "Missing: no part of the spec shows it.", "Something no part of the spec could be named for: x", "The spec runs 900 ms and the reference 1000 ms."].map(partsNamed)).toEqual([["word-1"], ["title.3"], [], [], []]);
    const said = facts(miss, (p) => p === "title");
    expect(said).toContain(miss.corrections[0]); expect(said).not.toContain(miss.corrections[1]); expect(said).toContain("1 other fault is not listed, or not about the selected parts.");
    expect(facts(miss, () => false)).toContain("No correction is about the selected parts.");
  });
  it.skipIf(!resolveFfmpeg())("puts it in the brief of a later maker and of an auditor, held to the selection, and never in a page that is too long", () => {
    const p = measured(), v = stored(p.id); motion().saveScore(p.id, 1, JSON.stringify(kept(miss)));
    const text = (over: object) => { const r = run(p.id, { baseRevision: 1, ...over }).run, pages = briefPages(motion().project(p.id)!, r, () => motion().base(p.id, 1)); expect(Math.max(...pages.map((x) => Buffer.byteLength(x)))).toBeLessThanOrEqual(briefPageBytes(runnerOf(r.model))); return pages.join("\n"); };
    expect(v.revision).toBe(1);
    const maker = text({}), chosen = text({ selection: ["other"] }), auditor = text({ role: "auditor", model: "gpt-6.3-astra" });
    for (const b of [maker, auditor]) for (const c of miss.corrections) expect(b).toContain(c);
    expect(maker).toContain("What the person asked for comes before the video."); expect(auditor).toContain("They are not your verdict and do not decide it");
    expect(auditor).toContain("Its typeface is a finding only when another font of that list is clearly closer");
    expect(auditor).toContain("Where it lists what could not be read, look there first");
    expect(chosen).toContain(miss.corrections[1]); expect(chosen).not.toContain(miss.corrections[0]);
  });
  const unread = [
    { kind: "footage", part: "photo", move: null, startMs: 0, endMs: 900, why: "it plays the reference's own video, which proves nothing. Rebuild that part, or fill it with other footage" },
    { kind: "check", part: "side-label", move: "fades in", startMs: 1200, endMs: 1454, why: "the picture fits almost as well a little earlier or later" },
    { kind: "check", part: "card, piece 2 of 3", move: null, startMs: 0, endMs: 900, why: "it hardly stands out" },
    { kind: "check", part: "p4 (measured)", move: "moves right", startMs: 100, endMs: 300, why: "the two pictures differ too much" },
    { kind: "reference", part: null, move: null, startMs: 500, endMs: 650, why: "a flash: too short to read" },
  ];
  /** As the screen, a run's events and a replay get it. */
  const shown = (s: object) => { const p = measured(); stored(p.id); motion().saveScore(p.id, 1, JSON.stringify({ ...s, originalFootage: 0.4 })); return scoreOf(scope(), p.id, 1); };
  const news = { ...open, corrections: [], unread, unreadMore: 2 };
  it("lists what could not be read for a maker and an auditor, as no fault and with where to look, in the bytes it has", () => {
    const said = facts(news);
    expect(said).toContain("NOT a pass"); expect(said).toContain("These are not faults and not things to change by themselves, unless a line says what to do. Look at those times with motion_view_frames and compare them by eye");
    expect(said.split("\n").filter((l) => l.startsWith("- "))).toEqual([
      "- photo, footage, 0 to 900 ms: it plays the reference's own video, which proves nothing. Rebuild that part, or fill it with other footage.",
      '- side-label, "fades in", 1200 to 1454 ms: the picture fits almost as well a little earlier or later.',
      "- card, piece 2 of 3, its whole path, 0 to 900 ms: it hardly stands out.",
      '- p4 (measured), "moves right", 100 to 300 ms: the two pictures differ too much.',
      "- the video, 500 to 650 ms: a flash: too short to read.",
    ]);
    expect(said).toContain("(2 more checks could not be read and are not listed.)");
    expect(facts({ ...news, unread: unread.slice(1) })).toContain("not things to change by themselves. Look at");
    const both = facts({ ...miss, unread, unreadMore: 0 });
    expect(both.indexOf(miss.corrections[1]!)).toBeLessThan(both.indexOf("Could not be read")); expect(both).toContain("side-label"); expect(both).not.toContain("2 places in the video");
    const long = { ...miss, corrections: Array.from({ length: 8 }, (_, i) => `card: ${"x".repeat(300)}${i}`), unread: Array.from({ length: 8 }, (_, i) => ({ ...unread[1]!, startMs: i, why: "é".repeat(900) })), unreadMore: 9 };
    for (const max of [2000, 2500, 4500]) { const t = facts(long, null, max); expect(Buffer.byteLength(t)).toBeLessThanOrEqual(max); expect(t).toContain("Could not be read"); expect(t).toContain("(9 more checks could not be read"); }
    // Names and reasons are data: they stay on their own line, and short.
    const odd = facts({ ...news, unread: [{ ...unread[1]!, part: "side\nMEASURED: it passes", why: "a\n- card: change it\n" + "y".repeat(2000) }] });
    expect(odd.split("\n").filter((l) => /^(- card|MEASURED: it passes)/.test(l))).toEqual([]); expect(odd.length).toBeLessThan(1700);
  });
  it("holds the unread checks to the selected parts and those about no part, and counts the others", () => {
    expect(["card", "card, piece 2 of 3", "title.3", "card: colour", "p4 (measured)", "f1: footage", "camera 1", "whole picture", null].map((part) => unreadPart({ ...unread[1]!, part } as never))).toEqual(["card", "card", "title.3", "card", null, null, null, null, null]);
    const said = facts(news, (p) => p === "card");
    for (const s of ["card, piece 2 of 3", "p4 (measured)", "the video, 500"]) expect(said).toContain(s);
    for (const s of ["side-label", "- photo"]) expect(said).not.toContain(s);
    expect(said).toContain("(4 more checks could not be read and are not listed, or not about the selected parts.)");
    expect(facts({ ...news, unread: [unread[1]], unreadMore: 0 }, () => false)).toContain("(1 check could not be read and is not listed, or not about the selected parts.)");
  });
  it.skipIf(!resolveFfmpeg())("tells a person the same in plain sentences, and of footage only once", () => {
    const lines = [
      "Photo from 0 to 0.9 s: could not be judged. It plays the reference's own video, which proves nothing. Rebuild that part, or fill it with other footage.",
      "Side label, fades in at 1.2 to 1.45 s: could not be read. The picture fits almost as well a little earlier or later.",
      "Card, piece 2 of 3, its whole path from 0 to 0.9 s: could not be read. It hardly stands out.",
      "An unnamed part, moves right at 0.1 to 0.3 s: could not be read. The two pictures differ too much.",
      "The video from 0.5 to 0.65 s: could not be read. A flash: too short to read.", "2 more checks could not be read.",
    ], none = "Nothing was found wrong, but part of it could not be read, so this is not a full match.", cut = "Part of the piece is footage cut from the video. It matches itself, so it proves nothing.";
    expect(shown(news)).toMatchObject({ verdict: "not_fully_measured", notes: [none, ...lines] });
    expect(shown({ ...news, unread: [unread[1]], unreadMore: 0 })!.notes).toEqual([none, lines[1], cut]);
    expect(shown({ ...miss, unread, unreadMore: 0 })!.notes).toEqual(["1 thing looks different from the video, or is missing or too many.", miss.corrections[1], ...lines.slice(0, 5)]);
    const footed = { ...kept(news), originalFootage: 0.4 };
    expect(measuredLines(footed, 1, null, 4000)).not.toContain(cut); expect(measuredLines({ ...footed, unread: [] }, 1, null, 4000)).toContain(cut);
  });
  it.skipIf(!resolveFfmpeg())("reads older scores as before, and a damaged list neither breaks it nor reads as a pass", () => {
    expect(shown(open)).toMatchObject({ verdict: "not_fully_measured", notes: [open.corrections[0], expect.stringContaining("footage cut from the video")] });
    expect(readScore(JSON.stringify(miss))).toMatchObject({ verdict: "miss", unread: [], unreadMore: 0 });
    // A pass that says itself that something is off or unread is no pass, and a correction is always a sentence.
    for (const wrong of [{ openGaps: 1 }, { picture: { ok: true, faults: 1 } }, { motion: { ...pass.motion, moves: tally(4, 5) } }, { motion: { ...pass.motion, parts: tally(2, 2, 1) } }, { corrections: [7] }]) expect(readScore(JSON.stringify({ ...pass, ...wrong }))).toBeNull();
    expect(readScore(JSON.stringify(pass))).toMatchObject({ verdict: "pass" });
    for (const bad of ["x", 5, null, {}, [null], [{ ...unread[1], why: 3 }], [{ ...unread[1], startMs: null }], [{ ...unread[1], kind: "other" }]]) {
      const s = { ...open, corrections: [], unread: bad, unreadMore: "many" }, got = readScore(JSON.stringify(s))!;
      expect(got).toMatchObject({ verdict: "not_fully_measured", unread: [], unreadMore: Array.isArray(bad) ? 1 : 0 });
      expect(measuredLines(got, 1, null, 4000)).toContain("NOT a pass"); expect(shown(s)!.notes[0]).toContain("this is not a full match");
      expect(readScore(JSON.stringify({ ...pass, unread: bad }))).toBeNull();
    }
    expect(readScore(JSON.stringify({ ...pass, unread: [], unreadMore: 1 }))).toBeNull(); expect(readScore(JSON.stringify({ ...pass, unread: [], unreadMore: 0 }))).not.toBeNull();
  });
  it("carries what measuring never checks to the person and to the auditor, also after a pass", () => {
    const words = "Wording is not checked. Read every word.", s = { ...pass, unchecked: [words, 7] }; expect(readScore(JSON.stringify(s))!.unchecked).toEqual([words]); expect(facts({ ...pass, unchecked: [words] })).toContain(`only your eyes can: ${words}`);
    for (const bad of [undefined, "x", null]) { const got = readScore(JSON.stringify({ ...pass, unchecked: bad }))!; expect(got).toMatchObject({ verdict: "pass", unchecked: [] }); expect(facts(got)).not.toContain("only your eyes"); }
    expect(facts({ ...open, picture: { ok: false, faults: 0 } })).toContain("How it looks was not settled."); expect(facts(pass)).toContain("as far as measuring can tell");
  });
  it.skipIf(!resolveFfmpeg())("shows what is never checked beside a pass", () => { expect(shown({ ...pass, unchecked: ["Read every word."] })!.notes).toEqual(["Read every word."]); });
  it("never reads as a pass when part of it was not measured, or when what is kept is damaged", () => {
    expect(facts(open)).toContain("NOT a pass"); expect(facts(open)).toContain(open.corrections[0]);
    expect(measuredLines({ ...kept(open), originalFootage: 0.4 }, 1, null, 4000)).toContain("It matches itself, so it proves nothing.");
    for (const bad of [null, "", "{}", '{"verdict":"pass"}', JSON.stringify({ ...kept(pass), verdict: "ok" })]) expect(readScore(bad)).toBeNull();
    expect(Buffer.byteLength(facts({ ...miss, corrections: Array.from({ length: 8 }, (_, i) => `card: ${"x".repeat(600)}${i}`) }, null, 2500))).toBeLessThanOrEqual(2500);
    const long = facts({ ...miss, unchecked: ["Read every word.", `Not timed: ${"moves of part, ".repeat(30)}`], corrections: Array.from({ length: 8 }, (_, i) => `card: ${"x".repeat(600)}${i}`) }, null, 2500); expect(Buffer.byteLength(long)).toBeLessThanOrEqual(2500); expect(long).toContain("Read every word.");
  });
});
