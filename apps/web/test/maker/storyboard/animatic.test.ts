// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, makeFrames, setShot, setStyle } from "@stash/doc";
import { clipLayout, EXPORT_LIMITS, isSheetOutput, type Make } from "@stash/schema";
import { afterAll, describe, expect, it } from "vitest";
import { heldSnapshot } from "@/maker/motion/server/snapshots";
import type { SheetDeps } from "@/maker/storyboard/server/sheet-export";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { FFMPEG, hasFfmpeg, probe } from "../clip/helpers";
import { makeBoard } from "./helpers";

const dir = tempStore("sb-animatic");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { getIdentityStore, getStore, latestRenderJob, MakeStore, makePath, makesHome } = await import("@stash/data");
const { ClipUnavailableError, durationTolerance, renderClip, ToolRunError } = await import("@stash/maker/clip");
const { clipGlobals } = await import("@/maker/clip/server/jobs");
const { animaticSize, animaticTimeline } = await import("@/maker/storyboard/animatic");
const { exportAnimatic } = await import("@/maker/storyboard/server/animatic-export");
const { exportSheet, sheetSpec } = await import("@/maker/storyboard/server/sheet-export");
const { SHEET, sheetGeometry, sheetHtml } = await import("@/maker/storyboard/sheet");

const PNG = new Uint8Array(Buffer.from("89504e470d0a1a0a", "hex")), still = { bytes: PNG, contentType: "image/png", blocked: [] } as never;
const fakeClip = async ({ finalPath }: Parameters<typeof renderClip>[0]) => { writeFileSync(finalPath, "fake movie"); return { path: finalPath, width: 640, height: 360, bytes: 10, durationS: 2, expectedS: 2 }; };
const encodeNever = async () => { throw new Error("the encode must not start"); };

function board(makeId: string, shots: { s: number; t?: "cut" | "fade" }[], size = { w: 640, h: 360 }, background = "#000000") {
  const { doc, ids } = makeBoard(shots.length, makeId, { step: 800, durations: shots.map((x) => x.s) });
  shots.forEach((x, i) => x.t && setShot(doc, ids[i]!, { shotTransition: x.t }, LOCAL));
  return makeFrames(doc, makeId).map((f) => ({ frame: { ...f, width: size.w, height: size.h, background }, children: frameChildren(doc, f.id) }));
}

describe("contact sheet geometry, HTML, spec, and delete-during-render", () => {
  it("computes grid geometry under export caps, renders escaped HTML, and guards deleted makes", async () => {
    const g = sheetGeometry({ n: 6, columns: 3, aspect: 1080 / 1920, showCaptions: true });
    expect([g.columns, g.rows, g.cellW, g.cellH, g.cells[0]]).toEqual([3, 2, 640, 360, { x: SHEET.pad, y: SHEET.pad + SHEET.headerH, w: 640, h: 360 }]);
    expect(sheetGeometry({ n: 2, columns: 3, aspect: 1, showCaptions: false }).columns).toBe(2);
    for (const scale of [1, 2]) {
      const cap = sheetGeometry({ n: 24, columns: 6, aspect: 1920 / 1080, showCaptions: true, scale });
      expect(Math.max(cap.width, cap.height) * scale).toBeLessThanOrEqual(EXPORT_LIMITS.maxEdgePx);
    }

    const doc = createCanvasDoc();
    const frames = Array.from({ length: 3 }, (_, i) => {
      const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2000, y: 0 }, LOCAL);
      setShot(doc, id, { shotCaption: `Shot <${i + 1}>`, shotDurationS: i + 1, shotType: "close" }, LOCAL);
      setStyle(doc, [id], { background: `#00000${i}` }, LOCAL);
      return { frame: getFrame(doc, id)!, children: [] };
    });
    const html = sheetHtml({ title: "Night <run>", frames, spec: { columns: 3, showCaptions: true }, fonts: new Map() });
    expect(html).not.toMatch(/<script/i);
    for (const s of ["Night &lt;run&gt;", "Shot &lt;2&gt;", "Close-up · Static", "3 shots · 6 s"]) expect(html).toContain(s);
    expect([sheetSpec({ spec: null } as unknown as Make), sheetSpec({ spec: { columns: 9 } } as unknown as Make), isSheetOutput({ media: { root: "store", path: "makes/m/sheet-2026-1x.png" } } as never)]).toEqual([{ columns: 3, showCaptions: true }, { columns: 3, showCaptions: true }, true]);

    const scope = fixtureScope("c_sheet_w3"), makes = new MakeStore(getStore(scope));
    const make = makes.ensure({ canvasId: "c_sheet_w3", frameId: frames[0]!.frame.id, makeType: "storyboard", title: "Board" }), makeDir = makePath(make.id, "", scope).abs;
    const err = await exportSheet(scope, make, { format: "png" }, "http://127.0.0.1:1", {
      makes, read: async () => [frames[0]!],
      render: (async () => { makes.delete(make.id); rmSync(makeDir, { recursive: true, force: true }); return { bytes: Buffer.from("png") }; }) as unknown as NonNullable<SheetDeps["render"]>,
    }).then(() => null, (e: unknown) => e);
    expect([existsSync(makeDir), err]).toEqual([false, expect.objectContaining({ status: 404 })]);
  });
});

