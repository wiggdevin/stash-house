import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClipTimelineSchema, type ClipTimelineInput } from "@stash/schema";
import { buildClipArgs, checkOutput, ClipInputError, durationTolerance, ffColor, lastLines, num, overlayHtml, parseProbe, parseProgress, probeMedia, rasterOverlays, renderClip, resolveFfmpeg, ToolRunError, type OverlayLaunch } from "../src/clip";
import { testChromium, testFfmpeg } from "./render-tools";

const base: ClipTimelineInput = {
  width: 1280, height: 720, fps: 30, background: "#0a0a0a",
  segments: [
    { id: "a", itemId: "it_a", part: null, inS: 1.5, durationS: 2, fit: "cover" },
    { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 3, fit: "contain", transition: "fade" },
    { id: "c", itemId: "it_c", part: null, inS: 0, durationS: 1, fit: "cover", muted: false },
  ],
  overlays: [{ id: "o1", text: "Hi", startS: 0.5, endS: 2, fontItemId: null, fontSize: 64, color: "#ffffff", position: "bottom" }],
};
const tl = (patch: Partial<ClipTimelineInput> = {}) => ClipTimelineSchema.parse({ ...base, ...patch });
const inputs = [{ path: "/m/a.mp4", kind: "video" as const, hasAudio: true }, { path: "/m/b 100%.png", kind: "image" as const, hasAudio: false }, { path: "/m/c.mp4", kind: "video" as const, hasAudio: true }];

