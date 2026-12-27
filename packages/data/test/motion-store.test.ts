import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MOTION_CALL_IMAGES, MOTION_STUDIO_LIMITS, MotionCallResponseSchema, MotionRunRequestSchema, type MotionRunRequest } from "@stash/schema";
import { deleteUploads, ensureMotionTables, MOTION_RUN_LIMITS, motionRunStored, MotionRunError, MotionStore, saveUpload, Store, sweepWorkspaceUploads, uploadExists, workspaceMediaPath, type MotionRunLimits } from "../src/index";
import { fixtureMember, fixtureStore, MP4, PNG, tempDirs, type FixtureStore } from "./fixture-store";

const T0 = 1_000_000, NEED = [1, 2, 3], limits: MotionRunLimits = { ...MOTION_RUN_LIMITS, deadlineMs: 60_000 }, temps = tempDirs();
type Run = { run: { id: string }; token: string };
let store: FixtureStore, motion: MotionStore, projectId: string, now: number;
const source = (s: Store) => ({ file: saveUpload(MP4, s).path, width: 64, height: 36, durationMs: 1000, fps: 30 });
const start = (over: Partial<MotionRunRequest> = {}, lim = limits, m = motion) => m.startRun({ projectId, model: "claude-opus-5-6", role: "maker", baseRevision: 0, selection: null, instruction: "", ...over }, lim, () => NEED);
/** A run that was given everything it must read. */
const informed = (over: Partial<MotionRunRequest> = {}, lim = limits, m = motion) => { const r = start(over, lim, m); for (const p of NEED) m.gavePage(r.run.id, p); m.gaveFrames(r.run.id, [0]); return r; };
const refused = (fn: () => unknown): MotionRunError | null => { try { fn(); } catch (e) { if (e instanceof MotionRunError) return e; throw e; } return null; };
const refusal = (fn: () => unknown): string => refused(fn)?.reason ?? "accepted";
const submit = (r: Run, expected = 0, json = "{}") => motion.commitVersion(r.run.id, r.token, "motion_submit_spec", expected, { originalFootage: 0, specJson: json });
const report = { verdict: "fix" as const, summary: "late", findings: [{ part: "title", t: 200, issue: "starts late", fix: "start at 0 ms" }] };

beforeEach(() => {
  store = fixtureStore(join(temps.make("stash-motion-store-"), "stash.db")); now = T0; motion = new MotionStore(store, () => now);
  projectId = motion.createProject({ title: "T", request: "make it", source: source(store), brief: ["one", "two"] }).id;
});
afterEach(() => { store.db.close(); temps.clean(); });

it("takes no request for an original project that is blank once stored, and keeps the words after a long run of spaces", () => {
  const make = (request: string) => motion.createProject({ title: "T", request, mode: "original", source: source(store), brief: [] });
  expect(refusal(() => make(" ".repeat(9000)))).toBe("invalid");
  expect(make(`${" ".repeat(8000)}A card`).request).toBe("A card");
  expect(make("x".repeat(9000)).request).toBe("x".repeat(8000));
});

it("counts as many pictures for a call as an answer can bring", () => {
  const images = Array.from({ length: 4 }, () => ({ data: "", mimeType: "image/jpeg" })), fits = (n: number) => MotionCallResponseSchema.safeParse({ text: "", images: [...images, ...images].slice(0, n) }).success;
  expect([MOTION_CALL_IMAGES, fits(4), fits(5)]).toEqual([4, true, false]);
});

describe("the measurement of a project", () => {
  it("is kept whole with its project, and goes with the workspace's project", () => {
    const summary = { shots: [{ startMs: 0, endMs: 1000, label: "Shot 1" }], unmeasured: [{ what: "a small mark", reason: "seen in one frame only", startMs: 40 }] }, measurement = '{"version":1,  "kept":"as it came"}';
    const p = motion.createProject({ title: "T", request: "", source: source(store), brief: [], measured: { measurement, summary } });
    expect([motion.measured(p.id), motion.measurement(p.id), motion.measured(projectId), motion.measurement(projectId)]).toEqual([summary, measurement, null, null]);
    expect(motion.lastRun(p.id)).toBeNull(); expect(start().run.id).toBe(motion.lastRun(projectId)?.id);
    store.db.prepare("DELETE FROM motion_projects WHERE id = ?").run(p.id);
    expect(store.db.prepare("SELECT count(*) AS n FROM motion_measurements").get()).toEqual({ n: 0 });
  });
});