describe("animaticTimeline, held snapshots, rollback, and deadline/abort", () => {
  it("builds timeline with even sizes, cover/contain fit, and cut/fade timing", () => {
    const snaps = board("m_" + "a".repeat(32), [{ s: 2, t: "fade" }, { s: 3, t: "fade" }, { s: 1 }]), t = animaticTimeline(snaps.map((s) => s.frame));
    expect(t.segments.map((s) => [s.itemId, s.durationS, s.transition])).toEqual([[snaps[0]!.frame.id, 2, "cut"], [snaps[1]!.frame.id, 3, "fade"], [snaps[2]!.frame.id, 1, "cut"]]);
    expect(clipLayout(t).totalS).toBeCloseTo(5.5, 6);
    const odd = board("m_" + "b".repeat(32), [{ s: 1 }, { s: 1 }], { w: 641, h: 361 }).map((s) => s.frame);
    expect(animaticTimeline([odd[0]!, odd[1]!, { ...odd[1]!, width: 1080, height: 1920 }]).segments.map((s) => s.fit)).toEqual(["cover", "cover", "contain"]);
    expect([animaticSize(1920, 1080), animaticSize(1081, 1921), animaticSize(7680, 4320)]).toEqual([{ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, { width: 3840, height: 2160 }]);
  });

  it("uses held snapshots, rolls back failed job finish, and enforces abort/deadline/tool checks", async () => {
    const scope = fixtureScope("c_sb"), store = getStore(scope), makes = new MakeStore(store);
    const mk = (id: string) => makes.ensure({ canvasId: "c_sb", frameId: `f_${id}`, makeType: "storyboard", title: id });

    const mHeld = mk("held"), snaps = board(mHeld.id, [{ s: 2 }, { s: 3 }]), live = new Map(snaps.map((s) => [s.frame.id, s])), names: (string | undefined)[] = [];
    await exportAnimatic(scope, mHeld, "http://127.0.0.1:5840", {
      makes, read: async () => snaps, clip: fakeClip,
      render: async ({ url }) => { const u = new URL(url), id = u.pathname.split("/").at(-1)!, tok = u.searchParams.get("snap"); names.push((tok ? heldSnapshot(tok, mHeld.canvasId, id) : live.get(id))?.frame.name); live.delete(snaps[1]!.frame.id); return still; },
    });
    expect(names).toEqual(["Shot 1", "Shot 2"]);

    const mAtom = mk("atomic"), db = getIdentityStore().db;
    db.exec(`CREATE TEMP TRIGGER fail_animatic_finish BEFORE UPDATE OF status ON render_jobs WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'test: cannot finish job'); END`);
    try {
      await expect(exportAnimatic(scope, mAtom, "http://127.0.0.1:5840", { makes, read: async () => board(mAtom.id, [{ s: 2 }]), render: async () => still, clip: fakeClip })).rejects.toThrow("test: cannot finish job");
      expect([makes.get(mAtom.id), latestRenderJob(store, mAtom.id)?.status]).toEqual([mAtom, "failed"]);
    } finally { db.exec("DROP TRIGGER fail_animatic_finish"); }

    const mCancel = mk("cancel"), cSnaps = board(mCancel.id, Array(5).fill({ s: 1 }), { w: 64, h: 36 }), ac = new AbortController();
    let count = 0;
    await expect(exportAnimatic(scope, mCancel, "http://127.0.0.1:5510", { makes, read: async () => cSnaps, signal: ac.signal, clip: encodeNever, render: async () => { if (++count === 2) ac.abort(); return still; } })).rejects.toMatchObject({ reason: "aborted" });
    const scratchDir = join(makesHome(), mCancel.id, "animatic");
    expect([count, clipGlobals().running.size, existsSync(scratchDir) ? readdirSync(scratchDir).filter((n) => n.startsWith(".")) : []]).toEqual([2, 0, []]);

    const err = await exportAnimatic(scope, mk("dead"), "http://127.0.0.1:5510", { makes, read: async () => cSnaps, deadlineMs: 120, clip: encodeNever, render: async () => { await new Promise((r) => setTimeout(r, 55)); return still; } }).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(ToolRunError);
    expect(err).toMatchObject({ reason: "timeout" });

    let gotClip: { signal?: AbortSignal; timeoutMs?: number } = {};
    await exportAnimatic(scope, mk("enc"), "http://127.0.0.1:5510", {
      makes, read: async () => cSnaps.slice(0, 2), deadlineMs: 10_000, render: async () => still,
      clip: async (input, d) => { gotClip = { signal: input.signal, timeoutMs: d?.timeoutMs }; return { path: input.finalPath, bytes: 1, durationS: 2, expectedS: 2, width: 64, height: 36 } as never; },
    });
    expect(gotClip.signal).toBeInstanceOf(AbortSignal);
    expect(gotClip.timeoutMs).toBeLessThanOrEqual(10_000);

    const mNoCr = mk("nocr");
    await expect(exportAnimatic(scope, mNoCr, "http://127.0.0.1:5510", { makes, read: async () => cSnaps, executablePath: null, clip: encodeNever })).rejects.toBeInstanceOf(ClipUnavailableError);
    expect(latestRenderJob(store, mNoCr.id)).toBeNull();
  });
});

describe.skipIf(!hasFfmpeg)("exportAnimatic real ffmpeg", () => {
  const pixels = (file: string, t: number, crop: string) => {
    const b = execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", `format=rgb24,crop=${crop}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { timeout: 30_000, killSignal: "SIGKILL" });
    return Array.from({ length: b.length / 3 }, (_, i) => [b[3 * i]!, b[3 * i + 1]!, b[3 * i + 2]!]);
  };
  const near = (p: number[], c: number[], tol = 24) => p.every((v, i) => Math.abs(v - c[i]!) <= tol);
  const solid = (hex: string, w: number, h: number) => execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=0x${hex}:s=${w}x${h}`, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"], { timeout: 30_000, killSignal: "SIGKILL" });
  const rgbOf = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));

  async function run(name: string, shots: { s: number; t?: "cut" | "fade" }[], size: { w: number; h: number }, colors: string[], fit?: "contain") {
    const makes = new MakeStore(getStore(fixtureScope("c_sb"))), make = makes.ensure({ canvasId: "c_sb", frameId: `f_${name}`, makeType: "storyboard", title: name }), snaps = board(make.id, shots, size);
    let n = 0;
    const done = await exportAnimatic(fixtureScope(), make, "http://127.0.0.1:5510", {
      makes, read: async () => snaps,
      render: async (req) => ({ bytes: new Uint8Array(solid(colors[n++]!, req.width, req.height)), contentType: "image/png" }) as never,
      clip: fit ? (input) => renderClip({ ...input, timeline: { ...input.timeline, segments: input.timeline.segments.map((s) => ({ ...s, fit })) } }) : undefined,
    });
    if (done.output.media.root !== "store") throw new Error("store file expected");
    return { file: join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", done.output.media.path), done, make };
  }

  it("encodes cuts, odd-sized cover without bars, and fades to accurate MP4 durations", async () => {
    const cuts = await run("cuts", [{ s: 2 }, { s: 3 }, { s: 1 }], { w: 640, h: 360 }, ["e53935", "43a047", "1e88e5"]), p = probe(cuts.file);
    expect(Math.abs(p.durationS - 6)).toBeLessThanOrEqual(durationTolerance(30));
    expect([p.width, p.height, execFileSync("ls", [join(cuts.file, "..")], { timeout: 30_000, killSignal: "SIGKILL" }).toString().trim().split("\n").length]).toEqual([640, 360, 1]);
    expect(p.codecs).toEqual(expect.arrayContaining(["h264", "aac"]));

    const oddColors = ["e00000", "00c000", "0000e0"];
    const odd = await run("odd", [{ s: 1 }, { s: 1 }, { s: 1 }], { w: 641, h: 361 }, oddColors);
    expect(probe(odd.file)).toMatchObject({ width: 640, height: 360 });
    expect(pixels(odd.file, 1.5, "w=640:h=1:x=0:y=359").every((px) => near(px, rgbOf(oddColors[1]!)))).toBe(true);
    const oddBar = await run("odd-contain", [{ s: 1 }, { s: 1 }, { s: 1 }], { w: 641, h: 361 }, oddColors, "contain");
    expect(pixels(oddBar.file, 1.5, "w=640:h=1:x=0:y=359").some((px) => near(px, [0, 0, 0], 40))).toBe(true);

    const fade = await run("fade", [{ s: 2 }, { s: 3, t: "fade" }, { s: 1 }], { w: 640, h: 360 }, ["e00000", "0000e0", "00c000"]);
    expect(Math.abs(probe(fade.file).durationS - 5.5)).toBeLessThanOrEqual(durationTolerance(30));
    const [mid] = pixels(fade.file, 1.75, "w=1:h=1:x=320:y=180");
    expect([mid![0]! > 40, mid![2]! > 40]).toEqual([true, true]);
  }, 120_000);
});
