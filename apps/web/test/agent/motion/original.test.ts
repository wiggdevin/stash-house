// @vitest-environment node
/** An Original project: the video is a motion reference, and nothing measures, compares or rebuilds. */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getStore, saveUpload } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";
import type { MotionRunRequest, MotionStudioEdit } from "@stash/schema";
import { briefPagesNeeded, ORIGINAL_EXAMPLE } from "@/agent-server/motion/brief";
import { systemRules } from "@/agent-server/motion/runner";
import { motionDrivers } from "@/agent-server/motion/surfaces";
import { canScore } from "@/agent-server/motion/scoring";
import { editProject, openProject, restoreProject, undoProject } from "@/agent-server/motion/projects";
import { POST as create } from "@/app/api/motion/projects/route";
import { POST as restore } from "@/app/api/motion/projects/[id]/restore/route";
import { GET as exportVersion } from "@/app/api/motion/projects/[id]/versions/[revision]/export/route";
import { BASE, post } from "../server/helpers";
import { bare, lines, motion, plan, removeTemps, runRoutes, scope, send, spec, temp, tempStores } from "./kit";

/** The kinds of the jobs that ran in processes of their own, taken where every one of them starts. */
const jobs = vi.hoisted(() => [] as string[]);
vi.mock("@/agent-server/motion/jobs", async (original) => {
  const real = await original<typeof import("@/agent-server/motion/jobs")>();
  return { ...real, withMotionJob: ((signal, on, prepare, work) => real.withMotionJob(signal, on, prepare, (dir, run) => work(dir, (job) => (jobs.push(job.kind), run(job))))) as typeof real.withMotionJob };
});

tempStores("motion-original"); afterEach(() => { jobs.length = 0; removeTemps(); vi.restoreAllMocks(); });
const routes = runRoutes();
const REQUEST = "A card for a tea shop, with a button that grows under the pointer.";
/** A small box that slides to the right on a plain ground. */
function slide(): Uint8Array<ArrayBuffer> {
  const f = join(temp(), "v.mp4");
  execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x202020:s=320x180:r=25:d=2", "-f", "lavfi", "-i", "color=c=0xe0e0e0:s=60x40:r=25:d=2", "-filter_complex", "[0][1]overlay=x='40+160*min(1,max(0,(t-0.5)/0.8))':y=70:shortest=1", "-pix_fmt", "yuv420p", f]);
  return new Uint8Array(readFileSync(f));
}
async function sent(fields: Record<string, string>, look?: Uint8Array) {
  const form = new FormData(); form.set("file", new Blob([slide()]), "clip.mp4");
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  if (look) form.append("look", new Blob([look as Uint8Array<ArrayBuffer>]), "look.png");
  const res = await create(new Request(`${BASE}/api/motion/projects`, { method: "POST", body: form }));
  return { status: res.status, events: (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { type?: string; project?: { id: string; mode: string }; error?: string }) };
}
const made = async (mode: "recreate" | "original", look = false) => (await sent({ request: REQUEST, mode }, look ? await sharp({ create: { width: 4, height: 4, channels: 3, background: "#aa3300" } }).png().toBuffer() : undefined)).events.at(-1)!.project!;
const piece = ORIGINAL_EXAMPLE;
const finding = { part: "card", t: 400, issue: "The card arrives with no weight.", fix: "Give its move a spring." };
/** What would tell a model to get the video back, or to be held to it. The report's two field names are the spec's own. */
const COMPARISON = /\brecreat|rebuil|reconstruct|replicat|similarit|how well|(?<!elements )side by side|on the left|\b(?:match\w*|compar\w*|differ\w*)\b[^.\n]{0,60}\bvideos?\b|\bvideos?\b[^.\n]{0,60}\b(?:match\w*|compar\w*)\b|\bvideo (?:has|cuts|shows)\b/i;
const clean = (text: string) => text.replace(/\b(?:notRecreated|recreated)\b/g, "");

const start = (projectId: string, over: Partial<MotionRunRequest> = {}, seat?: Parameters<ReturnType<typeof motion>["startRun"]>[3]) =>
  motion().startRun({ projectId, model: "deepseek-flash", role: "maker", baseRevision: 0, selection: null, instruction: "", ...over }, { deadlineMs: 120_000, calls: 80, views: 20, writes: 8 }, briefPagesNeeded, seat);
