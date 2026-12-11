// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/** S2 animatic: the timeline from shot keys, and a real ffmpeg render of a 2 s / 3 s / 1 s board (shot PNGs faked). */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCanvasDoc, createFrame, frameChildren, joinMake, LOCAL, makeFrames, setFrameMake, setShot } from "@stash/doc";
import { clipLayout } from "@stash/schema";
import { afterAll, describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { FFMPEG, hasFfmpeg, probe } from "../clip/helpers";
import { heldSnapshot } from "@/maker/motion/server/snapshots";

const dir = tempStore("sb-animatic");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { getIdentityStore, getStore, latestRenderJob, MakeStore } = await import("@stash/data");
const { durationTolerance, renderClip } = await import("@stash/maker/clip");
const { animaticSize, animaticTimeline } = await import("@/maker/storyboard/animatic");
const { exportAnimatic } = await import("@/maker/storyboard/server/animatic-export");

const clip = async ({ finalPath }: Parameters<typeof renderClip>[0]) => {
  writeFileSync(finalPath, "fake movie");
  return { path: finalPath, width: 640, height: 360, bytes: 10, durationS: 2, expectedS: 2 };
};
const still = { bytes: Buffer.from("fake still"), contentType: "image/png", blocked: [] };

/** A board of shots in a row with the given lengths and transitions into each shot. */
function board(makeId: string, shots: { s: number; t?: "cut" | "fade" }[], size = { w: 640, h: 360 }, background = "#000000") {
  const doc = createCanvasDoc();
  shots.forEach((x, i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 800, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, makeId, LOCAL);
    else joinMake(doc, id, makeId, i, LOCAL);
    setShot(doc, id, { shotDurationS: x.s, ...(x.t ? { shotTransition: x.t } : {}) }, LOCAL);
  });
  const frames = makeFrames(doc, makeId).map((f) => ({ ...f, width: size.w, height: size.h, background }));
  return frames.map((frame) => ({ frame, children: frameChildren(doc, frame.id) }));
}

