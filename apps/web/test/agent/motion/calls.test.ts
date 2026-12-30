// @vitest-environment node
import { unlinkSync } from "node:fs";
import sharp from "sharp";
import { resolveFfmpeg } from "@stash/maker/clip";
import { MOTION_STUDIO_LIMITS, motionStudioBytes, type MotionStudioSpec } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import { compileMotion, memberCounts, MOTION_FONTS, motionAt, planMotion, readMotionMarkup, validateMotionSpec } from "@stash/maker/motion-studio";
import { frameAt } from "@/agent-server/motion/frames";
import { onFrames } from "@/agent-server/motion/measured";
import { resolveChromium } from "@stash/maker/export";
import type { Measurement } from "@stash/maker/motion-studio/measurement";
import { deleteUploads, getStore, MOTION_RUN_LIMITS, MotionStore, saveUpload, uploadExists, workspaceMediaPath } from "@stash/data";
import { BRIEF_PAGE_BYTES, briefPageBytes, briefPages, briefPagesNeeded, CHOREOGRAPHY, FORMAT_EXAMPLE, HONEST, LARGE_BRIEF_PAGE_BYTES, MEASURED_NOTE, PATCH_EXAMPLE, REAL_THINGS, runnerOf } from "@/agent-server/motion/brief";
import { interactionWarnings } from "@/agent-server/motion/calls";
import { toggles } from "../../../../../packages/maker/test/fixtures/motion-studio";
import { motionRebuild } from "@stash/agent/skills";
import { callBudget, systemRules } from "@/agent-server/motion/runner";
import { motionGlobals } from "@/agent-server/motion/state";
import { editProject } from "@/agent-server/motion/projects";
import { clip, fade, informed, motion, picture, project, removeTemps, run, scope, send, SIZE, spec, specOf, tempStores } from "./kit";

tempStores("motion"); afterEach(removeTemps);