/** Every answer a run gets while it does its work, with what it was told at the start. */
async function worked(r: ReturnType<typeof start>, then: [string, unknown][]) {
  const said: string[] = [systemRules(r.run, "original")], pictures: number[] = [];
  for (let page = 1, of = 1; page <= of; page++) {
    const got = await send(r, "motion_get_brief", { page });
    of = Number(/^Page \d+ of (\d+)/.exec(got.text!)![1]); said.push(got.text!); pictures.push(got.images?.length ?? 0);
  }
  for (const [tool, input] of then) {
    const got = await send(r, tool, input);
    expect(got.status, `${tool}: ${got.error}`).toBe(200); said.push(got.text!); pictures.push(got.images?.length ?? 0);
  }
  return { said: said.join("\n"), looks: pictures[0]! };
}
const end = (r: ReturnType<typeof start>) => motion().endRun(r.run.id, "done");
const look: [string, unknown] = ["motion_view_frames", { timesMs: [0, 900, 5000] }];

/** What the runner gave a model's command: the rules, the first prompt and the mode its tools are served in. */
function toldAsOriginal(asked: { system: string; prompt: string; mcp: { env: Record<string, string> } }) {
  expect(asked.mcp.env.STASH_MOTION_MODE).toBe("original");
  expect(clean(`${asked.system}\n${asked.prompt}`)).not.toMatch(COMPARISON);
}