describe("animaticTimeline", () => {
  it("one segment per shot: the frame id as itemId, its length, its transition (the first always cuts)", () => {
    const snaps = board("m_" + "a".repeat(32), [{ s: 2, t: "fade" }, { s: 3, t: "fade" }, { s: 1 }]);
    const t = animaticTimeline(snaps.map((s) => s.frame));
    expect(t.segments.map((s) => [s.itemId, s.durationS, s.transition])).toEqual([
      [snaps[0]!.frame.id, 2, "cut"],
      [snaps[1]!.frame.id, 3, "fade"],
      [snaps[2]!.frame.id, 1, "cut"],
    ]);
    expect({ w: t.width, h: t.height, fps: t.fps }).toEqual({ w: 640, h: 360, fps: 30 });
    expect(clipLayout(t).totalS).toBeCloseTo(5.5, 6);
  });

  it("a shot of the board's shape covers (no 1 px bar on odd sides); another shape is letterboxed", () => {
    const odd = board("m_" + "b".repeat(32), [{ s: 1 }, { s: 1 }], { w: 641, h: 361 }).map((s) => s.frame);
    const t = animaticTimeline([odd[0]!, odd[1]!, { ...odd[1]!, width: 1080, height: 1920 }]);
    expect({ w: t.width, h: t.height }).toEqual({ w: 640, h: 360 });
    expect(t.segments.map((s) => s.fit)).toEqual(["cover", "cover", "contain"]);
  });

  it("sizes are even and fit 3840", () => {
    expect(animaticSize(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(animaticSize(1081, 1921)).toEqual({ width: 1080, height: 1920 });
    expect(animaticSize(7680, 4320)).toEqual({ width: 3840, height: 2160 });
  });
});

it("renders every shot from the held board even if a later shot disappears", async () => {
  const makes = new MakeStore(getStore(fixtureScope("c_sb")));
  const make = makes.ensure({ canvasId: "c_sb", frameId: "f_held", makeType: "storyboard", title: "Held shots" });
  const snaps = board(make.id, [{ s: 2 }, { s: 3 }]);
  const live = new Map(snaps.map((s) => [s.frame.id, s]));
  const frames: (string | undefined)[] = [];
  await exportAnimatic(fixtureScope(), make, "http://127.0.0.1:5840", {
    makes, read: async () => snaps, clip,
    render: async ({ url }) => {
      const page = new URL(url);
      const id = page.pathname.split("/").at(-1)!;
      const token = page.searchParams.get("snap");
      const shot = token ? heldSnapshot(token, make.canvasId, id) : live.get(id);
      frames.push(shot?.frame.name);
      live.delete(snaps[1]!.frame.id);
      return still;
    },
  });
  expect(frames).toEqual(["Shot 1", "Shot 2"]);
});

it("rolls back the animatic output if marking the job done fails", async () => {
  const store = getStore(fixtureScope("c_sb"));
  const makes = new MakeStore(store);
  const make = makes.ensure({ canvasId: "c_sb", frameId: "f_atomic", makeType: "storyboard", title: "Atomic export" });
  const db = getIdentityStore().db;
  db.exec(`CREATE TEMP TRIGGER fail_animatic_finish BEFORE UPDATE OF status ON render_jobs
    WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'test: cannot finish job'); END`);
  try {
    await expect(exportAnimatic(fixtureScope(), make, "http://127.0.0.1:5840", {
      makes, read: async () => board(make.id, [{ s: 2 }]), render: async () => still, clip,
    })).rejects.toThrow("test: cannot finish job");
    expect(makes.get(make.id)).toEqual(make);
    expect(latestRenderJob(store, make.id)?.status).toBe("failed");
  } finally {
    db.exec("DROP TRIGGER fail_animatic_finish");
  }
});

describe.skipIf(!hasFfmpeg)("exportAnimatic", () => {
  it("2 s, 3 s, 1 s, all cuts → an MP4 of 6.0 s within durationTolerance(fps), recorded as an output", async () => {
    const makes = new MakeStore(getStore(fixtureScope("c_sb")));
    const make = makes.ensure({ canvasId: "c_sb", frameId: "f_sb", makeType: "storyboard", title: "Three shots" });
    const snaps = board(make.id, [{ s: 2 }, { s: 3 }, { s: 1 }]);
    const colors = ["0xe53935", "0x43a047", "0x1e88e5"];
    const png = (i: number) => execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${colors[i]}:s=640x360`, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"]);
    let n = 0;
    const done = await exportAnimatic(fixtureScope(), make, "http://127.0.0.1:5510", {
      makes,
      read: async () => snaps,
      render: async (req) => {
        expect(req).toMatchObject({ width: 640, height: 360, format: "png", javaScript: false });
        expect(req.url).toContain(`/export/frame/c_sb/${snaps[n]!.frame.id}`);
        return { bytes: new Uint8Array(png(n++)), contentType: "image/png" } as never;
      },
    });
    const media = done.output.media;
    if (media.root !== "store") throw new Error("the animatic must be a store file");
    const file = join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", media.path);
    const p = probe(file);
    expect(Math.abs(p.durationS - 6)).toBeLessThanOrEqual(durationTolerance(30));
    expect(p).toMatchObject({ width: 640, height: 360 });
    expect(p.codecs).toEqual(expect.arrayContaining(["h264", "aac"]));
    expect(done.output).toMatchObject({ kind: "mp4", width: 640, height: 360 });
    expect(media.path).toMatch(/animatic\/animatic-.*\.mp4$/);
    expect(latestRenderJob(getStore(fixtureScope()), make.id)?.status).toBe("done");
    // The shot stills are temp files: only the MP4 stays.
    expect(existsSync(file) && readFileSync(file).byteLength > 0).toBe(true);
    expect(execFileSync("ls", [join(file, "..")]).toString().trim().split("\n")).toEqual([media.path.split("/").pop()]);
  }, 60_000);
  /** One pixel row or column of the MP4 at time t, as [r, g, b] triples. */
  const pixels = (file: string, t: number, crop: string) => {
    const b = execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", `format=rgb24,crop=${crop}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    return Array.from({ length: b.length / 3 }, (_, i) => [b[3 * i]!, b[3 * i + 1]!, b[3 * i + 2]!]);
  };
  const near = (p: number[], c: number[], tol = 24) => p.every((v, i) => Math.abs(v - c[i]!) <= tol);
  const solid = (hex: string, w: number, h: number) => execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=0x${hex}:s=${w}x${h}`, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"]);
  const rgbOf = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));

  async function run(name: string, shots: { s: number; t?: "cut" | "fade" }[], size: { w: number; h: number }, colors: string[], fit?: "contain") {
    const makes = new MakeStore(getStore(fixtureScope("c_sb")));
    const make = makes.ensure({ canvasId: "c_sb", frameId: `f_${name}`, makeType: "storyboard", title: name });
    const snaps = board(make.id, shots, size);
    const sizes: { width: number; height: number }[] = [];
    let n = 0;
    const done = await exportAnimatic(fixtureScope(), make, "http://127.0.0.1:5510", {
      makes,
      read: async () => snaps,
      render: async (req) => {
        sizes.push({ width: req.width, height: req.height });
        return { bytes: new Uint8Array(solid(colors[n++]!, req.width, req.height)), contentType: "image/png" } as never;
      },
      // The control run swaps the fit back to contain, to show the probe sees a bar when there is one.
      clip: fit ? (input) => renderClip({ ...input, timeline: { ...input.timeline, segments: input.timeline.segments.map((s) => ({ ...s, fit })) } }) : undefined,
    });
    const media = done.output.media;
    if (media.root !== "store") throw new Error("the animatic must be a store file");
    return { file: join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", media.path), sizes, done };
  }

  it("odd-sized frames (641 × 361): the last row and column of a later shot are that shot, not a background bar", async () => {
    const colors = ["e00000", "00c000", "0000e0"];
    const { file, sizes } = await run("odd", [{ s: 1 }, { s: 1 }, { s: 1 }], { w: 641, h: 361 }, colors);
    expect(probe(file)).toMatchObject({ width: 640, height: 360 });
    expect(sizes).toEqual(Array(3).fill({ width: 641, height: 361 }));
    for (const [i, c] of colors.entries()) {
      const t = i + 0.5;
      const edges = [...pixels(file, t, "w=640:h=1:x=0:y=359"), ...pixels(file, t, "w=1:h=360:x=639:y=0"), ...pixels(file, t, "w=640:h=1:x=0:y=0"), ...pixels(file, t, "w=1:h=360:x=0:y=0")];
      expect(edges.filter((p) => !near(p, rgbOf(c))).length, `shot ${i + 1} edges`).toBe(0);
    }
    // Control: with contain, the same board leaves a black bar on the last row of shot 2.
    const control = await run("odd-contain", [{ s: 1 }, { s: 1 }, { s: 1 }], { w: 641, h: 361 }, colors, "contain");
    expect(pixels(control.file, 1.5, "w=640:h=1:x=0:y=359").some((p) => near(p, [0, 0, 0], 40))).toBe(true);
  }, 90_000);

  it("a fade: 2 s, 3 s (fade in), 1 s → 5.5 s, and mid-fade is a blend of both shots", async () => {
    const colors = ["e00000", "0000e0", "00c000"];
    const { file, done } = await run("fade", [{ s: 2 }, { s: 3, t: "fade" }, { s: 1 }], { w: 640, h: 360 }, colors);
    expect(done.expectedS).toBeCloseTo(5.5, 6);
    expect(Math.abs(probe(file).durationS - 5.5)).toBeLessThanOrEqual(durationTolerance(30));
    const seg = clipLayout(animaticTimeline(board("m_" + "c".repeat(32), [{ s: 2 }, { s: 3, t: "fade" }, { s: 1 }]).map((s) => s.frame))).segments[1]!;
    const [p] = pixels(file, seg.startS + seg.fadeS / 2, "w=1:h=1:x=320:y=180");
    const [a, b] = [rgbOf(colors[0]!), rgbOf(colors[1]!)];
    // Red falls and blue rises through the fade: both strictly between the two shots, well clear of either end.
    expect(p![0]).toBeGreaterThan(b[0]! + 40);
    expect(p![0]).toBeLessThan(a[0]! - 40);
    expect(p![2]).toBeGreaterThan(a[2]! + 40);
    expect(p![2]).toBeLessThan(b[2]! - 40);
  }, 90_000);
});