describe("motion calls", () => {
  it("answers only a motion run's own credential", async () => {
    const p = project(), r = run(p.id), chat = { "x-stash-agent-run": `r_${"a".repeat(32)}`, "x-stash-agent-credential": "a".repeat(43) };
    expect((await send(null, "motion_submit_spec", { baseRevision: 0, spec: spec() }, chat)).status).toBe(401);
    expect((await send({ run: { id: chat["x-stash-agent-run"] }, token: chat["x-stash-agent-credential"] }, "motion_submit_spec", { baseRevision: 0, spec: spec() })).status).toBe(401);
    expect((await send({ ...r, token: "b".repeat(43) }, "motion_get_brief", { page: 1 })).status).toBe(401);
    expect((await send(r, "search_library", {})).status).toBe(400);
    expect(motion().project(p.id)!.revision).toBe(0);
  });
  it("reads the brief in pages, with the stored spec after the measurements", async () => {
    const p = project(), r = informed(p.id), n = r.run.pagesNeeded.length, one = await send(r, "motion_get_brief", { page: 1 });
    expect(one.text).toContain(`Page 1 of ${n}:`); expect(one.text).toContain("Rebuild it"); expect(one.text).not.toContain("second measurements");
    expect((await send(r, "motion_get_brief", { page: n })).text).toContain("second measurements");
    expect((await send(r, "motion_get_brief", { page: n + 1 })).status).toBe(400);
    expect((await send(r, "motion_submit_spec", { baseRevision: 0, spec: spec() })).text).toContain("revision 1");
    expect((await send(run(p.id, { baseRevision: 1 }), "motion_get_brief", { page: n + 1 })).text).toContain('"version":2');
  });
  it("cuts long briefs into pages every CLI shows whole, and loses nothing", async () => {
    const long = Array.from({ length: 900 }, (_, i) => `row ${i} \u00e9\u00e8 \u6e2c\u5b9a \u{1f600}`).join("\n"), p = project([long, "x".repeat(20_000)]), r = run(p.id, { model: "gemini-4-neon-high" }), pages: string[] = [];
    const total = Number(/^Page 1 of (\d+)/.exec((await send(r, "motion_get_brief", { page: 1 })).text!)![1]);
    for (let n = 1; n <= total; n++) pages.push((await send(r, "motion_get_brief", { page: n })).text!);
    expect(Math.max(...pages.map((t) => Buffer.byteLength(t)))).toBeLessThanOrEqual(BRIEF_PAGE_BYTES);
    const at = pages.findIndex((t) => t.includes("row 0 ")), body = pages.slice(at).map((t) => t.split("\n").slice(2).join("\n")).join("");
    expect(body).toBe(long + "x".repeat(20_000));
    expect(pages[0]).toContain(`Measurements: pages ${at + 1} to ${total}`);
    // Claude and Codex get larger brief pages to avoid excessive serial paging turns.
    expect([briefPageBytes(), briefPageBytes("agy-cli"), briefPageBytes("claude-cli"), briefPageBytes("codex-cli")]).toEqual([BRIEF_PAGE_BYTES, BRIEF_PAGE_BYTES, LARGE_BRIEF_PAGE_BYTES, LARGE_BRIEF_PAGE_BYTES]);
    const big = run(p.id, { model: "claude-opus-5-6" }), bigTotal = Number(/^Page 1 of (\d+)/.exec((await send(big, "motion_get_brief", { page: 1 })).text!)![1]);
    expect(bigTotal).toBeLessThan(total);
    const codex = run(p.id, { model: "gpt-6.3-astra" }), codexTotal = Number(/^Page 1 of (\d+)/.exec((await send(codex, "motion_get_brief", { page: 1 })).text!)![1]);
    expect(codexTotal).toBe(bigTotal);
    const p1 = (await send(big, "motion_get_brief", { page: 1 })).text!;
    expect(p1).not.toContain(CHOREOGRAPHY);
    expect(Buffer.byteLength(p1)).toBeLessThanOrEqual(LARGE_BRIEF_PAGE_BYTES);
    const orig = motion().createProject({ title: "Orig", request: "Make one", mode: "original", source: project().source, brief: [] });
    const origRun = run(orig.id, { model: "claude-opus-5-6" });
    expect((await send(origRun, "motion_get_brief", { page: 1 })).text!).toContain(CHOREOGRAPHY);
  });
  it("keeps auditors and selection runs away from a full spec", async () => {
    const p = project();
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const auditor = informed(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }), part = informed(p.id, { baseRevision: 1, selection: ["card"] }), op = (id: string) => ({ baseRevision: 1, patch: { styles: { [id]: { ...spec().styles[id], opacity: 0.5 } } } });
    expect((await send(auditor, "motion_submit_spec", { baseRevision: 1, spec: spec() })).status).toBe(403);
    expect((await send(auditor, "motion_patch_spec", op("card"))).status).toBe(403);
    expect((await send(part, "motion_submit_spec", { baseRevision: 1, spec: spec() })).status).toBe(403);
    expect((await send(part, "motion_patch_spec", op("other"))).status).toBe(422);
    expect(motion().project(p.id)!.revision).toBe(1);
    expect((await send(auditor, "motion_report_audit", { verdict: "fix", summary: "off", findings: [{ part: "card", t: 200, issue: "late", fix: "start at 0 ms" }] })).status).toBe(200);
    expect(await send(auditor, "motion_report_audit", { verdict: "pass", summary: "", findings: [] })).toMatchObject({ status: 409, code: "repeated" });
    expect(motion().run(auditor.run.id)!.audit?.verdict).toBe("fix");
    expect((await send(part, "motion_patch_spec", op("title"))).text).toContain("revision 2");
  });
  it("refuses a result after a stop, a deadline or a newer revision, and says why", async () => {
    const p = project(), hand = { baseRevision: 0, spec: spec() }, stopped = informed(p.id), late = informed(p.id, {}, 1), old = informed(p.id);
    motion().endRun(stopped.run.id, "stopped");
    await new Promise((r) => setTimeout(r, 5));
    expect(await send(stopped, "motion_submit_spec", hand)).toMatchObject({ status: 409, code: "stopped", error: expect.stringContaining("stopped") });
    expect(await send(late, "motion_submit_spec", hand)).toMatchObject({ status: 409, code: "expired", error: expect.stringContaining("time is over") });
    await send(informed(p.id), "motion_submit_spec", hand);
    expect(await send(old, "motion_submit_spec", hand)).toMatchObject({ status: 409, code: "stale", error: expect.stringContaining("another revision") });
    expect(motion().project(p.id)!.revision).toBe(1);
  });
  it("takes a spec of the largest size and refuses one byte more", async () => {
    const p = project(), big = specOf(), over = specOf(MOTION_STUDIO_LIMITS.maxBytes + 1);
    expect([motionStudioBytes(big), motionStudioBytes(over)]).toEqual([MOTION_STUDIO_LIMITS.maxBytes, MOTION_STUDIO_LIMITS.maxBytes + 1]);
    const refused = await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: over });
    expect(refused).toMatchObject({ status: 422, error: expect.stringContaining(String(MOTION_STUDIO_LIMITS.maxBytes)) });
    expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: big })).status).toBe(200);
    expect(motion().version(p.id, 1)!.bytes).toBe(MOTION_STUDIO_LIMITS.maxBytes);
  });
  it("stores nothing from a run that has not read what it needs, says what that is, and takes no submission for it", async () => {
    const p = project(), r = run(p.id, { model: "gemini-4-neon-high" }), n = r.run.pagesNeeded.length, others = r.run.pagesNeeded.filter((x) => x !== 2), hand = () => send(r, "motion_submit_spec", { baseRevision: 0, spec: spec() });
    expect(n).toBeGreaterThan(2);
    expect(await hand()).toMatchObject({ status: 409, code: "unread", error: expect.stringContaining(`brief pages 1 to ${n} (motion_get_brief) or any frame`) });
    for (const page of others) await send(r, "motion_get_brief", { page });
    motion().gaveFrames(r.run.id, [0]);
    expect((await hand()).error).toContain("has not read brief page 2 (");
    await send(r, "motion_get_brief", { page: 2 });
    expect([(await hand()).status, motion().run(r.run.id)]).toMatchObject([200, { writes: 1, calls: n + 3, pagesRead: r.run.pagesNeeded }]);
    // Revision 1 is its own, so its page in the brief does not hold up its next change.
    expect((await send(r, "motion_submit_spec", { baseRevision: 1, spec: spec() })).text).toContain("revision 2");
  });
  it.skipIf(!resolveFfmpeg())("asks a selection run for the task and the stored spec only, and counts no failed look at the video", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const full = run(p.id, { model: "gemini-4-neon-high", baseRevision: 1 }).run; motion().endRun(full.id, "stopped");
    const r = run(p.id, { model: "gemini-4-neon-high", baseRevision: 1, selection: ["card"] }), hand = () => send(r, "motion_patch_spec", { baseRevision: 1, patch: fade() }), all = full.pagesNeeded.length, needed = r.run.pagesNeeded;
    // Its two pages of measurements are the ones it may leave out.
    expect([needed[0], needed.at(-1), needed.length]).toEqual([1, all, all - 2]);
    // This upload holds no frames.
    expect((await send(r, "motion_view_frames", { timesMs: [0] })).status).toBe(422);
    for (const page of needed) await send(r, "motion_get_brief", { page });
    expect(await hand()).toMatchObject({ code: "unread", error: expect.stringContaining("has not read any frame of the video") });
    motion().gaveFrames(r.run.id, [0]);
    expect((await hand()).text).toContain("revision 2");
  });
  it("refuses the first call of a process that outlived the server which started it", async () => {
    const p = project(), before = motionGlobals().since - 5000, old = new MotionStore(getStore(scope()), () => before);
    const r = old.startRun({ projectId: p.id, model: "claude-opus-5-6", role: "maker", baseRevision: 0, selection: null, instruction: "" }, { ...MOTION_RUN_LIMITS, deadlineMs: 20 * 60_000 }, briefPagesNeeded);
    for (const page of r.run.pagesNeeded) old.gavePage(r.run.id, page);
    old.gaveFrames(r.run.id, [0]);
    expect([old.run(r.run.id)!.status, r.run.deadlineAt > Date.now() + 60_000 || process.uptime() > 1000]).toEqual(["running", true]);
    expect(await send(r, "motion_submit_spec", { baseRevision: 0, spec: spec() })).toMatchObject({ status: 409, code: "stopped" });
    expect([motion().project(p.id)!.revision, motion().run(r.run.id)!.status]).toEqual([0, "failed"]);
  });
  it("refuses code in a spec with a reason the model can act on", async () => {
    const r = informed(project().id);
    expect(await send(r, "motion_submit_spec", { baseRevision: 0, spec: spec({ html: '<div data-part="card"><script>1</script></div>' }) })).toMatchObject({ status: 422, error: expect.stringContaining("script") });
    expect(await send(r, "motion_submit_spec", { baseRevision: 0, spec: spec({ css: "a{}" }) })).toMatchObject({ status: 422, error: expect.stringContaining("css") });
    expect((await send(r, "motion_submit_spec", { baseRevision: 0 })).status).toBe(400);
  });
});

