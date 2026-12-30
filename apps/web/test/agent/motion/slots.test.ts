// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getStore, saveUpload, workspaceMediaPath, type MotionSource } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import type { MotionStudioRegion, MotionStudioSlot, MotionStudioSpec } from "@stash/schema";
import { edgeColour, hiddenOwn, keepMedia, pixelsOf, withoutBackground } from "@/agent-server/motion/slots";
import { alike, covered, placer } from "@/agent-server/motion/placed";
import { checkEdit } from "@/agent-server/motion/specs";
import { editProject, readVersion, undoProject } from "@/agent-server/motion/projects";
import { exportProject, mp4Stream } from "@/agent-server/motion/exports";
import { frameAt } from "@/agent-server/motion/frames";
import { withMotionJob } from "@/agent-server/motion/jobs";
import { motionCall } from "@/agent-server/motion/calls";
import { JOBS_FOLDER, motionGlobals, motionWorkRoot } from "@/agent-server/motion/state";
import { informed, motion, picture, project, removeTemps, scope, send, spec, temp, tempStores } from "./kit";

tempStores("motion-slots");
afterEach(removeTemps);

const W = 160, H = 90;
/** A clip with a noisy patch (real pixels to compare) at 40,20 that slides in until frame 5, and a flat ground. */
function moving(): MotionSource {
  const f = join(temp(), "clip.mp4");
  execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=0x203040:s=${W}x${H}:r=10:d=1`, "-f", "lavfi", "-i", "testsrc=s=40x30:r=10:d=1,trim=end_frame=1,loop=-1:1", "-filter_complex", "[0][1]overlay=x='if(lt(n,5),n*8,40)':y=20:shortest=1,format=yuv444p", "-qp", "0", "-c:v", "libx264", "-colorspace", "smpte170m", f], { timeout: 30_000 });
  return { width: W, height: H, durationMs: 1000, fps: 10, file: saveUpload(readFileSync(f), getStore(scope())).path };
}
const PATCH: MotionStudioRegion = { x: 40 / W, y: 20 / H, width: 40 / W, height: 30 / H };
const cut = (over: object = {}) => ({ from: "reference" as const, frameMs: 800, region: PATCH, ...over });
/** The small spec with a picture slot that says where its picture is in the video. */
const wants = (provenance: object = cut(), more: Partial<MotionStudioSlot> = {}): MotionStudioSpec => { const s = picture(null); return { ...s, slots: s.slots.map((x) => (x.id === "photo" ? { ...x, provenance, ...more } : x)) as MotionStudioSlot[] }; };
const slot = (s: MotionStudioSpec, id = "photo") => s.slots.find((x) => x.id === id) as Extract<MotionStudioSlot, { kind: "image" }>;
const stored = (id: string, revision = motion().project(id)!.revision) => JSON.parse(motion().version(id, revision)!.specJson) as MotionStudioSpec;
const fileOf = (s: MotionStudioSpec) => workspaceMediaPath(scope(), (slot(s).media as { path: string }).path);
const own = async (colour: string) => saveUpload(await sharp({ create: { width: 9, height: 9, channels: 3, background: colour } }).png().toBuffer(), getStore(scope())).path;

describe("the way pixels are cut", () => {
  it("takes every pixel a region touches, and never one outside the frame", () => {
    expect(pixelsOf(PATCH, W, H)).toEqual({ left: 40, top: 20, width: 40, height: 30 });
    expect(pixelsOf({ x: 0.5, y: 0.5, width: 0.5, height: 0.5 }, 101, 51)).toEqual({ left: 50, top: 25, width: 51, height: 26 });
  });
  it("takes a flat background away so that laying it on that colour gives the crop back, and leaves other edges alone", () => {
    const w = 20, h = 20, bg = [200, 40, 30] as const, rgb = Buffer.alloc(w * h * 3), soft = (x: number, y: number) => (x < 6 || y < 6 || x > 13 || y > 13 ? 0 : x === 6 || x === 13 ? 0.5 : 1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) rgb[(y * w + x) * 3 + c] = Math.round(bg[c]! + (250 - bg[c]!) * soft(x, y));
    expect(edgeColour(rgb, w, h)).toEqual([...bg]);
    const clear = withoutBackground(rgb, w, h, bg)!, at = (x: number, y: number) => [...clear.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)];
    expect([at(0, 0)[3], at(10, 10)]).toEqual([0, [250, 250, 250, 255]]);
    // Half covered at the outline: half clear, and the icon's own colour, not a mix with the old background.
    expect(at(6, 10)[3]).toBeGreaterThan(120); expect(at(6, 10)[3]).toBeLessThan(135); expect(Math.min(...at(6, 10).slice(0, 3))).toBeGreaterThan(245);
    let worst = 0;
    for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(bg[c]! + ((clear[i * 4 + c]! - bg[c]!) * clear[i * 4 + 3]!) / 255 - rgb[i * 3 + c]!));
    expect(worst).toBeLessThanOrEqual(2);
    for (let x = 0; x < w; x++) rgb[x * 3] = x * 12;
    expect(edgeColour(rgb, w, h)).toBeNull();
  });
  it("tells where parts stand at a time, by the numbers of the spec", () => {
    const at = (s: MotionStudioSpec, ms: number) => Object.fromEntries(placer(s)(ms).map((p) => [p.part, p])), round = (b: MotionStudioRegion) => Object.values(b).map((n) => Math.round(n * 1000) / 1000), base = spec();
    expect(at(base, 0).other).toEqual({ part: "other", box: { x: 20 / 640, y: 200 / 360, width: 200 / 640, height: 30 / 360 }, exact: true, opacity: 1, words: true, within: [] });
    // The title is laid out by the page, so all that is known is the card it is in, which moves.
    expect(at(base, 500).title).toMatchObject({ exact: false, within: ["card"], box: { x: 30 / 640, width: 300 / 640 } });
    const track = (prop: string, v: number) => ({ id: prop, target: { part: "card" }, prop, keys: [{ t: 0, v }], source: { status: "estimated" } }), box = { position: "absolute", right: 10, bottom: "10%", width: "50%", height: 20 };
    const s = { ...base, html: '<div data-part="card"><div data-part="in"></div></div><p data-part="other">Side line</p>', styles: { card: base.styles.card, in: box, other: base.styles.other }, tracks: [track("scale", 0.5), track("opacity", 0.5)], splits: {}, fit: { other: { mode: "shrink" } }, scenes: [{ id: "one", name: "One", startMs: 0, endMs: 500, parts: ["other"] }] } as unknown as MotionStudioSpec, now = at(s, 0);
    expect([round(now.card!.box), now.card!.opacity]).toEqual([[95 / 640, 50 / 360, 150 / 640, 60 / 360].map((n) => Math.round(n * 1000) / 1000), 0.5]);
    expect(round(now.in!.box)).toEqual([(95 + 70) / 640, (50 + 44) / 360, 75 / 640, 10 / 360].map((n) => Math.round(n * 1000) / 1000)); expect(Object.keys(at(s, 700))).toEqual(["card", "in"]);
    const half = { x: 0, y: 0, width: 0.5, height: 1 }, all = { x: 0, y: 0, width: 1, height: 1 }; expect([covered(half, all), covered(all, half), alike(half, all), alike(half, { ...half, x: 0.5 })]).toEqual([1, 0.5, 0.5, 0]);
  });
});

describe("a part that a person drags past an edge", () => {
  const part = (over: object = {}) => ({ position: "absolute", left: 100, top: 20, width: 100, height: 40, ...over });
  /** A box in a card of 300 by 120 that cuts off what is outside it. */
  const boxed = (inner: object = {}, over: object = {}, card: object = {}): MotionStudioSpec => { const s = spec(); return { ...s, html: '<div data-part="card"><div data-part="inner"></div></div><p data-part="other">Side line</p>', styles: { card: { ...s.styles.card, overflow: "hidden", ...card }, inner: part(inner), other: s.styles.other }, splits: {}, slots: [], fit: { other: { mode: "shrink" } }, tracks: s.tracks.slice(0, 1), ...over } as unknown as MotionStudioSpec; };
  const drag = (s: MotionStudioSpec, x: number, y = 0, parts = ["inner"]) => { const done = checkEdit(s, { op: "offset", parts, by: { x, y } }); if (!done.ok) throw new Error(done.problems.join()); return { spec: done.spec, notes: done.draft.warnings!.filter((w) => /cuts it off/.test(w)) }; };
  it("is moved all the same, and the answer names it and what cuts it off", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: boxed() });
    const out = editProject(scope(), p.id, 1, { op: "offset", parts: ["inner"], by: { x: 150, y: 0 } });
    expect([out.revision, out.warnings.filter((w) => w.includes("inner"))]).toEqual([2, ['"inner" now reaches past the edge of "card", which cuts it off there: about 50% of its box is hidden at 0 ms.']]);
    expect(editProject(scope(), p.id, 2, { op: "offset", parts: ["inner"], by: { x: 60, y: 0 } }).warnings.join()).toContain('"inner" is now wholly outside "card"');
    // Half way back it is still cut; all the way back it is not.
    expect(editProject(scope(), p.id, 3, { op: "offset", parts: ["inner"], by: { x: -60, y: 0 } }).warnings.join()).toContain("about 50%");
    expect(editProject(scope(), p.id, 4, { op: "offset", parts: ["inner"], by: { x: -150, y: 0 } }).warnings.join()).not.toContain("cuts it off");
  });
  it("says nothing when nothing more is cut off than was meant to be", () => {
    expect(drag(boxed(), 90).notes).toEqual([]);
    expect(drag(boxed({}, {}, { overflow: "visible" }), 250).notes).toEqual([]);
    expect(drag(boxed(), 250, 0, ["card"]).notes).toEqual([]);
    // A picture larger than its frame, and a part that comes in from outside.
    expect(drag(boxed({ left: -100, width: 500 }), 40).notes).toEqual([]);
    const slide = { id: "in", target: { part: "inner" }, prop: "x", keys: [{ t: 0, v: -300 }, { t: 500, v: 0 }], source: { status: "estimated" } };
    expect(drag(boxed({}, { tracks: [slide] }), 0, 5).notes).toEqual([]);
  });
  it("says nothing when the numbers do not tell where the part is", () => {
    for (const inner of [{ position: "relative", left: 0 }, { rotate: 20 }, { maxWidth: 50 }, { marginLeft: 10 }]) expect(drag(boxed(inner), 250).notes).toEqual([]);
    // Turned together with the card, it lies in it as before.
    expect(drag(boxed({}, {}, { rotate: 20 }), 150).notes).toHaveLength(1);
  });
  it("knows a part inside a card that the page itself centres, also through a layer pinned to its sides", () => {
    const html = '<div data-part="stage"><div data-part="card"><div data-part="layer"><div data-part="inner"></div></div></div></div><p data-part="other">Side line</p>', styles = (card: object = {}, layer: object = {}) => ({
      stage: { position: "absolute", left: 0, top: 0, width: 640, height: 360, display: "flex", alignItems: "center", justifyContent: "center" }, card: { width: 300, height: 120, flexShrink: 0, overflow: "hidden", ...card },
      layer: { position: "absolute", left: 0, top: 0, right: 0, bottom: 0, margin: 0, ...layer }, inner: part(), other: spec().styles.other,
    });
    const of = (...a: Parameters<typeof styles>) => boxed({}, { html, styles: styles(...a), tracks: [] }), card = placer(of())(0).find((p) => p.part === "card")!;
    expect([card.exact, card.inside]).toEqual([false, { from: "card", box: { x: 0, y: 0, width: 300, height: 120 } }]);
    expect(drag(of(), 150).notes).toEqual(['"inner" now reaches past the edge of "card", which cuts it off there: about 50% of its box is hidden at 0 ms.']);
    // A row that may grow the card, or a layer the page lays out: nobody can tell from the numbers.
    expect(drag(of({ flexGrow: 1 }), 150).notes).toEqual([]);
    expect(drag(of({}, { position: "relative" }), 150).notes).toEqual([]);
  });
  it("counts where a person moved it wherever parts are placed", () => {
    const at = placer(drag(boxed({ scale: 0.5 }, { tracks: [] }), 30, 10).spec)(0).find((p) => p.part === "inner")!.box;
    expect([at.x * 640, at.y * 360, at.width * 640].map(Math.round)).toEqual([20 + 100 + 30 + 25, 20 + 20 + 10 + 10, 50]);
  });
});

describe.skipIf(!resolveFfmpeg())("a picture slot of a run", () => {
  it("is filled with the video's own pixels, reported as reused, and shown to the maker", async () => {
    const p = project(undefined, moving()), r = informed(p.id), out = await send(r, "motion_submit_spec", { baseRevision: 0, spec: wants() });
    expect(out.status).toBe(200);
    expect(out.text).toContain("1 = photo, 40x30 pixels at 800 ms"); expect(out.images).toHaveLength(1);
    const s = stored(p.id), png = sharp(fileOf(s)), meta = await png.metadata();
    expect([meta.format, meta.width, meta.height, meta.hasAlpha]).toEqual(["png", 40, 30, false]);
    const frame = execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-ss", "0.75", "-i", workspaceMediaPath(scope(), p.source.file), "-frames:v", "1", "-vf", "crop=40:30:40:20:exact=1,format=rgb24", "-f", "rawvideo", "pipe:1"], { timeout: 30_000 });
    const pixels = await png.raw().toBuffer(); let far = 0; for (let i = 0; i < frame.length; i++) far = Math.max(far, Math.abs(frame[i]! - pixels[i]!));
    expect([pixels.length, far <= 2]).toEqual([frame.length, true]);
    expect(s.report.reused).toEqual([{ slot: "photo", what: expect.stringContaining(", cut from the original video") }]);
    expect(motion().version(p.id, 1)!.uploads).toEqual([(slot(s).media as { path: string }).path]);
  });
  it("can be corrected in the same run with a patch, and is kept while its cut stays the same", async () => {
    const p = project(undefined, moving()), r = informed(p.id);
    await send(r, "motion_submit_spec", { baseRevision: 0, spec: wants() });
    const one = slot(stored(p.id)), patch = (s: object, base: number) => send(r, "motion_patch_spec", { baseRevision: base, parts: ["photo"], patch: { slots: [{ ...one, media: null, ...s }] } });
    const same = await patch({ alt: "A test card" }, 1);
    expect([same.images, slot(stored(p.id)).media, slot(stored(p.id)).alt]).toEqual([[], one.media, "A test card"]);
    const next = await patch({ provenance: cut({ region: { ...PATCH, width: 20 / W } }) }, 2);
    expect(next.text).toContain("20x30 pixels"); expect(slot(stored(p.id)).media).not.toEqual(one.media);
    expect(existsSync(fileOf(stored(p.id, 1)))).toBe(true);
  });
  it("knows which words the cut already shows, and says which are shown twice or nowhere", async () => {
    const p = project(undefined, moving()), r = informed(p.id), over = cut({ region: { x: 0.02, y: 0.1, width: 0.6, height: 0.9 } }), names = (provenance: object, alreadyShows?: string[]) => { const s = wants(provenance); return { ...s, slots: s.slots.map((x) => (x.id === "photo" ? { ...x, ...(alreadyShows ? { alreadyShows } : {}) } : x)) }; };
    const twice = await send(r, "motion_submit_spec", { baseRevision: 0, spec: names(over) }); expect(twice.text).toMatch(/also covers [^;]*"other"[^;]*seen twice; if they are in the cut, name the parts in alreadyShows/);
    const told = await send(r, "motion_submit_spec", { baseRevision: 1, spec: names(over, ["other"]) }); expect(told.text).not.toContain('"other"'); expect(slot(stored(p.id))).toMatchObject({ alreadyShows: ["other"], provenance: { from: "reference" } }); expect(slot(stored(p.id)).media).not.toBeNull();
    const nowhere = await send(r, "motion_submit_spec", { baseRevision: 2, spec: names(cut(), ["other"]) }); expect(nowhere.text).toContain('alreadyShows names "other", which stands outside the region, so it would show nowhere');
  });
  it("stays empty with the reason when there is no picture there, and says what is wrong with a poor one", async () => {
    const p = project(undefined, moving()), r = informed(p.id); let base = 0;
    const tries: [object, RegExp, boolean][] = [
      [cut({ frameMs: 5000 }), /after the end of the video/, false], [cut({ region: { x: 0, y: 0, width: 0.02, height: 0.5 } }), /only 4x45 pixels/, false], [cut({ region: { x: 0.7, y: 0.7, width: 0.2, height: 0.2 } }), /one flat colour/, false],
      [cut({ frameMs: 200, region: { x: 16 / W, y: 20 / H, width: 40 / W, height: 30 / H } }), /still moving, fading or blurred at 200 ms/, true], [cut({ region: { x: 0.02, y: 0.1, width: 0.6, height: 0.9 } }), /also covers "other", shown as live text/, true],
      [cut({ cutout: true, region: { x: 45 / W, y: 25 / H, width: 20 / W, height: 20 / H } }), /no one flat colour all round it/, true],
    ];
    for (const [provenance, why, filled] of tries) {
      const out = await send(r, "motion_submit_spec", { baseRevision: base++, spec: wants(provenance) });
      expect(out.text).toMatch(why); expect(!!slot(stored(p.id)).media).toBe(filled);
      expect(motion().version(p.id, base)!.warnings.some((w) => why.test(w))).toBe(true);
    }
  });
  it("leaves no file behind when the spec is not stored", async () => {
    const p = project(undefined, moving()), r = informed(p.id), files = () => getStore(scope()).prepare("SELECT path FROM uploads WHERE workspace_id=:workspace").all().length, before = files();
    const sending = send(r, "motion_submit_spec", { baseRevision: 0, spec: wants() });
    motion().endRun(r.run.id, "stopped");
    expect((await sending).status).not.toBe(200); expect(files()).toBe(before);
  });
});

/** A clip in which every frame differs, at a rate whose frames fall between whole milliseconds. It names no colour matrix. */
function film(size = "161x90", seconds = 2, rate = "22.06"): MotionSource {
  const f = join(temp(), "film.mp4"), [width, height] = size.split("x").map(Number) as [number, number];
  execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${width + (width % 2)}x${height}:r=${rate}:d=${seconds}`, "-f", "lavfi", "-i", `sine=d=${seconds}`, "-vf", `format=yuv444p,crop=${width}:${height}:0:0:exact=1`, "-c:v", "libx264", "-crf", "4", "-bf", "2", "-g", "250", f]);
  return { width, height, durationMs: Math.round((Math.ceil(seconds * Number(rate)) * 1000) / Number(rate)), fps: Number(rate), file: saveUpload(readFileSync(f), getStore(scope())).path };
}
const PART: MotionStudioRegion = { x: 0.2, y: 0.1, width: 0.5, height: 0.8 };
/** Two scenes of half a second, the second one with footage. */
const filmed = (from: object = {}, more: object = {}): MotionStudioSpec => {
  const s = picture(null);
  return { ...s, html: s.html.replace(/<img ([^>]*)>/, "<video $1></video>"), scenes: [{ id: "one", name: "One", startMs: 0, endMs: 500, parts: ["other"] }, { id: "two", name: "Two", startMs: 500, endMs: 1000, parts: ["photo"] }],
    slots: s.slots.map((x) => (x.id === "photo" ? { id: "photo", kind: "video", media: null, alt: "Waves", provenance: { from: "reference", frameMs: 700, region: PART, ...from }, ...more } : x)) } as MotionStudioSpec;
};
type Video = Extract<MotionStudioSlot, { kind: "video" }>;
const footage = (s: MotionStudioSpec) => slot(s) as unknown as Video;
/** How light every pixel of every frame is. Colour is kept at half the size, so it is no measure for a pattern this fine. */
const frames = (file: string, w: number, h: number, crop = ""): Buffer[] => {
  const all = execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-i", file, "-vf", `extractplanes=y${crop}`, "-f", "rawvideo", "pipe:1"], { maxBuffer: 1 << 28 }), one = w * h;
  return Array.from({ length: all.length / one }, (_, i) => all.subarray(i * one, (i + 1) * one));
};
const apartBy = (a: Buffer, b: Buffer) => { let n = 0; for (let i = 0; i < a.length; i++) n += Math.abs(a[i]! - b[i]!); return n / a.length; };
const jobFolders = () => { try { return readdirSync(motionWorkRoot(JOBS_FOLDER)); } catch { return []; } };
const uploadCount = () => getStore(scope()).prepare("SELECT path FROM uploads WHERE workspace_id=:workspace").all().length;