describe("clip graph & helpers", () => {
  it("builds fixed argv, joins cuts/fades, respects mute/audio and overlay timing, refuses bad paths", () => {
    const { args, totalS } = buildClipArgs(tl(), inputs, [{ path: "/w/ov0.png", startS: 0.5, endS: 2 }], "/out/x.mp4");
    expect(totalS).toBeCloseTo(5.5);
    expect(args.slice(0, 5)).toEqual(["-nostdin", "-nostats", "-loglevel", "error", "-y"]);
    expect(args.filter((a) => a.startsWith("file:"))).toEqual(["file:/m/a.mp4", "file:/m/b 100%.png", "file:/m/c.mp4", "file:/w/ov0.png", "file:/out/x.mp4"]);
    const ia = args.indexOf("file:/m/a.mp4"), ib = args.indexOf("file:/m/b 100%.png");
    expect(args.slice(ia - 7, ia)).toEqual(["-ss", "1.500", "-t", "2.000", "-protocol_whitelist", "file", "-i"]);
    expect(args.slice(ib - 13, ib)).toEqual(["-f", "image2", "-pattern_type", "none", "-loop", "1", "-framerate", "30", "-t", "3.000", "-protocol_whitelist", "file", "-i"]);
    expect(args.filter((a) => a === "-protocol_whitelist")).toHaveLength(4);
    for (const f of ["libx264", "aac", "+faststart", "pipe:1", "yuv420p"]) expect(args).toContain(f);
    expect([args[args.indexOf("-t", args.indexOf("-movflags")) + 1], args[args.indexOf("-fs") + 1]]).toEqual(["5.500", String(200 * 1024 * 1024)]);

    const g = buildClipArgs(tl(), inputs, [{ path: "/w/o.png", startS: 4, endS: 59 }], "/o.mp4").args;
    const graph = g[g.indexOf("-filter_complex") + 1]!;
    for (const s of ["[v0][v1]xfade=transition=fade:duration=0.500:offset=1.500[vj1]", "[a0][a1]acrossfade=d=0.500[aj1]", "[vj1][v2]concat=n=2:v=1:a=0,settb=", "crop=1280:720", "pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=0x0A0A0A", "[2:a]aresample=48000", "overlay=0:0:enable='gte(t,4.000)*lt(t,5.500)'"]) expect(graph).toContain(s);
    expect(graph).not.toContain("[0:a]");
    const silent = buildClipArgs(tl(), [inputs[0]!, inputs[1]!, { ...inputs[2]!, hasAudio: false }], [], "/o.mp4").args;
    expect(silent[silent.indexOf("-filter_complex") + 1]).not.toContain("[2:a]");

    expect(() => buildClipArgs(tl(), [{ ...inputs[0]!, path: "a.mp4" }, inputs[1]!, inputs[2]!], [], "/o.mp4")).toThrow(ClipInputError);
    expect(() => buildClipArgs(tl(), inputs.slice(0, 2), [], "/o.mp4")).toThrow(ClipInputError);
    expect(() => buildClipArgs(tl(), inputs, [], "-i.mp4")).toThrow(ClipInputError);
    expect([num(1 / 3), ffColor("#abcdef80")]).toEqual(["0.333", "0xABCDEF"]);
  });

  it("finds ffmpeg and ffprobe on PATH, last, and only as programs at an absolute path", () => {
    const both = (d: string) => ({ ffmpeg: `${d}/ffmpeg`, ffprobe: `${d}/ffprobe` }), BREW = "/opt/homebrew/bin";
    const at = (...dirs: string[]) => { const has = new Set(dirs.flatMap((d) => Object.values(both(d)))); return (p: string) => has.has(p); };
    const PATH = "/a:/usr/bin:/b", set = { STASH_FFMPEG_PATH: "/x/ffmpeg", STASH_FFPROBE_PATH: "/x/ffprobe", PATH };
    expect(resolveFfmpeg({ PATH }, at("/usr/bin", "/b"))).toEqual(both("/usr/bin"));
    expect(resolveFfmpeg({ PATH }, at("/usr/bin", BREW))).toEqual(both(BREW));
    expect(resolveFfmpeg(set, at("/usr/bin", BREW, "/x"))).toEqual(both("/x"));
    expect(resolveFfmpeg(set, at("/usr/bin"))).toEqual(both("/usr/bin"));
    // A folder on PATH that is not absolute is passed over. One program without the other is not enough.
    expect([resolveFfmpeg({ PATH: ":.:bin:~/bin" }, (p) => !p.startsWith(BREW)), resolveFfmpeg({}, at("/usr/bin")), resolveFfmpeg({ PATH }, (p) => p === "/b/ffmpeg")]).toEqual([null, null, null]);

    const root = mkdtempSync(join(tmpdir(), "clip-path-")), [folders, plain, good] = ["folders", "plain", "good"].map((d) => join(root, d)) as [string, string, string];
    try {
      for (const name of ["ffmpeg", "ffprobe"]) {
        mkdirSync(join(folders, name), { recursive: true });
        for (const [d, mode] of [[plain, 0o644], [good, 0o755]] as const) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, name), "#!/bin/sh\n"); chmodSync(join(d, name), mode); }
      }
      const real = resolveFfmpeg({ PATH: [folders, plain, good].join(delimiter) });
      expect(real).toEqual(existsSync(`${BREW}/ffmpeg`) && existsSync(`${BREW}/ffprobe`) ? both(BREW) : both(good));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("resolves ffmpeg, parses progress/probe/stderr, checks output and escapes overlay HTML", () => {
    const has = new Set(["/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe", "/x/ffmpeg"]), ex = (p: string) => has.has(p);
    expect(resolveFfmpeg({}, ex)).toEqual({ ffmpeg: "/opt/homebrew/bin/ffmpeg", ffprobe: "/opt/homebrew/bin/ffprobe" });
    expect([resolveFfmpeg({ STASH_FFMPEG_PATH: "/x/ffmpeg" }, ex)?.ffmpeg, resolveFfmpeg({ STASH_FFMPEG_PATH: "ffmpeg" }, () => true)?.ffmpeg, resolveFfmpeg({}, () => false)]).toEqual(["/x/ffmpeg", "/opt/homebrew/bin/ffmpeg", null]);

    let r = parseProgress("frame=10\nout_time_us=1000", 4);
    expect(r.progress).toBeNull();
    expect(parseProgress(r.rest + "000\nprogress=continue\n", 4).progress).toBeCloseTo(0.25);
    expect([parseProgress("out_time_ms=8000000\n", 4).progress, parseProgress("progress=end\n", 4).progress, parseProgress("out_time_us=N/A\n", 4).progress]).toEqual([1, 1, null]);

    const p = parseProbe({ streams: [{ codec_type: "video", codec_name: "h264", width: 2, height: 4 }, { codec_type: "audio", codec_name: "aac" }], format: { duration: "1.5" } });
    expect(p).toMatchObject({ durationS: 1.5, width: 2, height: 4, hasAudio: true, videoCodec: "h264" });
    expect(() => parseProbe({ streams: "x" })).toThrow();

    const ok = { durationS: 5.5, width: 1280, height: 720, hasVideo: true, hasAudio: true, videoCodec: "h264", audioCodec: "aac", pixelFormat: "yuv420p", formatName: "mp4" };
    expect(checkOutput(ok, 1000, tl(), 5.5, 2000)).toBeNull();
    expect(checkOutput({ ...ok, durationS: 5.5 + durationTolerance(30) + 0.01 }, 1000, tl(), 5.5, 2000)).toMatch(/long/);
    expect(checkOutput({ ...ok, width: 640 }, 1000, tl(), 5.5, 2000)).toMatch(/640x720/);
    expect(checkOutput(ok, 3000, tl(), 5.5, 2000)).toMatch(/limit/);
    expect(checkOutput({ ...ok, audioCodec: null, hasAudio: false }, 1000, tl(), 5.5, 2000)).toMatch(/audio/);
    expect(lastLines("a\n\nb\nc\nd\n")).toBe("b | c | d");

    const html = overlayHtml({ text: `<img src="http://x/y">&`, fontSize: 40, color: "#ffffff", position: "top" }, { width: 100, height: 50 });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=&quot;http://x/y&quot;&gt;&amp;");
    expect(html).not.toMatch(/url\(http/);
  });
});

const bins = testFfmpeg();
let dir = "";
const ff = (...a: string[]) => execFileSync(bins!.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", ...a], { timeout: 60_000, killSignal: "SIGKILL" });
const pngLaunch = (w: number, h: number): OverlayLaunch => async () => ({
  newPage: async () => ({ route: async () => {}, setContent: async () => {}, screenshot: async () => { const p = join(dir, `fake-${w}x${h}.png`); if (!existsSync(p)) ff("-f", "lavfi", "-i", `color=c=white@0.5:s=${w}x${h},format=rgba`, "-frames:v", "1", p); return execFileSync("/bin/cat", [p]); } }),
  close: async () => {},
});

describe.skipIf(!bins)("renderClip (real ffmpeg)", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "clip-render-"));
    ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "v1.mp4"));
    ff("-f", "lavfi", "-i", "testsrc=s=200x300:r=25:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "v2 silent.mp4"));
    ff("-f", "lavfi", "-i", "color=c=red:s=400x300", "-frames:v", "1", join(dir, "still 100%.png"));
  }, 30_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const timeline = (patch: Partial<ClipTimelineInput> = {}) => ClipTimelineSchema.parse({
    width: 640, height: 360, fps: 30, background: "#101010",
    segments: [{ id: "a", itemId: "it_a", part: null, inS: 0.5, durationS: 2, fit: "cover", muted: false }, { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 1.5, fit: "contain", transition: "fade" }, { id: "c", itemId: "it_c", part: null, inS: 0, durationS: 3, fit: "cover" }],
    overlays: [{ id: "o", text: "Stash clip", startS: 0.2, endS: 2.5, fontItemId: null, fontSize: 48, color: "#fdfdfd", position: "bottom" }], ...patch,
  });
  const sources = () => [{ path: join(dir, "v1.mp4"), kind: "video" as const }, { path: join(dir, "still 100%.png"), kind: "image" as const }, { path: join(dir, "v2 silent.mp4"), kind: "video" as const }];

  it("renders cut+fade, checked MP4 with progress/cleanup, and enforces trim/size/abort/missing-ffmpeg", async () => {
    const tCutFade = timeline({ overlays: [], segments: [{ id: "a", itemId: "it_a", part: null, inS: 0.5, durationS: 2, fit: "cover", muted: false }, { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 1.5, fit: "contain", transition: "cut" }, { id: "c", itemId: "it_c", part: null, inS: 0, durationS: 3, fit: "cover", transition: "fade" }] as never });
    const r0 = await renderClip({ timeline: tCutFade, sources: sources(), tmpPath: join(dir, ".r0.tmp.mp4"), finalPath: join(dir, "r0.mp4") }, { launch: pngLaunch(640, 360), chromiumPath: "/not/used" });
    expect(r0.expectedS).toBeCloseTo(6);
    expect(Math.abs((await probeMedia(bins!.ffprobe, join(dir, "r0.mp4"))).durationS! - 6)).toBeLessThanOrEqual(0.15);

    const progress: number[] = [];
    const r1 = await renderClip({ timeline: timeline(), sources: sources(), tmpPath: join(dir, ".r1.tmp.mp4"), finalPath: join(dir, "r1.mp4"), onProgress: (p) => progress.push(p) }, { launch: pngLaunch(640, 360), chromiumPath: "/not/used" });
    expect(r1.expectedS).toBeCloseTo(6);
    const p1 = await probeMedia(bins!.ffprobe, join(dir, "r1.mp4"));
    expect(p1).toMatchObject({ width: 640, height: 360, videoCodec: "h264", audioCodec: "aac" });
    expect(Math.abs(p1.durationS! - 6)).toBeLessThanOrEqual(0.1);
    expect([statSync(join(dir, "r1.mp4")).size, progress.at(-1), readdirSync(dir).filter((f) => f.startsWith(".r1"))]).toEqual([r1.bytes, 1, []]);

    await expect(renderClip({ timeline: timeline({ segments: [{ id: "a", itemId: "it_a", part: null, inS: 9, durationS: 1, fit: "cover", transition: "cut", muted: true }], overlays: [] }), sources: [sources()[0]!], tmpPath: join(dir, ".r3.tmp.mp4"), finalPath: join(dir, "r3.mp4") })).rejects.toThrow(ClipInputError);
    ff("-f", "lavfi", "-i", "color=c=blue:s=9000x8", "-frames:v", "1", join(dir, "wide.png"));
    const wide = sources(); wide[1] = { path: join(dir, "wide.png"), kind: "image" };
    await expect(renderClip({ timeline: timeline({ overlays: [] }), sources: wide, tmpPath: join(dir, ".r5.tmp.mp4"), finalPath: join(dir, "r5.mp4") })).rejects.toThrow(/larger than the/);
    expect(existsSync(join(dir, "r5.mp4"))).toBe(false);

    const ac = new AbortController();
    const pAbort = renderClip({ timeline: timeline({ overlays: [] }), sources: sources(), tmpPath: join(dir, ".r4.tmp.mp4"), finalPath: join(dir, "r4.mp4"), signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await expect(pAbort).rejects.toBeInstanceOf(ToolRunError);
    expect([existsSync(join(dir, "r4.mp4")), existsSync(join(dir, ".r4.tmp.mp4"))]).toEqual([false, false]);
    await expect(renderClip({ timeline: timeline(), sources: sources(), tmpPath: join(dir, ".x.mp4"), finalPath: join(dir, "x.mp4") }, { bins: null })).rejects.toThrow(/not installed/);
  }, 60_000);

  it.skipIf(!testChromium())("draws overlays with headless Chromium", async () => {
    const t = timeline({ width: 360, height: 640, segments: [{ id: "a", itemId: "it_a", part: null, inS: 0, durationS: 1, fit: "cover", transition: "cut", muted: true }] });
    const out = await renderClip({ timeline: t, sources: [sources()[1]!], tmpPath: join(dir, ".r2.tmp.mp4"), finalPath: join(dir, "r2.mp4") });
    expect(out).toMatchObject({ width: 360, height: 640 });
    expect(Math.abs(out.durationS - 1)).toBeLessThanOrEqual(0.1);
  }, 60_000);
});

describe("rasterOverlays budget and cancel", () => {
  it("refuses pre-cancelled signal and closes browser on mid-render abort", async () => {
    const ov = [{ text: "a", fontSize: 40, color: "#fff", position: "bottom", startS: 0, endS: 1 }] as never;
    let closed = 0;
    const hanging: OverlayLaunch = async () => ({ newPage: async () => ({ route: async () => {}, setContent: () => new Promise<void>(() => {}), screenshot: async () => Buffer.alloc(0) }), close: async () => void closed++ });
    const ac1 = new AbortController(); ac1.abort();
    await expect(rasterOverlays(ov, { width: 64, height: 64 }, ["/nope"], new Map(), { launch: hanging, executablePath: "/fake", signal: ac1.signal })).rejects.toMatchObject({ reason: "aborted" });
    const ac2 = new AbortController(), before = closed;
    const p = rasterOverlays(ov, { width: 64, height: 64 }, ["/nope"], new Map(), { launch: hanging, executablePath: "/fake", signal: ac2.signal, timeoutMs: 200 });
    setTimeout(() => ac2.abort(), 20);
    await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 100))]);
    expect(closed).toBeGreaterThan(before);
  });
});
