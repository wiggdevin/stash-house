// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { getStore, saveUpload } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import type { Measurement } from "@stash/maker/motion-studio/measurement";
import type { MotionStudioSlot, MotionStudioSpec } from "@stash/schema";
import { footageNotes, originalFootage } from "@/agent-server/motion/footage";
import { editProject, openProject, restoreProject, undoProject } from "@/agent-server/motion/projects";
import { clip, informed, motion, project, removeTemps, scope, send, spec, tempStores } from "./kit";

tempStores("motion-footage");
afterEach(removeTemps);

type Box = [x: number, y: number, w: number, h: number];
const part = (id: string, kind: string, box: Box, from: number, to: number, more: object = {}) => ({
  id, kind, strategy: "regions", color: [0, 0, 0], parent: null, stack: 1, visible: [{ startMs: from, endMs: to }], startsBy: from > 0 ? "appears" : "shot", endsBy: to < 1000 ? "disappears" : "shot", moves: [],
  boxes: Array.from({ length: 10 }, (_, i) => i * 100).filter((t) => t >= from && t < to).map((t) => ({ t, x: box[0], y: box[1], w: box[2], h: box[3], opacity: 1 })), ...more,
});
/** A bar that grows, with labels on it that never move by themselves, and a title that is there all along. */
const measured = (kind = "graphics", slots: object[] = []) => ({
  version: 1, source: { width: 640, height: 360 }, transitions: [], links: [],
  shots: [{ id: "s1", startMs: 0, endMs: 1000, kind, slots, parts: [
    part("s1.dot", "shape", [0.26, 0.45, 0.02, 0.04], 600, 1000, { parent: "s1.bar" }), part("s1.bar", "surface", [0.2, 0.4, 0.5, 0.2], 0, 1000, { moves: [{}] }),
    part("s1.early", "text", [0.3, 0.45, 0.1, 0.05], 0, 400, { parent: "s1.bar" }), part("s1.late", "text", [0.5, 0.45, 0.1, 0.05], 500, 1000, { parent: "s1.bar" }), part("s1.title", "title", [0.1, 0.1, 0.4, 0.1], 0, 1000),
  ] }],
}) as unknown as Measurement;
const film = (over: Partial<MotionStudioSlot> = {}): MotionStudioSlot => ({ id: "film", kind: "video", media: { root: "store", path: `uploads/u_${"a".repeat(32)}.mp4` }, alt: "", startMs: 0, inMs: 0, outMs: 1000, provenance: { from: "reference", frameMs: 0, endMs: 1000, region: { x: 0, y: 0, width: 1, height: 1 } }, ...over }) as MotionStudioSlot;
const FULL = { position: "absolute", left: 0, top: 0, width: 640, height: 360 };
/** The video laid under everything, as one slot. */
const covers = (over: object = {}, slot = film(), style: object = FULL): MotionStudioSpec => ({ ...spec(), html: '<video data-part="film" data-slot="film"></video>', styles: { film: style }, fit: {}, splits: {}, tracks: [], slots: [slot], ...over }) as unknown as MotionStudioSpec;
const TEXT = { position: "absolute", fontSize: 14, color: "#ffffff", height: 20, width: 80 };
/** The same with the bar and its first label made as parts. */
const made = (slot = film()) => covers({
  html: '<video data-part="film" data-slot="film"></video><div data-part="bar"><p data-part="label">Early</p></div>', fit: { label: { mode: "shrink" } },
  styles: { film: FULL, bar: { position: "absolute", left: 128, top: 144, width: 320, height: 72 }, label: { ...TEXT, left: 64, top: 18 } }, scenes: [{ id: "one", name: "One", startMs: 0, endMs: 400, parts: ["label"] }],
}, slot);