describe.skipIf(!resolveFfmpeg())("a video slot of a run", () => {
  it("is filled with the very frames the scene needs, silent, in BT.709 and quick to seek", async () => {
    const p = project(undefined, film()), out = await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: filmed() });
    expect([out.status, out.text]).toEqual([200, expect.stringMatching(/1 = photo, 82x72 pixels of footage from 679 to 1200 ms, its first frame shown/)]); expect(out.images).toHaveLength(1);
    const s = stored(p.id), v = footage(s), file = fileOf(s);
    // Frame 15 starts at 679.96 ms, so the footage is entered 20.04 ms into it, and the rest of a millisecond later.
    expect(v).toMatchObject({ startMs: 500, inMs: 20.926, outMs: 520.926, provenance: { from: "reference", frameMs: 700, endMs: 1200, region: PART } });
    expect(s.report.reused).toEqual([{ slot: "photo", what: expect.stringContaining("cut from the original video") }]);
    const info = JSON.parse(String(execFileSync(resolveFfmpeg()!.ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt,has_b_frames,color_space,color_primaries,color_transfer,color_range:frame=key_frame", "-of", "json", file]))) as { streams: object[]; frames: { key_frame: number }[] };
    expect(info.streams).toEqual([expect.objectContaining({ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", has_b_frames: 0, color_space: "bt709", color_primaries: "bt709", color_transfer: "bt709", color_range: "tv" })]);
    expect(info.frames.flatMap((f, i) => (f.key_frame ? [i] : []))).toEqual([0, 8]);
    const theirs = frames(workspaceMediaPath(scope(), p.source.file), 82, 72, ",crop=82:72:32:9:exact=1"), mine = frames(file, 82, 72), first = frameAt(700, p.source).frame;
    expect([first, mine.length]).toEqual([15, 12]);
    for (const [i, m] of mine.entries()) {
      const own = apartBy(m, theirs[first + i]!);
      expect(own).toBeLessThan(2); for (const beside of [-1, 1]) expect(apartBy(m, theirs[first + i + beside]!)).toBeGreaterThan(own * 3);
    }
    // At every moment of the scene the slot points at the frame the video shows at that moment.
    for (let t = 500; t < 1000; t++) expect(first + Math.floor(((v.inMs! + t - v.startMs!) / 1000 + 0.0001) * p.source.fps)).toBe(frameAt(700 + t - 500, p.source).frame);
  });
  it("keeps the colours of a video in another colour matrix and range", async () => {
    const f = join(temp(), "old.mp4"), bin = resolveFfmpeg()!.ffmpeg;
    execFileSync(bin, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xd03a20:s=160x90:r=10:d=2", "-vf", "scale=out_color_matrix=bt601:out_range=pc,format=yuv420p,setparams=colorspace=smpte170m:range=pc", "-c:v", "libx264", "-crf", "4", "-colorspace", "smpte170m", "-color_range", "pc", f]);
    const p = project(undefined, { width: 160, height: 90, durationMs: 2000, fps: 10, file: saveUpload(readFileSync(f), getStore(scope())).path });
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: filmed() });
    const rgb = execFileSync(bin, ["-v", "error", "-i", fileOf(stored(p.id)), "-frames:v", "1", "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", "-f", "rawvideo", "pipe:1"]);
    for (const [i, c] of [0xd0, 0x3a, 0x20].entries()) expect(Math.abs(rgb[3000 + i]! - c)).toBeLessThanOrEqual(3);
  });
  it("says so when a still picture stands frozen over footage of the same place, until the footage names it", async () => {
    const p = project(undefined, film()), r = informed(p.id), logo = { x: 0.3, y: 0.3, width: 0.2, height: 0.2 }, of = (b: MotionStudioRegion) => ({ position: "absolute" as const, left: b.x * 640, top: b.y * 360, width: b.width * 640, height: b.height * 360 });
    const over = (at: MotionStudioRegion, alreadyShows?: string[]): MotionStudioSpec => { const s = filmed({}, alreadyShows ? { alreadyShows } : {}); return { ...s, html: `${s.html}<div data-part="badge"><img data-part="logo" data-slot="logo"></div>`, styles: { ...s.styles, photo: of(PART), badge: of(at), logo: { width: "100%", height: "100%" } }, slots: [...s.slots, { id: "logo", kind: "image", media: null, alt: "The logo", provenance: { from: "reference", frameMs: 700, region: logo } }] } as MotionStudioSpec; };
    const plain = await send(r, "motion_submit_spec", { baseRevision: 0, spec: over(logo) }); expect(plain.text).toMatch(/slot "photo": "logo" is a still picture of a place this footage also plays \(at \d+ ms\), so it stands frozen over the moving picture; name it in alreadyShows of this slot/);
    expect(motion().version(p.id, 1)!.warnings.join()).toContain("stands frozen");
    expect((await send(r, "motion_submit_spec", { baseRevision: 1, spec: over(logo, ["badge"]) })).text).not.toContain("frozen");
    // Put somewhere else, it is no longer what plays under it.
    expect((await send(r, "motion_submit_spec", { baseRevision: 2, spec: over({ ...logo, y: 0.65 }) })).text).not.toContain("frozen");
  });
  it("is used again while it reaches far enough, and cut again when it does not", async () => {
    const p = project(undefined, film()), r = informed(p.id); let base = 0;
    const next = async (s: MotionStudioSpec) => { const out = await send(r, "motion_submit_spec", { baseRevision: base++, spec: s }); expect(out.status).toBe(200); return { out, v: footage(stored(p.id)) }; };
    const one = (await next(filmed())).v, shorter = await next(filmed({}, { inMs: 0, outMs: 200 }));
    expect([shorter.out.images, shorter.v.media, shorter.v.inMs, shorter.v.outMs]).toEqual([[], one.media, 20.926, 220.926]);
    // Its own words about how far a file reaches do not count.
    const longer = await next({ ...filmed({ endMs: 9000 }, { media: one.media }), scenes: [{ id: "two", name: "Two", startMs: 100, endMs: 1000, parts: ["photo"] }] });
    expect(longer.out.images).toHaveLength(1); expect(longer.v.media).not.toEqual(one.media);
    expect(longer.v).toMatchObject({ startMs: 100, inMs: 20.926, outMs: 920.926, provenance: { endMs: 1600 } });
    expect(existsSync(fileOf(stored(p.id, 1)))).toBe(true);
  });
  it("stays empty with the reason when there is no footage there, and stops at the end of the video", async () => {
    const p = project(undefined, film()), r = informed(p.id); let base = 0;
    for (const [from, more, why, filled] of [
      [{ frameMs: 5000 }, {}, /after the end of the video/, false], [{ region: { x: 0, y: 0, width: 0.02, height: 0.5 } }, {}, /only 4x45 pixels/, false], [{}, { startMs: 1000 }, /no time to show its footage in/, false],
      [{ cutout: true }, {}, /cutout is for pictures only/, true], [{ frameMs: 1800 }, {}, /footage from 1767 to 2040 ms/, true],
    ] as const) {
      const out = await send(r, "motion_submit_spec", { baseRevision: base++, spec: filmed(from, more) });
      expect(out.text).toMatch(why); expect(!!footage(stored(p.id)).media).toBe(filled);
    }
    expect(frames(fileOf(stored(p.id)), 82, 72)).toHaveLength(6);
  });
  it("waits its turn no longer than the call has, and the rest of the work is stored", async () => {
    const p = project(undefined, film()), hold = new AbortController();
    const other = Promise.all([0, 1].map(() => withMotionJob(hold.signal, () => {}, () => {}, () => new Promise((_, no) => { hold.signal.addEventListener("abort", () => no(new Error("over"))); }), "interactive").catch(() => null)));
    const time = AbortSignal.timeout.bind(AbortSignal), spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => time(ms === 45_000 ? 500 : ms));
    try {
      const out = await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: filmed() });
      expect([out.status, out.text]).toEqual([200, expect.stringMatching(/left empty, because another video is being worked on; send this slot again/)]);
      expect(footage(stored(p.id)).media).toBeNull();
    } finally { spy.mockRestore(); hold.abort(); await other; }
    expect([jobFolders(), motionGlobals().jobs.busy]).toEqual([[], false]);
  });
  it("leaves no file, folder or process behind when the run is stopped in the middle of a cut", async () => {
    const p = project(undefined, film("1920x1080", 20, "30")), r = informed(p.id), before = uploadCount(), quit = new AbortController();
    const spec = { ...filmed({ frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } }, { outMs: 19_000 }) };
    const sending = motionCall(scope(), r.run.id, r.token, "motion_submit_spec", { baseRevision: 0, spec }, quit.signal).then(() => "stored", () => "stopped");
    const writing = () => jobFolders().some((d) => readdirSync(join(motionWorkRoot(JOBS_FOLDER), d)).some((f) => f.endsWith(".part")));
    for (let i = 0; i < 400 && !writing(); i++) await new Promise((ok) => setTimeout(ok, 25));
    expect(writing()).toBe(true);
    const folder = jobFolders()[0]!, alive = () => execFileSync("ps", ["-axo", "command="]).toString().includes(folder);
    expect(alive()).toBe(true);
    quit.abort();
    expect(await sending).toBe("stopped");
    expect([jobFolders(), uploadCount(), alive(), motionGlobals().jobs.busy, motion().project(p.id)!.revision]).toEqual([[], before, false, false, 0]);
  }, 60_000);
  it("never takes the place of a person's own video, and stops the export of a rebranded piece", async () => {
    const p = project(undefined, film()), own = { root: "store" as const, path: film("64x36", 1, "10").file };
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: filmed() });
    editProject(scope(), p.id, 1, { op: "rebrand", text: { words: "Other name" } });
    expect(() => exportProject(scope(), p.id, 2, "html")).toThrow(/still the original's.*Waves/);
    editProject(scope(), p.id, 2, { op: "media", slot: "photo", swap: { media: own, inMs: 100, outMs: 600 } });
    expect(exportProject(scope(), p.id, 3, "html").name).toMatch(/\.html$/);
    await send(informed(p.id, { baseRevision: 3 }), "motion_submit_spec", { baseRevision: 3, spec: filmed() });
    expect(footage(stored(p.id))).toMatchObject({ media: own, inMs: 100, outMs: 600, provenance: { from: "user" } });
  });
});