describe.skipIf(!resolveFfmpeg() || !resolveChromium())("an original project", { timeout: 120_000 }, () => {
  it("asks for a request and a mode it knows, and keeps what it was made as", async () => {
    for (const fields of [{ request: "  ", mode: "original" }, { request: REQUEST, mode: "copy" }] as Record<string, string>[]) expect((await sent(fields)).status).toBe(400);
    expect(motion().projects()).toEqual([]);
    const p = await made("original");
    expect([p.mode, motion().project(p.id)!.mode, motion().projects()[0]!.mode, openProject(scope(), p.id).mode]).toEqual(["original", "original", "original", "original"]);
    expect(motion().project(p.id)!.brief[0]).not.toMatch(/COULD NOT READ|report/);
    expect(() => getStore(scope()).prepare("UPDATE motion_project_modes SET mode = 'original' WHERE workspace_id = :workspace AND project_id = ?").run(p.id)).toThrow(/keeps the kind/);
    expect((await made("recreate")).mode).toBe("recreate");
  });

  it("briefs its makers and auditors on the request, with no word of getting the video back, and shows the auditor the piece", async () => {
    const p = await made("original", true), all: string[] = [];
    const maker = start(p.id), first = await worked(maker, [look, ["motion_submit_spec", { baseRevision: 0, spec: piece }]]); end(maker); all.push(first.said);
    expect(first.said).toContain(REQUEST); expect(first.said).toContain("MAKE SOMETHING ORIGINAL");
    const auditor = start(p.id, { role: "auditor", model: "claude-opus-5-6", baseRevision: 1 }), judged = await worked(auditor, [look, ["motion_report_audit", { verdict: "fix", summary: "One fault.", findings: [finding] }]]); end(auditor); all.push(judged.said);
    expect(judged.said).toContain("HOW TO JUDGE"); expect(judged.said).toContain("3 frames of the piece"); expect(judged.said).toContain(REQUEST);
    expect([first.looks, judged.looks]).toEqual([1, 1]);
    const given = { auditRunId: auditor.run.id, findings: [finding], answers: null };
    const fixer = start(p.id, { baseRevision: 1 }, { loopId: maker.run.loopId, given });
    const fixed = await worked(fixer, [look, ["motion_patch_spec", { baseRevision: 1, parts: ["card"], patch: { styles: { card: { ...piece.styles.card, radius: 20 } } } }], ["motion_answer_findings", { answers: [{ finding: 1, done: "fixed", why: "Rounded it." }] }]]); end(fixer); all.push(fixed.said);
    const closing = start(p.id, { role: "auditor", model: "claude-opus-5-6", baseRevision: 2 }, { loopId: maker.run.loopId, given: { ...given, answers: [{ finding: 1, done: "fixed", why: "Rounded it." }] } });
    all.push((await worked(closing, [look])).said); end(closing);
    const repair = start(p.id, { baseRevision: 2 }, { loopId: maker.run.loopId });
    all.push((await worked(repair, [look])).said); end(repair);
    expect(all.at(-1)).toContain("A FIX ROUND"); expect(all.at(-1)).toContain("3 frames of the piece (revision 2)");
    for (const text of all) expect([...clean(text).matchAll(new RegExp(`.{0,80}(?:${COMPARISON.source}).{0,80}`, "gi"))].map((m) => m[0])).toEqual([]);
  });

  it("takes nothing out of the video", async () => {
    const p = await made("original"), r = start(p.id);
    await worked(r, [look]);
    const cut = { ...piece, slots: piece.slots.map((s) => (s.id === "photo" ? { ...s, provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 0.5, height: 0.5 } } } : s)) };
    const got = await send(r, "motion_submit_spec", { baseRevision: 0, spec: cut });
    expect([got.status, motion().project(p.id)!.revision]).toEqual([422, 0]);
    expect(got.error).toContain("an original piece never takes");
    expect(jobs).not.toContain("score");
  });

  it("is made, audited and fixed with no scoring job and no number for a match, and its versions restore and export", async () => {
    const p = await made("original"), auditing = vi.spyOn(motionDrivers["claude-cli"], "prepare"), making = vi.spyOn(motionDrivers["deepseek-cli"], "prepare");
    const read = Array.from({ length: 12 }, (_, i) => ["motion_get_brief", { page: i + 1 }]), frames = ["motion_view_frames", { timesMs: [0, 900] }];
    const report = (verdict: string, findings: unknown[]) => ["motion_report_audit", { verdict, summary: "Seen.", findings }];
    plan("deepseek", { runs: [{ calls: [...read, frames, ["motion_submit_spec", { baseRevision: 0, spec: piece }]] }, { calls: [...read, frames, ["motion_patch_spec", { baseRevision: 1, parts: ["card"], patch: { styles: { card: { ...piece.styles.card, radius: 20 } } } }], ["motion_answer_findings", { answers: [{ finding: 1, done: "fixed", why: "Rounded it." }] }]] }] });
    plan("claude", { runs: [{ calls: [...read, frames, report("fix", [finding])] }, { calls: [...read, frames, report("pass", [])] }] });
    const events = await lines(await routes.begin(p.id, { lineup: [{ model: "deepseek-flash", role: "maker" }, { model: "claude-opus-5-6", role: "auditor" }] }));
    expect(bare(events).at(-1)).toMatchObject({ type: "done", check: "passed" });
    expect(events.filter((e) => e.type === "version").map((e) => e.type === "version" && [e.revision, e.score])).toEqual([[1, null], [2, null]]);
    expect(jobs).toContain("stills");
    expect(jobs).not.toContain("score");
    expect([making.mock.calls.length, auditing.mock.calls.length]).toEqual([2, 2]);
    for (const [asked] of [...making.mock.calls, ...auditing.mock.calls]) toldAsOriginal(asked);
    expect(clean(JSON.stringify(events))).not.toMatch(COMPARISON);

    // A number that is in the table all the same is never read.
    motion().store.prepare("INSERT INTO motion_scores (workspace_id, project_id, revision, score_json, created_at) VALUES (:workspace, ?, 1, '{}', ?)").run(p.id, new Date().toISOString());
    expect([motion().score(p.id, 1), motion().saveScore(p.id, 2, "{}"), canScore(scope(), motion().version(p.id, 2)!)]).toEqual([null, false, false]);
    expect((await restore(post(`/api/motion/projects/${p.id}/restore`, { revision: 1 }), { params: Promise.resolve({ id: p.id }) })).status).toBe(201);
    expect(openProject(scope(), p.id).versions.map((v) => v.score)).toEqual([null, null, null]);
    expect((await exportVersion(new Request(`${BASE}/api/motion/projects/${p.id}/versions/3/export?kind=html`), { params: Promise.resolve({ id: p.id, revision: "3" }) })).status).toBe(200);
  });

  it("is made with no auditor, waits for no score, and runs unchecked", async () => {
    const p = await made("original"), prepare = vi.spyOn(motionDrivers["claude-cli"], "prepare");
    const read = Array.from({ length: 12 }, (_, i) => ["motion_get_brief", { page: i + 1 }]), frames = ["motion_view_frames", { timesMs: [0] }];
    plan("claude", { runs: [{ calls: [...read, frames, ["motion_submit_spec", { baseRevision: 0, spec: piece }]] }, { calls: [...read, frames] }] });
    const events = await lines(await routes.begin(p.id));
    expect(bare(events).at(-1)).toMatchObject({ type: "done", check: null });
    expect(events.filter((e) => e.type === "version").map((e) => e.type === "version" && e.score)).toEqual([null]);
    expect(jobs).not.toContain("score");
    expect(prepare).toHaveBeenCalled();
    for (const [asked] of prepare.mock.calls) toldAsOriginal(asked);
    expect(clean(JSON.stringify(events))).not.toMatch(COMPARISON);
  });

  it("reports nothing as reused, whatever its maker says, and takes no picture out of the video by a person's edit either", async () => {
    const p = await made("original"), maker = start(p.id), claims = { ...piece, report: { ...piece.report, reused: [{ slot: "title-text", what: "The title of the video" }] } };
    await worked(maker, [look, ["motion_submit_spec", { baseRevision: 0, spec: claims }]]); end(maker);
    const stored = () => JSON.parse(motion().version(p.id, motion().project(p.id)!.revision)!.specJson) as typeof piece;
    expect(stored().report.reused).toEqual([]);
    const file = saveUpload(await sharp({ create: { width: 8, height: 8, channels: 3, background: "#aa3300" } }).png().toBuffer(), getStore(scope())).path, taken = (media: { root: "store"; path: string } | null) => ({ op: "patch" as const, parts: ["card"], patch: { slots: [{ id: "photo", kind: "image" as const, media, alt: "A cup", provenance: { from: "reference" as const, frameMs: 0, region: { x: 0, y: 0, width: 0.5, height: 0.5 } } }] } });
    for (const media of [null, { root: "store" as const, path: file }]) expect(() => editProject(scope(), p.id, 1, taken(media) as unknown as MotionStudioEdit)).toThrow(/an original piece never takes/);
    expect(motion().project(p.id)!.revision).toBe(1);
    expect(editProject(scope(), p.id, 1, { op: "copy", target: { slot: "title-text" }, value: "Tea" }).revision).toBe(2); expect(stored().report.reused).toEqual([]);
  });

  it("brings back no older version that takes from the video, and none that calls something reused", async () => {
    const p = await made("original"), reused = [{ slot: "title-text", what: "The title of the video" }], photo = { id: "photo", kind: "image" as const, media: null, alt: "A cup", provenance: { from: "reference" as const, frameMs: 0, region: { x: 0, y: 0, width: 0.5, height: 0.5 } } };
    // Stored as they were before an original piece had its rules.
    const put = (base: number, s: object) => motion().commitChange(p.id, base, { kind: "edit", op: "patch" }, { originalFootage: 0, specJson: JSON.stringify(s) } as never);
    const claims = { ...piece, report: { ...piece.report, reused } }; put(0, { ...claims, slots: piece.slots.map((s) => (s.id === "photo" ? photo : s)) }); put(1, claims); put(2, piece);
    expect(() => restoreProject(scope(), p.id, 1, 3)).toThrow(/an original piece never takes/); expect(motion().project(p.id)!.revision).toBe(3);
    const back = restoreProject(scope(), p.id, 2, 3); expect((JSON.parse(motion().version(p.id, back.revision)!.specJson) as typeof piece).report.reused).toEqual([]);
  });

  it("holds an older version that an undo brings back to the same rules", async () => {
    const p = await made("original"), photo = { id: "photo", kind: "image" as const, media: null, alt: "A cup", provenance: { from: "reference" as const, frameMs: 0, region: { x: 0, y: 0, width: 0.5, height: 0.5 } } };
    const put = (base: number, s: object) => motion().commitChange(p.id, base, { kind: "edit", op: "patch" }, { originalFootage: 0, specJson: JSON.stringify(s) } as never), stored = (n: number) => JSON.parse(motion().version(p.id, n)!.specJson) as typeof piece;
    const claims = { ...piece, report: { ...piece.report, reused: [{ slot: "title-text", what: "The title of the video" }] } }; put(0, { ...claims, slots: piece.slots.map((s) => (s.id === "photo" ? photo : s)) }); put(1, claims); put(2, piece);
    expect(stored(undoProject(scope(), p.id, 3).revision).report.reused).toEqual([]);
    expect(() => undoProject(scope(), p.id, 4)).toThrow(/an original piece never takes/); expect(motion().project(p.id)!.revision).toBe(4);
  });

  it("leaves a recreated video measured as before", async () => {
    const p = await made("recreate");
    plan("claude", { runs: [{ calls: [...Array.from({ length: 12 }, (_, i) => ["motion_get_brief", { page: i + 1 }]), ["motion_view_frames", { timesMs: [0] }], ["motion_submit_spec", { baseRevision: 0, spec: spec() }]] }] });
    await lines(await routes.begin(p.id));
    expect(jobs).toContain("score");
  });
});