describe("the score of a version", () => {
  const score = '{"verdict":"miss"}', edit = (expected: number, json: string, origin: Parameters<MotionStore["commitChange"]>[2] = { kind: "edit", op: "text" }) => motion.commitChange(projectId, expected, origin, { originalFootage: 0, specJson: json });
  it("is kept beside a maker's version, once, and goes with the project", () => {
    submit(informed(), 0, '{"a":1}');
    expect([motion.score(projectId, 1), motion.saveScore(projectId, 2, score)]).toEqual([null, false]);
    expect([motion.saveScore(projectId, 1, score), motion.saveScore(projectId, 1, '{"verdict":"pass"}'), motion.score(projectId, 1)]).toEqual([true, false, score]);
    expect([motion.base(projectId, 1)!.score, motion.base(projectId, 0)]).toEqual([score, null]);
    expect(new MotionStore(fixtureMember(store, "someone")).score(projectId, 1)).toBe(score);
    store.db.prepare("DELETE FROM motion_projects WHERE id = ?").run(projectId);
    expect(store.db.prepare("SELECT count(*) AS n FROM motion_scores").get()).toEqual({ n: 0 });
  });
  it("is never given to a person's change or to another brand, and an undone or restored version has it only when it is the same, byte for byte", () => {
    submit(informed(), 0, '{"a":1}'); motion.saveScore(projectId, 1, score);
    edit(1, '{"a":2}'); edit(2, '{"a":1}', { kind: "undo", of: 2, to: 1 }); edit(3, '{"a": 1}', { kind: "restore", from: 1 }); edit(4, '{"a":1}', { kind: "restore", from: 1 }); edit(5, '{"a":1}');
    expect([2, 3, 4, 5, 6].map((r) => motion.score(projectId, r))).toEqual([null, score, null, score, null]);
    expect([2, 3, 6].map((r) => motion.saveScore(projectId, r, score))).toEqual([false, false, false]);
    submit(informed({ baseRevision: 6 }), 6, '{"a":3,"rebranded":true}');
    expect([motion.saveScore(projectId, 7, score), motion.score(projectId, 7)]).toEqual([false, null]);
  });
  it("opens a database from before there were Original projects, where every project is a recreation", () => {
    submit(informed(), 0, '{"a":1}');
    store.db.exec("DROP TABLE motion_project_modes");
    ensureMotionTables(store.db);
    expect([motion.project(projectId)!.mode, motion.projects().map((p) => p.mode), motion.version(projectId, 1)!.specJson]).toEqual(["recreate", ["recreate"], '{"a":1}']);
    expect([motion.saveScore(projectId, 1, score), motion.score(projectId, 1)]).toEqual([true, score]);
  });
  it("opens a database from before fix rounds were kept, where every run had one", () => {
    store.db.exec("DROP TABLE motion_run_rounds"); ensureMotionTables(store.db);
    const id = start().run.id; expect(motion.fixRounds(id)).toBe(1);
  });
  it("tells how many fix rounds a run had only to who started it, and who made the last lineup even after a check on its own", () => {
    submit(informed()); const seat = { auditor: "gpt-6.3-astra" as const, fixRounds: 2 }, made = motion.startRun({ projectId, model: "claude-opus-5-6", role: "maker", baseRevision: 1, selection: null, instruction: "" }, limits, () => NEED, seat).run.id;
    const other = new MotionStore(fixtureMember(store, "someone"), () => now);
    expect([motion.fixRounds(made), other.fixRounds(made), other.loopRuns(made)]).toEqual([2, 1, []]);
    now += 1; const check = start({ role: "auditor", model: "gpt-6.3-astra", baseRevision: 1 }).run.id; expect(motion.run(check)!.role).toBe("auditor");
    expect(motion.lastRun(projectId)!.id).toBe(made);
  });
  it("gets its table in a database from before there were scores, and nothing else changes there", () => {
    submit(informed(), 0, '{"a":1}');
    store.db.exec("DROP TABLE motion_scores");
    ensureMotionTables(store.db);
    expect([motion.version(projectId, 1)!.specJson, motion.saveScore(projectId, 1, score), motion.score(projectId, 1)]).toEqual(['{"a":1}', true, score]);
  });
});