/** Everything in a spec that can be told apart, by where it is, as text. The engine's own comparison is not used here. */
function facts(s: MotionStudioSpec): Map<string, string> {
  const { html, styles, tracks, slots, fit, splits, offsets, ...rest } = s, out = new Map<string, string>([["html", html]]);
  for (const [name, at] of Object.entries({ styles, fit, splits: splits ?? {}, offsets, rest })) for (const [k, v] of Object.entries(at)) out.set(`${name}.${k}`, JSON.stringify(v));
  for (const t of tracks) out.set(`track.${t.id}`, JSON.stringify(t));
  for (const x of slots) out.set(`slot.${x.id}`, JSON.stringify(x));
  return out;
}
const changed = (a: MotionStudioSpec, b: MotionStudioSpec) => { const x = facts(a), y = facts(b); return [...new Set([...x.keys(), ...y.keys()])].filter((k) => x.get(k) !== y.get(k)).sort(); };
const estimated = { status: "estimated" };
describe("a selection run", () => {
  const stored = (id: string, n: number) => JSON.parse(motion().version(id, n)!.specJson) as MotionStudioSpec;
  async function selecting(selection: string[]) {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const r = informed(p.id, { baseRevision: 1, selection }); return { p, patch: (patch: unknown, more = {}) => send(r, "motion_patch_spec", { baseRevision: 1, patch, ...more }) };
  }
  it("changes its part and nothing else, whatever the call says it may touch", async () => {
    const { p, patch } = await selecting(["other"]), side = { ...spec().styles.other, color: "#aa3300" };
    for (const more of [{}, { parts: ["card", "other"] }]) expect(await patch({ ...fade(), styles: { ...fade().styles, other: side } }, more)).toMatchObject({ status: 422, error: expect.stringContaining("card") });
    for (const outside of [{ removeTracks: ["card-x"] }, { slots: [{ id: "words", kind: "text", value: "Bye" }] }, { html: { card: '<div data-part="card"></div>' } }, { offsets: { card: { x: 4, y: 0 } } }, { setTracks: [{ ...spec().tracks[0], target: { part: "title" } }] }]) expect((await patch(outside)).status).toBe(422);
    expect(motion().project(p.id)!.revision).toBe(1);
    expect((await patch({ styles: { other: side } })).text).toContain("revision 2");
    expect(changed(stored(p.id, 1), stored(p.id, 2))).toEqual(["styles.other"]);
    expect(motion().version(p.id, 2)!.origin).toMatchObject({ kind: "run", tool: "motion_patch_spec", selection: ["other"] });
  });
  it("takes one letter of a split title and leaves its neighbours", async () => {
    const lift = { id: "third-up", target: { part: "title.2" }, prop: "y", keys: [{ t: 0, v: 20 }, { t: 300, v: 0, ease: "ease-out" }], source: estimated }, { p, patch } = await selecting(["title.2"]);
    for (const target of [{ part: "title.1" }, { group: "title" }, { part: "card" }]) expect((await patch({ setTracks: [{ ...lift, target }] })).status).toBe(422);
    expect((await patch({ styles: { title: { ...spec().styles.title, color: "#ff0000" } } })).status).toBe(422);
    expect((await patch({ setTracks: [lift] })).text).toContain("revision 2");
    expect(changed(stored(p.id, 1), stored(p.id, 2))).toEqual(["track.third-up"]);
    // The same property at the same time as the stagger of the whole title: that one keeps every other letter.
    const own = await selecting(["title.2"]);
    expect((await own.patch({ setTracks: [{ ...lift, id: "third-fade", prop: "opacity", keys: [{ t: 100, v: 0 }, { t: 300, v: 1 }] }] })).text).toContain("revision 2");
    const [a, b] = [stored(own.p.id, 1), stored(own.p.id, 2)], letters = (s: MotionStudioSpec) => s.tracks.find((t) => t.id === "letters")!;
    expect(changed(a, b)).toEqual(["track.letters", "track.third-fade"]);
    expect(letters(b)).toEqual({ ...letters(a), target: { group: "title", except: ["title.2"] } });
  });
  it("names the parts of its patch when the run has no selection", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const r = informed(p.id, { baseRevision: 1 }), patch = (more: object) => send(r, "motion_patch_spec", { baseRevision: 1, patch: fade(), ...more });
    expect(await patch({})).toMatchObject({ status: 400, error: expect.stringContaining("parts is missing") });
    expect((await patch({ parts: ["other"] })).status).toBe(422);
    expect((await patch({ parts: ["card"] })).text).toContain("revision 2");
  });
});