describe("a person's own picture", () => {
  it("is never replaced by a run, whether that sends the whole spec or a patch", async () => {
    const p = project(undefined, resolveFfmpeg() ? moving() : undefined), mine = { root: "store" as const, path: await own("#aa0000") };
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: wants({ from: "user" }) });
    editProject(scope(), p.id, 1, { op: "media", slot: "photo", swap: { media: mine, alt: "My mug" } });
    const r = informed(p.id, { baseRevision: 2 }), out = await send(r, "motion_submit_spec", { baseRevision: 2, spec: wants(cut(), { alt: "Theirs" }) });
    expect(out.text).toContain("the person's own picture, which stays");
    expect(slot(stored(p.id))).toMatchObject({ media: mine, alt: "My mug", provenance: { from: "user" } });
    await send(r, "motion_patch_spec", { baseRevision: 3, parts: ["photo"], patch: { slots: [slot(wants())] } });
    expect(slot(stored(p.id))).toMatchObject({ media: mine, provenance: { from: "user" } }); expect(stored(p.id).report.reused).toEqual([]);
  });
  it("cannot be taken out by a run, neither its slot nor the place in the markup that shows it", async () => {
    const p = project(undefined, resolveFfmpeg() ? moving() : undefined), mine = { root: "store" as const, path: await own("#aa0000") }, all = wants({ from: "user" });
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: all });
    editProject(scope(), p.id, 1, { op: "media", slot: "photo", swap: { media: mine, alt: "My mug" } });
    const had = stored(p.id), r = informed(p.id, { baseRevision: 2 }), renamed = JSON.parse(JSON.stringify(all).replaceAll("photo", "shot")), unshown = { ...had, html: had.html.replace(/<img[^>]*>/, ""), styles: { card: had.styles.card, title: had.styles.title, other: had.styles.other } };
    for (const [tool, input] of [["motion_submit_spec", { spec: renamed }], ["motion_submit_spec", { spec: unshown }], ["motion_patch_spec", { parts: ["photo"], patch: { html: { photo: '<div data-part="photo"></div>' } } }]] as const) {
      const out = await send(r, tool, { baseRevision: 2, ...input });
      expect([out.status, out.error]).toEqual([422, expect.stringMatching(/slot "photo" holds the person's own picture.*(put the slot back|data-slot="photo")/)]);
    }
    expect([motion().project(p.id)!.revision, slot(stored(p.id))]).toEqual([2, expect.objectContaining({ media: mine })]);
    // The person can take it out, and then a run may leave the slot out too.
    editProject(scope(), p.id, 2, { op: "media", slot: "photo", swap: { media: null } });
    expect((await send(informed(p.id, { baseRevision: 3 }), "motion_submit_spec", { baseRevision: 3, spec: renamed })).status).toBe(200);
  });
  it.skipIf(!resolveFfmpeg()).each(["photo", "holder"])("cannot be hidden by a run whose cut is said to show %s already, and no cut stays behind", async (covers) => {
    const p = project(undefined, moving()), mine = { root: "store" as const, path: await own("#aa0000") };
    const all = (over: Partial<MotionStudioSlot> = {}): MotionStudioSpec => { const s = wants({ from: "user" }); return { ...s, html: `${s.html.replace(/<img[^>]*>/, (img) => `<div data-part="holder">${img}</div>`)}<img data-part="back" data-slot="back">`, styles: { ...s.styles, back: { position: "absolute", left: 0, top: 0, width: 40, height: 30 } }, slots: [...s.slots, { id: "back", kind: "image", media: null, alt: "Backdrop", provenance: cut(), ...over } as MotionStudioSlot] }; };
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: all() });
    editProject(scope(), p.id, 1, { op: "media", slot: "photo", swap: { media: mine, alt: "My mug" } });
    const r = informed(p.id, { baseRevision: 2 }), files = () => readdirSync(dirname(workspaceMediaPath(scope(), mine.path))).length, before = files();
    for (const provenance of [cut(), cut({ frameMs: 900 })]) {
      const out = await send(r, "motion_submit_spec", { baseRevision: 2, spec: all({ provenance, alreadyShows: [covers] } as never) });
      expect([out.status, out.error, files()]).toEqual([422, expect.stringMatching(/slot "photo" holds the person's own picture.*"back".*alreadyShows/), before]);
    }
    expect((await send(r, "motion_submit_spec", { baseRevision: 2, spec: all() })).status).toBe(200);
  });
  it("counts as hidden with its part or the part it is inside, once the cut that covers it is there", () => {
    const base = { ...picture({ root: "store", path: "uploads/mine.png" }) }, html = `${base.html.replace(/<img[^>]*>/, (img) => `<div data-part="holder">${img}</div>`)}<img data-part="back" data-slot="back">`;
    const made = (covers: string[], media: unknown) => ({ ...base, html, slots: [...base.slots, { id: "back", kind: "image", media, alt: "Backdrop", provenance: cut(), alreadyShows: covers }] }) as unknown as MotionStudioSpec, there = { root: "store", path: "uploads/cut.png" };
    for (const part of ["photo", "holder"]) {
      expect(hiddenOwn(made([part], there), made([], there))).toEqual([expect.stringContaining('slot "photo" holds the person\'s own picture')]);
      expect(hiddenOwn(made([part], null), made([], there))).toEqual([]);
      // It was hidden before this run, so the run is not to blame.
      expect(hiddenOwn(made([part], there), made([part], there))).toEqual([]);
    }
    expect(hiddenOwn(made(["card"], there), made([], there))).toEqual([]);
  });
  it("comes back when a version without its slot gets the slot again", async () => {
    const mine = { root: "store" as const, path: await own("#aa0000") }, all = wants({ from: "user" }), had = wants({ from: "user" }, { media: mine, alt: "My mug" } as never), without = { ...had, slots: had.slots.filter((s) => s.id !== "photo") };
    expect(slot(keepMedia(all, without, had).spec)).toMatchObject({ media: mine, alt: "My mug", provenance: { from: "user" } });
    // Left out for good, it stays out; and without the person's version there is nothing to give back.
    expect(keepMedia(without, without, had)).toMatchObject({ problems: [], spec: { slots: [{ id: "words" }] } });
    expect(slot(keepMedia(all, without).spec).media ?? null).toBeNull();
  });
  it("cannot be claimed by a run for a picture that was cut from the video", () => {
    const cutOne = { root: "store" as const, path: `uploads/u_${"a".repeat(32)}.png` }, base = wants(cut(), { media: cutOne } as never);
    expect(slot(keepMedia(wants({ from: "user" }, { media: cutOne } as never), base).spec)).toMatchObject({ media: cutOne, provenance: { from: "reference" } });
    // Nor can it call any other stored file the person's: on the first version, or on a later one. It hears of it, and no slot is emptied behind its back.
    for (const from of [null, base]) expect(keepMedia(wants({ from: "user" }, { media: { root: "store", path: `uploads/u_${"b".repeat(32)}.png` } } as never), from).problems).toEqual([expect.stringMatching(/slot "photo".*not a file the person put in.*media null/)]);
    expect(keepMedia(wants({ from: "user" }), null).problems).toEqual([]);
    // Nor can a run name a file as cut from the video that no version had there.
    expect(slot(keepMedia(wants(cut({ frameMs: 100 }), { media: cutOne } as never), base).spec).media).toBeNull();
  });
});