describe("motion runs", () => {
  it("keeps the credential only as a hash and refuses any other", () => {
    const r = start(), row = store.db.prepare("SELECT * FROM motion_runs").get() as Record<string, unknown>;
    expect(JSON.stringify(row)).not.toContain(r.token);
    expect(row.credential_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(motion.takeCall(r.run.id, r.token, "motion_get_brief").calls).toBe(1);
    const other = start();
    expect(refusal(() => motion.takeCall(r.run.id, other.token, "motion_get_brief"))).toBe("unknown");
    expect(refusal(() => motion.takeCall(r.run.id, "", "motion_get_brief"))).toBe("unknown");
    expect(refusal(() => motion.takeCall(`r_${"a".repeat(32)}`, r.token, "motion_get_brief"))).toBe("unknown");
  });
  it("stores each version once and moves the run onto it", () => {
    const r = informed();
    expect(submit(r)).toMatchObject({ revision: 1, parentRevision: 0, bytes: 2, origin: { runId: r.run.id, model: "claude-opus-5-6" } });
    expect(refusal(() => submit(r, 0))).toBe("stale");
    expect(submit(r, 1).revision).toBe(2);
    expect(motion.project(projectId)!.revision).toBe(2);
    expect(motionRunStored(motion.run(r.run.id)!)).toEqual({ revision: 2, audit: false, answers: false });
    expect(() => store.db.prepare("UPDATE motion_versions SET spec_json='x'").run()).toThrow(/immutable/);
  });
  it("refuses a run whose base revision was replaced, for every call", () => {
    const a = informed(), b = informed();
    submit(a);
    expect(refusal(() => submit(b))).toBe("stale");
    expect(refusal(() => motion.takeCall(b.run.id, b.token, "motion_get_brief"))).toBe("stale");
    expect(refusal(() => start({ baseRevision: 0 }))).toBe("stale");
    expect(motion.project(projectId)!.revision).toBe(1);
  });
  it("refuses a stopped or finished run, and one past its deadline", () => {
    const a = informed(), b = informed(), c = informed();
    motion.endRun(a.run.id, "stopped"); motion.endRun(b.run.id, () => "done");
    expect(motion.endRun(a.run.id, "done")!.status).toBe("stopped");
    expect([a, b].map((r) => refusal(() => submit(r)))).toEqual(["stopped", "stopped"]);
    now = c.run.deadlineAt;
    expect(refusal(() => submit(c))).toBe("expired");
    now--;
    expect(submit(c).revision).toBe(1);
  });
  it("reads the clock only once it holds the database, so waiting for it counts", () => {
    const r = informed(), order: string[] = [], timed = new MotionStore(store, () => { order.push(store.db.isTransaction ? "locked" : "waiting"); return now; });
    timed.takeCall(r.run.id, r.token, "motion_get_brief"); timed.commitVersion(r.run.id, r.token, "motion_submit_spec", 0, { originalFootage: 0, specJson: "{}" }); timed.endRun(r.run.id, "done");
    const late = timed.startRun({ projectId, model: "gpt-6.3-astra", role: "auditor", baseRevision: 1, selection: null, instruction: "" }, limits, () => []);
    timed.gaveFrames(late.run.id, [0]); timed.recordAudit(late.run.id, late.token, report);
    expect(new Set(order)).toEqual(new Set(["locked"])); expect(order.length).toBeGreaterThanOrEqual(5);
  });
  it("lets a run with a selection patch, never submit", () => {
    submit(informed());
    const r = informed({ baseRevision: 1, selection: ["title"] });
    expect(refusal(() => motion.takeCall(r.run.id, r.token, "motion_submit_spec"))).toBe("tool");
    expect(refusal(() => submit(r, 1))).toBe("tool");
    expect(motion.commitVersion(r.run.id, r.token, "motion_patch_spec", 1, { originalFootage: 0, specJson: "{}" }).origin).toMatchObject({ kind: "run", selection: ["title"] });
    expect(refusal(() => start({ baseRevision: 0, selection: ["title"] }))).toBe("invalid");
  });
  it("never makes DeepSeek an auditor, and holds it to 20 minutes", () => {
    submit(informed());
    expect(MotionRunRequestSchema.safeParse({ projectId, model: "deepseek-flash", role: "auditor", baseRevision: 1 }).success).toBe(false);
    expect(MotionRunRequestSchema.safeParse({ projectId, model: "deepseek-flash", role: "maker", baseRevision: 1 }).success).toBe(true);
    expect(refusal(() => start({ model: "deepseek-flash", role: "auditor", baseRevision: 1 }))).toBe("role");
    const insert = (id: string, model: string) => store.db.prepare(`INSERT INTO motion_runs (id,workspace_id,user_id,project_id,start_revision,base_revision,role,model,instruction,tools,credential_hash,created_at,deadline_at,max_calls,max_views,max_writes,loop_id)
      VALUES (?,?,?,?,1,1,'auditor',?,'','[]','',0,1,1,1,1,'x')`).run(id, store.scope.workspaceId, store.scope.userId, projectId, model);
    expect(() => insert("x", "deepseek-flash")).toThrow(/CHECK/);
    expect(() => insert("y", "claude-opus-5-6")).not.toThrow();
    const r = start({ model: "deepseek-flash", baseRevision: 1 }, { ...limits, deadlineMs: 86_400_000 });
    expect(r.run.deadlineAt - T0).toBe(20 * 60_000);
  });
  it("holds a run to its call, view and write budgets", () => {
    const r = informed({}, { ...limits, calls: 4, views: 1, writes: 1 }), take = (tool: "motion_view_frames" | "motion_submit_spec" | "motion_get_brief") => refusal(() => motion.takeCall(r.run.id, r.token, tool));
    expect([take("motion_view_frames"), take("motion_view_frames"), take("motion_submit_spec"), take("motion_submit_spec"), take("motion_get_brief"), take("motion_get_brief"), take("motion_get_brief")])
      .toEqual(["accepted", "budget", "accepted", "budget", "accepted", "accepted", "budget"]);
  });
  it("keeps projects and runs to their person and, in one database, to their workspace", () => {
    const r = informed(), colleague = new MotionStore(fixtureMember(store, "someone"), () => now);
    expect(refusal(() => colleague.takeCall(r.run.id, r.token, "motion_get_brief"))).toBe("unknown");
    expect(colleague.run(r.run.id)).toBeNull();
    const user = store.scope.userId;
    store.db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('second','Second',0)").run();
    store.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('second',?,'owner',0,0)").run(user);
    const elsewhere = new MotionStore(new Store({ workspaceId: "second", userId: user }, store.db), () => now), own = elsewhere.createProject({ title: "Other", request: "", source: source(elsewhere.store), brief: ["one"] });
    expect([elsewhere.project(projectId), elsewhere.version(projectId, 0), elsewhere.run(r.run.id), motion.project(own.id)]).toEqual([null, null, null, null]);
    expect(refusal(() => elsewhere.takeCall(r.run.id, r.token, "motion_get_brief"))).toBe("unknown");
    expect(refusal(() => start({}, limits, elsewhere))).toBe("missing");
    elsewhere.endRun(r.run.id, "stopped"); elsewhere.endAbandonedRuns(T0 + 5); elsewhere.gavePage(r.run.id, 99);
    expect(motion.run(r.run.id)).toMatchObject({ status: "running", pagesRead: NEED });
    expect(refusal(() => elsewhere.createProject({ title: "", request: "", source: motion.project(projectId)!.source, brief: [] }))).toBe("missing");
  });
  it("refuses more bytes than a spec may have, and closes runs an earlier process left", () => {
    const r = informed(), wide = "\u6e2c".repeat(Math.floor(MOTION_STUDIO_LIMITS.maxBytes / 3)), fits = wide + "x".repeat(MOTION_STUDIO_LIMITS.maxBytes - Buffer.byteLength(wide));
    expect(refusal(() => submit(r, 0, `${fits}x`))).toBe("invalid");
    expect(submit(r, 0, fits).bytes).toBe(MOTION_STUDIO_LIMITS.maxBytes);
    const empty = informed({ baseRevision: 1 });
    motion.endAbandonedRuns(T0 + 5);
    // One of them had stored a revision before its server went away.
    expect([motion.run(r.run.id)!.status, motion.run(empty.run.id)!.status]).toEqual(["done", "failed"]);
    expect(refusal(() => submit(empty, 1))).toBe("stopped");
    expect(refusal(() => submit(r, 1))).toBe("stopped");
  });
  it("still reads a run whose model and tools are retired", () => {
    const r = start();
    store.db.prepare("UPDATE motion_runs SET model='claude-opus-4-1', tools='[\"motion_get_brief\",\"motion_old_tool\"]' WHERE id=?").run(r.run.id);
    expect(motion.run(r.run.id)).toMatchObject({ model: "claude-opus-4-1", tools: ["motion_get_brief", "motion_old_tool"] });
  });
});

describe("a person's changes", () => {
  it("make a version each, keep the way back, and need the revision they were made on", () => {
    expect(refusal(() => motion.commitChange(projectId, 1, { kind: "edit", op: "copy" }, { originalFootage: 0, specJson: "{}" }))).toBe("stale");
    submit(informed());
    const v = motion.commitChange(projectId, 1, { kind: "edit", op: "copy" }, { originalFootage: 0, specJson: '{"a":1}', warnings: ["small"] });
    expect(v).toMatchObject({ revision: 2, parentRevision: 1, origin: { kind: "edit", op: "copy" }, createdBy: store.scope.userId, warnings: ["small"] });
    expect(refused(() => motion.commitChange(projectId, 1, { kind: "restore", from: 1 }, { originalFootage: 0, specJson: "{}" }))).toMatchObject({ reason: "stale", status: 409, message: expect.stringContaining("The project is now at revision 2") });
    expect(motion.version(projectId, 2)).toMatchObject({ originalFootage: 0, specJson: '{"a":1}', uploads: [] });
    expect([motion.versions(projectId).map((x) => x.revision), motion.projects()]).toMatchObject([[1, 2], [{ id: projectId, title: "T", revision: 2 }]]);
    expect(refusal(() => motion.commitChange(projectId, 2, { kind: "edit", op: "copy" }, { originalFootage: 0, specJson: "x".repeat(MOTION_STUDIO_LIMITS.maxBytes + 1) }))).toBe("invalid");
  });
  it("turn away a run that works from an older revision", () => {
    submit(informed()); const r = informed({ baseRevision: 1 });
    motion.commitChange(projectId, 1, { kind: "restore", from: 1 }, { originalFootage: 0, specJson: "{}" });
    expect([refusal(() => submit(r, 1)), refusal(() => motion.takeCall(r.run.id, r.token, "motion_get_brief"))]).toEqual(["stale", "stale"]);
  });
  it("keep the media of every version from both cleaners, and take none that is not there", () => {
    const used = saveUpload(MP4, store).path, draft = { originalFootage: 0, specJson: "{}", uploads: [{ path: used, label: "Clip" }] };
    submit(informed()); motion.commitChange(projectId, 1, { kind: "edit", op: "media" }, draft); motion.commitChange(projectId, 2, { kind: "edit", op: "media" }, { originalFootage: 0, specJson: "{}" });
    expect(deleteUploads([used], store)).toBe(0);
    sweepWorkspaceUploads({ db: store.db }, Date.now() + 86_400_000 + 1000);
    expect(uploadExists(used, store)).toBe(true);
    expect(refused(() => motion.commitChange(projectId, 3, { kind: "edit", op: "media" }, { originalFootage: 0, specJson: "{}", uploads: [{ path: `uploads/u_${"a".repeat(32)}.mp4`, label: "Clip" }] }))).toMatchObject({ reason: "media", status: 422, message: expect.stringContaining("Clip") });
    expect(motion.project(projectId)!.revision).toBe(3);
  });
});

describe("evidence of reading", () => {
  it("names what is unread, takes a call for it and no submission", () => {
    const r = start(); motion.gavePage(r.run.id, 2);
    const first = refused(() => motion.takeCall(r.run.id, r.token, "motion_submit_spec"))!;
    expect(first).toMatchObject({ reason: "unread", status: 409, message: expect.stringContaining("brief pages 1, 3 (motion_get_brief) or any frame of the video (motion_view_frames)") });
    expect(motion.run(r.run.id)).toMatchObject({ calls: 1, writes: 0 });
    motion.gavePage(r.run.id, 1); motion.gavePage(r.run.id, 3); motion.gavePage(r.run.id, 3);
    expect(refused(() => submit(r))!.message).toContain("has not read any frame");
    motion.gaveFrames(r.run.id, [0, 500]);
    expect(motion.run(r.run.id)).toMatchObject({ pagesRead: [1, 2, 3], framesSeen: [[0, 500]] });
    expect(motion.takeCall(r.run.id, r.token, "motion_submit_spec").writes).toBe(1);
    expect(submit(r).revision).toBe(1);
    // It wrote revision 1 itself, so its next change needs no reading.
    expect(motion.takeCall(r.run.id, r.token, "motion_submit_spec").writes).toBe(2);
    expect(submit(r, 1).revision).toBe(2);
    motion.endRun(r.run.id, "done"); motion.gaveFrames(r.run.id, [1]);
    expect(motion.run(r.run.id)!.framesSeen).toHaveLength(1);
  });
  it("holds an auditor to it, needs a stored version to audit, and keeps the first report", () => {
    expect([refusal(() => start({ role: "auditor" })), MotionRunRequestSchema.safeParse({ projectId, model: "claude-opus-5-6", role: "auditor", baseRevision: 0 }).success]).toEqual(["invalid", false]);
    submit(informed());
    const r = start({ model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }), hand = () => motion.recordAudit(r.run.id, r.token, report);
    for (const tool of ["motion_submit_spec", "motion_patch_spec"] as const) {
      expect(refusal(() => motion.takeCall(r.run.id, r.token, tool))).toBe("tool");
      expect(refusal(() => motion.commitVersion(r.run.id, r.token, tool, 1, { originalFootage: 0, specJson: "{}" }))).toBe("tool");
    }
    expect([refusal(hand), refusal(() => motion.takeCall(r.run.id, r.token, "motion_report_audit"))]).toEqual(["unread", "unread"]);
    for (const p of NEED) motion.gavePage(r.run.id, p);
    expect(refusal(hand)).toBe("unread");
    motion.gaveFrames(r.run.id, [0]);
    expect(hand().audit).toMatchObject({ verdict: "fix" });
    const again = refused(() => motion.recordAudit(r.run.id, r.token, { verdict: "pass", summary: "", findings: [] }))!;
    expect([again.reason, again.status, refusal(() => motion.takeCall(r.run.id, r.token, "motion_report_audit")), motion.run(r.run.id)!.audit!.verdict]).toEqual(["repeated", 409, "repeated", "fix"]);
    const maker = informed({ baseRevision: 1 });
    expect(refusal(() => motion.recordAudit(maker.run.id, maker.token, report))).toBe("tool");
    store.db.exec("DROP TRIGGER motion_versions_immutable; DELETE FROM motion_versions");
    expect(refusal(() => start({ model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }))).toBe("missing");
  });
});

describe("a maker and its auditor", () => {
  const finding = report.findings[0]!, given = { auditRunId: `mr_${"a".repeat(32)}`, findings: [finding, finding], answers: null };
  const fixing = () => { const r = motion.startRun({ projectId, model: "claude-opus-5-6", role: "maker", baseRevision: 1, selection: null, instruction: "" }, limits, () => [], { loopId: "mr_x", given }); motion.gaveFrames(r.run.id, [0]); return r; };
  const answer = (n: number, done: "fixed" | "left" = "left") => ({ finding: n, done, why: "It is right in the video." });
  it("never lets a model check its own work", () => {
    submit(informed());
    expect(refusal(() => start({ role: "auditor", baseRevision: 1 }))).toBe("role");
    const seat = (auditor: "claude-opus-5-6" | "deepseek-flash" | "gpt-6.3-astra") => refusal(() => motion.startRun({ projectId, model: "claude-opus-5-6", role: "maker", baseRevision: 1, selection: null, instruction: "" }, limits, () => [], { auditor }));
    expect([seat("claude-opus-5-6"), seat("deepseek-flash"), seat("gpt-6.3-astra")]).toEqual(["role", "role", "accepted"]);
    expect(() => store.db.exec("UPDATE motion_runs SET auditor = 'deepseek-flash'")).toThrow(/CHECK/);
    expect(() => store.db.exec("UPDATE motion_runs SET auditor = model")).toThrow(/CHECK/);
  });
  it("takes one answer for each finding, once, and calls nothing fixed that was not changed", () => {
    submit(informed());
    const r = fixing(), say = (answers: ReturnType<typeof answer>[]) => refused(() => motion.recordAnswers(r.run.id, r.token, answers));
    expect(say([answer(1)])!.message).toMatch(/Missing: 2/); expect(say([answer(1), answer(2), answer(2)])!.message).toMatch(/twice: 2/); expect(say([answer(1), answer(3)])!.message).toMatch(/Missing: 2.*twice: 3/);
    expect(say([answer(1, "fixed"), answer(2)])!.message).toMatch(/finding 1 cannot be fixed/);
    motion.commitVersion(r.run.id, r.token, "motion_patch_spec", 1, { originalFootage: 0, specJson: "{}" });
    expect(motion.recordAnswers(r.run.id, r.token, [answer(2), answer(1, "fixed")]).answers!.map((a) => [a.finding, a.done])).toEqual([[1, "fixed"], [2, "left"]]);
    expect(say([answer(1), answer(2)])!.reason).toBe("repeated");
    expect([motionRunStored(motion.run(r.run.id)!), motion.loopRuns("mr_x").map((x) => x.id), motion.run(r.run.id)!.given]).toEqual([{ revision: 2, audit: false, answers: true }, [r.run.id], given]);
    const plain = informed({ baseRevision: 2 });
    expect(refusal(() => motion.recordAnswers(plain.run.id, plain.token, [answer(1)]))).toBe("tool");
  });
  it("counts a check only when its run came to its end", () => {
    submit(informed());
    const check = () => { const r = informed({ model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }); motion.recordAudit(r.run.id, r.token, { verdict: "pass", summary: "", findings: [] }); return r.run.id; };
    const [ended, broke, stopped] = [check(), check(), check()]; motion.endRun(ended, "done"); motion.endRun(broke, "failed"); motion.endRun(stopped, "stopped");
    expect([ended, broke, stopped].map((id) => motion.run(id)!.audit?.verdict ?? null)).toEqual(["pass", null, null]);
    // A server that went away never saw whether this one looked at its pictures.
    const left = check(); expect(motion.run(left)!.audit!.verdict).toBe("pass");
    motion.endAbandonedRuns(now + 1);
    expect([motion.run(left)!.status, motion.run(left)!.audit]).toEqual(["failed", null]);
  });
  it("counts answers alone as done when a server left the run open", () => {
    submit(informed());
    const r = fixing(); motion.recordAnswers(r.run.id, r.token, [answer(1), answer(2)]);
    motion.endAbandonedRuns(now + 1);
    expect(motion.run(r.run.id)!.status).toBe("done");
  });
});

describe("motion tables and media", () => {
  it("keeps the video of a project from both upload cleaners, and still removes others", () => {
    const kept = motion.project(projectId)!.source.file, loose = saveUpload(MP4, store).path, later = Date.now() + 86_400_000 + 1000;
    expect(deleteUploads([kept, loose], store)).toBe(1);
    expect([uploadExists(kept, store), uploadExists(loose, store)]).toEqual([true, false]);
    const old = saveUpload(MP4, store).path;
    expect(sweepWorkspaceUploads({ db: store.db }, later)).toEqual([`${store.scope.workspaceId}/${old}`]);
    expect([uploadExists(kept, store), uploadExists(old, store)]).toEqual([true, false]);
    store.db.prepare("DELETE FROM motion_projects").run();
    expect(deleteUploads([kept], store)).toBe(1);
  });
  it("keeps the still of a video like the video, takes only a registered one, and reads projects that have none", () => {
    const { file, ...facts } = motion.project(projectId)!.source, poster = saveUpload(PNG, store).path, later = Date.now() + 86_400_000 + 1000, make = (still: string, name = "Clip") => motion.createProject({ title: name, request: "r", source: { ...facts, file, name, poster: still }, brief: [] });
    const made = make(poster);
    expect([deleteUploads([poster], store), sweepWorkspaceUploads({ db: store.db }, later)]).toEqual([0, []]);
    expect(motion.projects().map((p) => [p.id, p.request, p.source?.name, p.source?.poster]).sort()).toEqual([[made.id, "r", "Clip", poster], [projectId, motion.project(projectId)!.request, undefined, undefined]].sort());
    expect(refusal(() => make(`uploads/u_${"a".repeat(32)}.png`))).toBe("missing"); expect(() => make("../x.png")).toThrow(); expect(() => make(poster, "x".repeat(121))).toThrow();
  });
  it("keeps the pictures for its look until they are taken away, four at most", () => {
    const at = saveUpload(PNG, store).path, look = motion.addLook(projectId, { file: at, name: " " }), later = Date.now() + 86_400_000 + 1000;
    expect([look.name, deleteUploads([at], store), sweepWorkspaceUploads({ db: store.db }, later)]).toEqual(["Picture", 0, []]);
    for (let i = 0; i < 3; i++) motion.addLook(projectId, { file: at, name: "more" });
    expect(refusal(() => motion.addLook(projectId, { file: at, name: "fifth" }))).toBe("refused");
    expect(refusal(() => motion.addLook(projectId, { file: motion.project(projectId)!.source.file, name: "a video" }))).toBe("missing");
    expect([motion.removeLook(projectId, look.id), motion.removeLook(projectId, look.id), motion.looks(projectId).length]).toEqual([at, null, 3]);
  });
  it("takes only a registered video, and cleans uploads in a store without motion tables", () => {
    const at = { width: 64, height: 36, durationMs: 1000, fps: 30 }, make = (file: string) => motion.createProject({ title: "", request: "", source: { ...at, file }, brief: [] }), loose = `${"a".repeat(32)}.mp4`;
    writeFileSync(workspaceMediaPath(store.scope, loose), MP4);
    expect(() => make(loose)).toThrow(); expect(() => make(`uploads/u_${"a".repeat(32)}.png`)).toThrow();
    expect(refusal(() => make(`uploads/u_${"a".repeat(32)}.mp4`))).toBe("missing");
    const plain = fixtureStore(join(temps.make("stash-motion-none-"), "stash.db")), file = saveUpload(MP4, plain).path;
    expect([deleteUploads([file], plain), plain.hasTable("motion_projects")]).toEqual([1, false]);
    plain.db.close();
  });
  it("refuses tables another version made, by name, and leaves them alone", () => {
    const file = join(temps.make("stash-motion-old-"), "old.db"); mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE motion_runs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, extra TEXT)");
      expect(() => ensureMotionTables(db)).toThrow(/motion_runs was made by another version.*project_id is missing.*extra is not expected/);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'motion%'").all().map((r) => r.name)).toEqual(["motion_runs"]);
      db.exec("DROP TABLE motion_runs"); ensureMotionTables(db); ensureMotionTables(db);
      expect(db.isTransaction).toBe(false);
    } finally { db.close(); }
  });
});