describe("what a model is told", () => {
  it("gets the validator's messages whole, as many as fit, with the rest counted", async () => {
    const parts = Array.from({ length: 200 }, (_, i) => `row-${i}`), bad = spec({ html: parts.map((x) => `<p data-part="${x}">Words</p>`).join(""), styles: {}, fit: {}, splits: {}, tracks: [] }), own = validateMotionSpec(bad);
    expect(own.ok).toBe(false);
    const { status, error } = await send(informed(project().id), "motion_submit_spec", { baseRevision: 0, spec: bad }), lines = error!.split("\n- ").slice(1), more = /^and (\d+) more$/.exec(lines.at(-1)!), kept = more ? lines.slice(0, -1) : lines;
    expect(status).toBe(422); expect(Buffer.byteLength(error!)).toBeLessThanOrEqual(BRIEF_PAGE_BYTES);
    const messages = new Set(own.ok ? [] : own.errors.map((e) => e.message));
    expect(kept.length).toBeGreaterThan(10); expect(kept.filter((l) => !messages.has(l))).toEqual([]);
    expect(kept.length + Number(more?.[1] ?? 0)).toBe(messages.size);
  });
  it.skipIf(!resolveFfmpeg())("teaches a spec and a patch that pass the check, and the rules for what may be made", async () => {
    const p = project(), r = informed(p.id);
    const done = (await send(r, "motion_submit_spec", { baseRevision: 0, spec: FORMAT_EXAMPLE })).text!;
    expect(done).toContain("Stored as revision 1 (" + motion().version(p.id, 1)!.bytes + " bytes). A further change must send baseRevision 1.");
    // The one remark is about this test's video, which has no frames to cut the example's photo from.
    expect(motion().version(p.id, 1)!.warnings).toEqual([expect.stringContaining('slot "photo": left empty')]);
    const next = informed(p.id, { baseRevision: 1 });
    expect((await send(next, "motion_patch_spec", { baseRevision: 1, parts: ["title"], patch: PATCH_EXAMPLE })).text).toContain("Stored as revision 2");
    const pages = briefPages(motion().project(p.id)!, run(p.id, { baseRevision: 2 }).run, () => null).join("\n");
    for (const t of [REAL_THINGS, HONEST, JSON.stringify(FORMAT_EXAMPLE).slice(0, 200), "motion_patch_spec", MEASURED_NOTE]) expect(pages).toContain(t);
    expect(pages.match(/^ {2}- (.+?) \(weights \d+ to \d+, (?:normal and italic|no italic of its own)\): .+\.$/gm)).toHaveLength(MOTION_FONTS.length); expect(pages).toContain("League Spartan (weights 100 to 900, no italic of its own)");
  });
  it("lets a run on a spec of the largest size read all it must and still hand in", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: specOf() });
    for (const selection of [null, ["card"]]) {
      const req = { projectId: p.id, model: "claude-opus-5-6", role: "maker", baseRevision: 1, selection, instruction: "" } as const, calls = callBudget(motion(), req), r = motion().startRun(req, { ...MOTION_RUN_LIMITS, calls, deadlineMs: 60_000 }, briefPagesNeeded), pages: string[] = [];
      for (const page of r.run.pagesNeeded) pages.push((await send(r, "motion_get_brief", { page })).text!);
      motion().gaveFrames(r.run.id, [0]);
      expect(Math.max(...pages.map((t) => Buffer.byteLength(t)))).toBeLessThanOrEqual(briefPageBytes(runnerOf(req.model)));
      expect(pages.filter((t) => t.includes(": stored spec, piece ")).map((t) => t.split("\n").slice(2).join("\n")).join("")).toBe(motion().version(p.id, 1)!.specJson);
      expect(calls - motion().run(r.run.id)!.calls).toBeGreaterThanOrEqual(40);
      if (selection) expect((await send(r, "motion_patch_spec", { baseRevision: 1, patch: { styles: { card: { ...spec().styles.card, left: 21 } } } })).text).toContain("revision 2");
    }
  }, 30_000);
  it("says so when a stored spec is of another format, and leaves it", async () => {
    const p = project(), r = informed(p.id); motion().commitVersion(r.run.id, r.token, "motion_submit_spec", 0, { originalFootage: 0, specJson: '{"version":2,"html":"<p></p>"}' });
    expect(await send(informed(p.id, { baseRevision: 1 }), "motion_patch_spec", { baseRevision: 1, parts: ["card"], patch: fade() })).toMatchObject({ status: 422, code: "unreadable", error: expect.stringContaining("Revision 1 was stored in a format") });
    expect(motion().project(p.id)!.revision).toBe(1);
  });
});