describe.skipIf(!resolveFfmpeg())("after a rebrand", () => {
  it("pictures cut from the video stop every export until they are replaced", async () => {
    const p = project(undefined, moving()), s = scope();
    await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: wants(cut(), { label: "Photo of the test card" }) });
    expect(exportProject(s, p.id, 1, "html").name).toMatch(/\.html$/);
    editProject(s, p.id, 1, { op: "rebrand", text: { words: "Other name" } });
    const why = /one picture is still the original's.*Photo of the test card/;
    for (const kind of ["html", "react"] as const) expect(() => exportProject(s, p.id, 2, kind)).toThrow(why);
    await expect(mp4Stream(s, p.id, 2, new AbortController().signal)).rejects.toThrow(why);
    // A later run cannot take the mark off by leaving it out.
    await send(informed(p.id, { baseRevision: 2 }), "motion_submit_spec", { baseRevision: 2, spec: wants(cut(), { label: "Photo of the test card" }) });
    expect(() => exportProject(s, p.id, 3, "html")).toThrow(why);
    editProject(s, p.id, 3, { op: "media", slot: "photo", swap: { media: { root: "store", path: await own("#00aa00") } } });
    expect(exportProject(s, p.id, 4, "html").name).toMatch(/\.html$/);
    // Undoing the rebrand gives the original piece back, which may be exported as it is.
    for (let n = 4; n < 7; n++) undoProject(s, p.id, n);
    expect(readVersion(s, p.id, 7).spec.rebranded).toBeUndefined(); expect(exportProject(s, p.id, 7, "html").name).toMatch(/\.html$/);
  });
});