describe("footage that stands in for making it", () => {
  it("says how much of the piece it is, by area and time", () => {
    expect(originalFootage(covers())).toBe(1);
    expect(originalFootage(covers({}, film(), { ...FULL, width: 320 }))).toBe(0.5);
    // Half the area for half the time.
    expect(originalFootage(covers({ scenes: [{ id: "one", name: "One", startMs: 0, endMs: 500, parts: ["film"] }] }, film(), { ...FULL, width: 320 }))).toBe(0.25);
    expect(originalFootage(covers({}, film(), { ...FULL, opacity: 0 }))).toBe(0);
    // Two that lie over each other count once, and what a frame cuts off does not count.
    expect(originalFootage(covers({ html: '<video data-part="film" data-slot="film"></video><video data-part="again" data-slot="film"></video>', styles: { film: FULL, again: FULL } }))).toBe(1);
    expect(originalFootage(covers({ html: '<div data-part="hole"><video data-part="film" data-slot="film"></video></div>', styles: { hole: { ...FULL, width: 320, overflow: "hidden" }, film: FULL } }))).toBe(0.5);
    // A person's own video, a slot that is still empty, and no footage at all.
    expect([originalFootage(covers({}, film({ provenance: { from: "user" } } as Partial<MotionStudioSlot>))), originalFootage(covers({}, film({ media: null } as Partial<MotionStudioSlot>))), originalFootage(spec())]).toEqual([0, 0, 0]);
  });
  it("names the moving parts that are only in the footage, still labels on a moving surface too, type and surfaces first", () => {
    const [note, ...rest] = footageNotes(covers(), measured());
    expect(rest).toEqual([]); expect(note).toContain("100% of this piece"); expect([...note!.matchAll(/s1\.\w+/g)].map(String)).toEqual(["s1.bar", "s1.early", "s1.late", "s1.dot"]);
    expect(note).toContain("s1.late (text, 500 to 1000 ms");
  });
  it("leaves out what has a part of its own, named in alreadyShows or not, and what is the filmed picture", () => {
    for (const s of [made(), made(film({ alreadyShows: ["bar"] } as Partial<MotionStudioSlot>))]) expect([...footageNotes(s, measured())[0]!.matchAll(/s1\.\w+/g)].map(String)).toEqual(["s1.late", "s1.dot"]);
    expect(footageNotes(covers(), measured("graphics", [{ part: "s1.bar" }]))[0]).not.toContain("s1.bar");
    expect([footageNotes(covers(), measured("footage")), footageNotes(covers(), null), footageNotes(spec(), measured())]).toEqual([[], [], []]);
  });
  it("looks only at the time and place the footage was cut from", () => {
    const names = (region: object, frameMs: number, endMs: number) => footageNotes(covers({}, film({ provenance: { from: "reference", frameMs, endMs, region } } as Partial<MotionStudioSlot>)), measured()).flatMap((n) => [...n.matchAll(/s1\.\w+/g)].map(String));
    expect(names({ x: 0, y: 0, width: 1, height: 0.3 }, 0, 1000)).toEqual([]);
    expect(names({ x: 0.28, y: 0.4, width: 0.15, height: 0.2 }, 0, 400)).toEqual(["s1.early"]);
    expect(names({ x: 0, y: 0, width: 1, height: 1 }, 500, 1000)).toEqual(["s1.bar", "s1.late", "s1.dot"]);
  });
  it.skipIf(!resolveFfmpeg())("tells the maker on a hand-in and keeps the share with every version, however that came to be", async () => {
    const source = clip(), p = motion().createProject({ title: "Clip", request: "", source, brief: [], measured: { measurement: JSON.stringify(measured()), summary: { shots: [], unmeasured: [] } } }), r = informed(p.id);
    const out = await send(r, "motion_submit_spec", { baseRevision: 0, spec: covers({}, film({ media: null, startMs: undefined, inMs: undefined, outMs: undefined, provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } } as Partial<MotionStudioSlot>)) });
    expect(out.status).toBe(200); expect(out.text).toContain("100% of this piece"); expect(out.text).toContain("s1.bar (surface");
    const { path } = saveUpload(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isommp42"), Buffer.from([0, 0, 0, 8]), Buffer.from("moov")]), getStore(scope()));
    motion().endRun(r.run.id, "done");
    expect(editProject(scope(), p.id, 1, { op: "media", slot: "film", swap: { media: { root: "store", path } } }).originalFootage).toBe(0);
    expect(undoProject(scope(), p.id, 2).originalFootage).toBe(1); expect(restoreProject(scope(), p.id, 2).originalFootage).toBe(0);
    expect(openProject(scope(), p.id).versions.map((v) => v.originalFootage)).toEqual([1, 0, 1, 0]);
  }, 30_000);
  it("does not listen to what a run says about it", async () => {
    const p = project(), r = informed(p.id);
    await send(r, "motion_submit_spec", { baseRevision: 0, spec: spec(), originalFootage: 1 });
    expect(motion().version(p.id, 1)!.originalFootage).toBe(0);
  });
});