describe("interactions", () => {
  const still = { ...FORMAT_EXAMPLE, tracks: FORMAT_EXAMPLE.tracks.filter((t) => t.id !== "more-grows") }, none = spec();
  const warned = (request: string, s: MotionStudioSpec = none, ...told: string[]) => interactionWarnings([request, ...told], s).notes;
  it("are shown by the example: an entrance that comes to rest, and a named button that starts from that rest", () => {
    const v = validateMotionSpec(FORMAT_EXAMPLE), { markup } = readMotionMarkup(FORMAT_EXAMPLE.html);
    expect(v.ok).toBe(true);
    const doc = compileMotion(FORMAT_EXAMPLE, markup), plan = planMotion(doc, memberCounts(FORMAT_EXAMPLE, markup)), load = doc.interactions.find((i) => i.trigger === "load")!, states = doc.interactions.filter((i) => i !== load);
    expect(states.map((i) => [i.part, markup.parts.get(i.part!)!.el.tag, i.returns])).toEqual([["more", "button", true]]);
    for (const i of states) { expect(motionAt(doc, plan, i.from)).toEqual(motionAt(doc, plan, load.to)); expect(motionAt(doc, plan, i.to)).not.toEqual(motionAt(doc, plan, i.from)); }
    expect(warned("Grow the button on hover", FORMAT_EXAMPLE)).toEqual([]);
  });
  it("are warned about when they are asked for and missing, or show nothing", () => {
    for (const ask of ["Lift the card on hover.", "Open it when clicked", "Make the buttons clickable", "Tap to flip", "It shrinks while pressed", "Make it interactive", "Don't autoplay, play it on click", "No sound, but react to hovering", "Add a drop shadow on hover", "Open the drop-down on click", "Remove the hover, add a click", "Remove the bounce, add a hover", "A skip button that reacts on click", "Open it on long-press", "No click interaction, lift on hover", "Add a hover on the card, no other interactions", "Only the button is clickable, the rest is not interactive", "Nothing moves until you hover", "Don't play until clicked"]) expect(warned(ask), ask).toEqual([expect.stringContaining("the piece has none")]);
    for (const ask of ["Rebuild it", "Autoplay it on load, looping", "No hover effects", "Without any click or hover", "It should not be interactive", "Keep it non-interactive", "Don't react to clicks", "Play on load instead of on click", "Animate the cursor clicking", "Add our press release headline", "An impressive express delivery card",
      "Hover is not needed.", "Click isn't needed", "Hover and click aren't required", "Nothing interactive", "None of it should be clickable", "Turn off hover", "skip the hover", "Drop the click", "no hover, click or press", "no interactions, hover states or clicks",
      'The headline reads "Click here"', "Show cold-pressed coffee", "On tap water day", "Add the press-kit title"]) expect(warned(ask), ask).toEqual([]);
    expect(warned("Lift it on hover, open it on click")).toHaveLength(2);
    expect(warned("Lift it on hover and make it interactive")).toHaveLength(1);
    // The later word wins.
    expect(warned("Lift it on hover", none, "Remove the hover")).toEqual([]);
    expect(warned("Rebuild it", none, "Now open it on click")).toHaveLength(1);
    expect(warned("Lift it on hover", none, "Remove the hover", "Make the title red")).toEqual([]);
    expect(warned("Lift it on hover", none, "Make it not interactive")).toEqual([]);
    expect(warned("Lift it on hover", none, "Nothing else interactive")).toHaveLength(1);
    expect(warned("Make it interactive, tied to scroll", { ...FORMAT_EXAMPLE, interactions: FORMAT_EXAMPLE.interactions.map((i) => (i.trigger === "hover" ? { id: "scrub", trigger: "scroll" as const, from: i.from, to: i.to } : i)) })).toEqual([]);
    expect(warned("Lift it on hover", still)).toEqual(["The hover interaction changes nothing between its two markers."]);
    // Another trigger is not the one asked for.
    expect(warned("Open it on click", FORMAT_EXAMPLE)).toHaveLength(1);
  });
  it("take a click or a press for the other one only when the words allow both", () => {
    const only = (trigger: "click" | "press"): MotionStudioSpec => ({ ...FORMAT_EXAMPLE, interactions: FORMAT_EXAMPLE.interactions.map((i) => (i.trigger === "hover" ? { ...i, trigger } : i)) }), click = only("click"), press = only("press");
    const told = (ask: string) => [warned(ask, click).length, warned(ask, press).length];
    for (const ask of ["Press the button to open it", "Tap the card to flip it", "It shrinks when pressed", "Open it on press", "React to a press", "Make it tappable", "Make the buttons clickable", "Open on click or press", "Press/click the button to open it", "Works by click, tap or press", "Shrink while clicked", "Tap the toggle", "A toggle that shrinks when pressed", "Press the card and see it glow", "Press the card and hold the last frame"]) expect(told(ask), ask).toEqual([0, 0]);
    for (const ask of ["Press and hold to record", "Press-and-hold the button", "Press & hold", "It shrinks while pressed", "Glow while it is pressed", "Glow while the button is pressed", "Open it on long-press", "Open it on a long press", "Click and hold to fill it", "Tap and hold the card", "Press the button and hold it", "Grow as long as it's pressed", "A long tap opens it"]) expect(told(ask), ask).toEqual([1, 0]);
    for (const ask of ["Open it on click", "Click the card to flip it", "It opens when clicked", "Press the switch to toggle it", "Tap to toggle between the two", "Tapping toggles it"]) expect(told(ask), ask).toEqual([0, 1]);
    // A press that stays is not one that is held.
    const stays: MotionStudioSpec = { ...press, interactions: press.interactions.map((i) => (i.trigger === "press" ? { ...i, returns: false } : i)) };
    for (const ask of ["Press and hold to record", "It shrinks while pressed"]) expect(warned(ask, stays), ask).toEqual([expect.stringMatching(/^The press interaction stays/)]);
    expect(warned("Press the button to open it", stays)).toEqual([]);
    // Turned down is turned down, and the later word still wins.
    for (const ask of ["No press and hold", "Don't open it on click"]) expect(told(ask), ask).toEqual([0, 0]);
    expect(warned("Open it on click", press, "Make it open when pressed instead of clicked")).toEqual([]); expect(warned("Press and hold to open", click, "Now open it on click, not on press")).toEqual([]);
    // Nothing of the kind is there, so either wording says it once.
    for (const ask of ["Press the button", "Press and hold", "Tap to toggle it"]) expect(warned(ask), ask).toHaveLength(1);
  });
  it("are not taken to show something because of footage nobody sees, or a scene that stays", () => {
    const quiet = "The hover interaction changes nothing between its two markers.", film = (media: { root: "store"; path: string } | null) => ({ id: "film", kind: "video" as const, media, alt: "Your clip", provenance: { from: "user" as const } }), path = `uploads/u_${"a".repeat(32)}.mp4`;
    const using = { ...still, html: still.html.replace(/(<button )/, '<video data-part="film" data-slot="film"></video>$1'), styles: { ...still.styles, film: { width: 40, height: 20 } } };
    expect(using.html).toContain("data-slot=\"film\"");
    expect(warned("Lift it on hover", { ...still, slots: [...still.slots, film(null)] })).toEqual([quiet]); expect(warned("Lift it on hover", { ...still, slots: [...still.slots, film({ root: "store", path })] })).toEqual([quiet]);
    expect(warned("Lift it on hover", { ...using, slots: [...using.slots, film(null)] })).toEqual([quiet]); expect(warned("Lift it on hover", { ...using, slots: [...using.slots, film({ root: "store", path })] })).toEqual([]);
    const hover = still.interactions.find((i) => i.trigger === "hover")!, t = (id: string) => still.markers.find((m) => m.id === id)!.t, [from, to] = [t(hover.from), t(hover.to)], scene = (startMs: number, endMs: number) => ({ ...still, durationMs: to, scenes: [{ name: "One", startMs, endMs, parts: ["card"] }] }) as MotionStudioSpec;
    expect(warned("Lift it on hover", scene(0, to))).toEqual([quiet]); expect(warned("Lift it on hover", scene(0, (from + to) / 2))).toEqual([]); expect(warned("Lift it on hover", scene(to, to + 1))).toEqual([]);
  });
  it("look for the move of one with a clock of its own on that clock", () => {
    const own: MotionStudioSpec = { ...FORMAT_EXAMPLE, interactions: FORMAT_EXAMPLE.interactions.map((i) => (i.trigger === "hover" ? { ...i, owns: ["more"] } : i)) };
    expect(validateMotionSpec(own).ok).toBe(true);
    expect(warned("Grow the button on hover", own)).toEqual([]);
  });
  it("do not take the move of another clock for their own", () => {
    // The hover's stretch is the one in which the first toggle moves, and its own part stands still there.
    const s = toggles(); Object.assign(s.interactions[3]!, { from: "a", to: "b" });
    expect(validateMotionSpec(s).ok).toBe(true);
    expect(warned("Lift the third on hover", s)).toEqual(["The hover interaction changes nothing between its two markers."]);
  });
  it("stores the warning with the version, and a selected run says what it cannot do", async () => {
    const source = project().source, p = motion().createProject({ title: "Clip", request: "Lift the card on hover", source, brief: [] });
    expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: none })).text).toContain("send the whole spec; a patch cannot.");
    expect(motion().version(p.id, 1)!.warnings).toContain("A hover interaction was asked for, but the piece has none.");
    const part = informed(p.id, { baseRevision: 1, selection: ["card"] });
    expect((await send(part, "motion_submit_spec", { baseRevision: 1, spec: FORMAT_EXAMPLE })).status).toBe(403);
    expect((await send(part, "motion_patch_spec", { baseRevision: 1, patch: fade() })).text).toContain("Run again with no parts selected.");
    expect(motion().version(p.id, 2)!.warnings.join()).not.toContain("Run again");
    expect(briefPages(motion().project(p.id)!, part.run, () => motion().base(p.id, 2)).join("\n")).toContain("this run cannot add it");
    motion().endRun(part.run.id, "done");
    const withdrawn = informed(p.id, { baseRevision: 2, instruction: "Remove the hover" });
    await send(withdrawn, "motion_submit_spec", { baseRevision: 2, spec: none }); motion().endRun(withdrawn.run.id, "done");
    await send(informed(p.id, { baseRevision: 3, instruction: "Make the title red" }), "motion_submit_spec", { baseRevision: 3, spec: none });
    expect(motion().version(p.id, 4)!.warnings.join()).not.toContain("interaction");
  });
  it("are taught to the maker, and checked by the auditor", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const pages = (over = {}) => briefPages(motion().project(p.id)!, run(p.id, { baseRevision: 1, ...over }).run, () => motion().base(p.id, 1)).join("\n");
    expect(pages()).toContain("that is a requirement");
    const auditor = run(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 });
    const audited = briefPages(motion().project(p.id)!, auditor.run, () => motion().base(p.id, 1)).join("\n");
    expect(audited).toContain("Interactions the request asks for must be in the stored spec");
    // Both look at every state as it is drawn, and at what has to move with a part.
    for (const told of [pages(), audited]) { expect(told).toContain('"interaction":"'); expect(told).toMatch(/halfway[^.]*end/); expect(told).toContain("shadow, outline and backing"); expect(told).not.toContain("judge those from the stored spec"); }
    expect(systemRules(auditor.run)).toContain("nobody asked for");
  });
  it("leave the auditor enough looks for ordinary frames, however many there are", async () => {
    for (const mode of ["recreate", "original"] as const) {
      const p = mode === "original" ? motion().createProject({ title: "T", request: "Make it interactive", mode, source: project().source, brief: [] }) : project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
      const told = briefPages(motion().project(p.id)!, run(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }).run, () => motion().base(p.id, 1)).join("\n");
      expect(told, mode).toContain(`${MOTION_RUN_LIMITS.views} looks`); expect(told).toContain("in one call, and keep at least 6 looks for plain frames");
      // Only what an interaction owns can be drawn apart from the rest of the timeline.
      expect(told).not.toMatch(/at rest with that one interaction/); expect(told).toContain("Without owns there is one timeline");
    }
  });
  it.skipIf(!resolveFfmpeg() || !resolveChromium())("shows an auditor the states that come after the video's end", async () => {
    // The piece is white while the video runs, and red from 1500 ms on.
    const p = project([], clip()), base = spec({ durationMs: 2000 }), made = { ...base, html: `${base.html}<div data-part="late"></div>`, styles: { ...base.styles, late: { position: "absolute", left: 0, top: 0, width: 640, height: 360, background: "#ff0000" } }, tracks: [...base.tracks, { id: "late-in", target: { part: "late" }, prop: "opacity", keys: [{ t: 0, v: 0 }, { t: 1500, v: 1, ease: "hold" }], source: { status: "estimated" } }] } as MotionStudioSpec;
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: made });
    const seen = await send(informed(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 }), "motion_view_frames", { timesMs: [500, 1800] });
    expect(seen.text).toContain("1 = 500 ms, 2 = 1800 ms (after the video's end; beside its last frame)");
    const img = sharp(Buffer.from(seen.images![0]!.data, "base64")), { data, info } = await img.removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const right = (row: number) => [...data.subarray((Math.round(info.height * row) * info.width + Math.round(info.width * 0.85)) * info.channels).subarray(0, 3)];
    const [early, after] = [right(0.3), right(0.8)];
    expect([early[1]! > 200, after[0]! > 200, after[1]! < 60]).toEqual([true, true, true]);
  });
});

describe("the states of an interaction", () => {
  const own = (): MotionStudioSpec => { const s = toggles(); s.styles.panel = { ...s.styles.panel!, background: "#ffffff" }; return s; }, look = (interaction: string, ...timesMs: number[]) => ["motion_view_frames", { timesMs, interaction }] as const;
  it("can be asked for by name once a spec is stored, and only by a name that is in it", async () => {
    const p = project(), r = informed(p.id);
    expect(await send(r, ...look("two-toggle", 1400))).toMatchObject({ status: 409, error: expect.stringContaining("no stored spec") });
    await send(r, "motion_submit_spec", { baseRevision: 0, spec: own() });
    expect(await send(r, ...look("two-togle", 1400))).toMatchObject({ status: 422, error: expect.stringContaining("one-toggle, two-toggle, three-hover, three-press") });
    expect((await send(r, ...look("two-toggle", ...Array.from({ length: 10 }, (_, i) => 1100 + i)))).status).toBe(400);
  });
  it.skipIf(!resolveChromium())("are drawn from the piece alone, for the maker and the auditor, and are no look at the video", async () => {
    const p = project(), r = informed(p.id);
    await send(r, "motion_submit_spec", { baseRevision: 0, spec: own() });
    const auditor = informed(p.id, { model: "gpt-6.3-astra", role: "auditor", baseRevision: 1 });
    for (const who of [r, auditor]) {
      const before = motion().run(who.run.id)!.framesSeen.length, seen = await send(who, ...look("two-toggle", 1100, 1400, 9000));
      expect(seen.text).toContain("two-toggle"); expect(seen.text).toContain("1 = 1100 ms, 2 = 1400 ms, 3 = 1700 ms"); expect(seen.text).toContain("click on two");
      expect(seen.images).toHaveLength(1); expect(motion().run(who.run.id)!.framesSeen).toHaveLength(before);
      const { data, info } = await sharp(Buffer.from(seen.images![0]!.data, "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const cell = (info.width - 12) / 3, blue = (col: number, x: number, y: number) => { const k = (cell - 12) / 300, at = (Math.round(info.height - 12 - (200 - y) * k) * info.width + Math.round(12 + col * cell + x * k)) * info.channels; return data[at + 2]! > 150 && data[at]! < 120; };
      // The second toggle runs from 10 to 110; the others stay where they are at rest.
      expect([0, 1, 2].map((c) => [blue(c, 30, 25), blue(c, 15, 75), blue(c, 80, 75), blue(c, 140, 75)])).toEqual([[true, true, false, false], [true, false, true, false], [true, false, false, true]]);
    }
  });
});

it.skipIf(!resolveChromium())("does not call the state of an interaction without owns apart from the rest", async () => {
  const p = project(), r = informed(p.id), s = toggles(); for (const i of s.interactions) delete i.owns;
  await send(r, "motion_submit_spec", { baseRevision: 0, spec: s });
  const { text } = await send(r, "motion_view_frames", { timesMs: [1100, 1400], interaction: "two-toggle" });
  expect(text).toContain("owns no parts"); expect(text).not.toContain("at rest but for");
});

describe("media in a spec", () => {
  it("comes from a person, never from a run that names a file", async () => {
    const p = project(), r = informed(p.id), hand = (baseRevision: number, media: unknown) => send(r, "motion_submit_spec", { baseRevision, spec: picture(media) }), gone = { root: "store", path: `uploads/u_${"a".repeat(32)}.png` } as const;
    const photo = (n: number) => JSON.parse(motion().version(p.id, n)!.specJson).slots.find((s: { id: string }) => s.id === "photo").media;
    const png = { root: "store", path: saveUpload(await sharp({ create: { width: 4, height: 4, channels: 3, background: "#fff" } }).png().toBuffer(), getStore(scope())).path } as const;
    let n = 0;
    // An address, a library file or a video in a picture's place is refused as it comes, and so is any other name.
    for (const media of [{ root: "remote", url: "https://example.com/a.png" }, { root: "library", path: "a/b.png" }, { root: "store", path: p.source.file }]) expect(await hand(0, media)).toMatchObject({ status: 422, code: "media" });
    for (const media of [gone, png]) expect(await hand(0, media)).toMatchObject({ status: 422, error: expect.stringContaining("not a file the person put in") });
    expect((await hand(n, null)).text).toContain(`revision ${++n}`); expect(photo(n)).toBeNull();
    // A person's own has to be a file of this workspace, of a kind the slot can show.
    for (const media of [gone, { root: "store", path: p.source.file }] as const) expect(() => editProject(scope(), p.id, n, { op: "media", slot: "photo", swap: { media } })).toThrow();
    expect(editProject(scope(), p.id, n, { op: "media", slot: "photo", swap: { media: png } }).revision).toBe(n + 1);
    // Once the person takes it out, no later version names it, and the cleaner still leaves it, because that one can be brought back.
    editProject(scope(), p.id, n + 1, { op: "media", slot: "photo", swap: { media: null } });
    const later = informed(p.id, { baseRevision: n + 2 }); expect((await send(later, "motion_submit_spec", { baseRevision: n + 2, spec: spec() })).text).toContain(`revision ${n + 3}`);
    expect([deleteUploads([png.path], getStore(scope())), uploadExists(png.path, getStore(scope()))]).toEqual([0, true]);
  });
});

describe("frame sheets", () => {
  it("picks the frame on screen at a time, never past the end", () => {
    const s = { ...SIZE, file: "" };
    expect([0, 199, 200, 5000].map((ms) => frameAt(ms, s)).map((f) => [f.frame, f.atMs])).toEqual([[0, 0], [1, 100], [2, 200], [9, 900]]);
    // Two frames at 30 a second are stored as 67 ms; there is no third.
    expect(frameAt(67, { ...s, durationMs: 67, fps: 30 })).toMatchObject({ frame: 1, atMs: 33 });
  });

  it("gives a frame the same whole time in the brief, on a contact sheet and in the drawn piece", () => {
    // The capture draws frame i at this time: frames/page.ts, pinned in the maker's capture test.
    const frameTimes = (n: number, fps: number) => Array.from({ length: n }, (_, i) => Math.floor((i * 1000) / fps + 1e-6));
    for (const fps of [22, 23.976, 24, 25, 29.97, 30, 59.94, 60]) {
      const frameMs = 1000 / fps, frames = Math.round(fps * 9), drawn = frameTimes(frames, fps), source = { fps: Math.round(fps * 1000) / 1000, durationMs: Math.round(frames * frameMs) };
      const measured = { source: { frameMs }, shots: drawn.map((_, i) => ({ startMs: Math.round(i * frameMs * 10) / 10 })) } as unknown as Measurement;
      expect(onFrames(measured).shots.map((x) => x.startMs)).toEqual(drawn);
      expect(drawn.map((ms) => frameAt(ms, source)).map((f) => [f.frame, f.atMs])).toEqual(drawn.map((ms, i) => [i, ms]));
    }
  });
  it.skipIf(!resolveFfmpeg())("returns one labelled picture holding the frames asked for, and notes that the run got it", async () => {
    const p = project(undefined, clip()), r = run(p.id), out = await send(r, "motion_view_frames", { timesMs: [0, 499, 500, 990] }), jpeg = Buffer.from(out.images![0]!.data, "base64"), m = await sharp(jpeg).metadata();
    expect(out.text).toContain("2 = 400 ms"); expect(out.images).toHaveLength(1);
    expect(motion().run(r.run.id)!.framesSeen).toEqual([[0, 400, 500, 900]]);
    expect([m.format, m.width, m.height]).toEqual(["jpeg", 2 * 76 + 12, 2 * 78 + 12]);
    const at = async (col: number, row: number) => (await sharp(jpeg).extract({ left: 12 + col * 76 + 20, top: 12 + row * 78 + 30 + 10, width: 8, height: 8 }).greyscale().raw().toBuffer())[0]!;
    expect([await at(0, 0), await at(1, 0), await at(0, 1), await at(1, 1)].map((v) => (v > 128 ? "white" : "black"))).toEqual(["black", "black", "white", "white"]);
    unlinkSync(workspaceMediaPath(scope(), p.source.file));
    expect((await send(r, "motion_view_frames", { timesMs: [0] })).status).toBe(404);
    expect(motion().run(r.run.id)!.framesSeen).toHaveLength(1);
  });
  it.skipIf(!resolveFfmpeg())("shows the last frame there is when the file holds fewer than its length says", async () => {
    const out = await send(run(project(undefined, clip(0.8)).id), "motion_view_frames", { timesMs: [990] });
    expect(out.text).toContain("1 = 700 ms");
  });
});

it("the advice on rebuilding a video goes to the makers that rebuild one, not to an original piece", () => {
  const maker = run(project().id).run;
  expect(systemRules(maker)).toContain(motionRebuild);
  expect(systemRules(maker, "original")).not.toContain(motionRebuild);
});
