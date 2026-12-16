import { describe, expect, it } from "vitest";
import { ClipTimelineSchema, type ClipTimelineInput } from "@stash/schema";
import { buildClipArgs, ffColor, num, parseProbe, parseProgress, resolveFfmpeg, lastLines, ClipInputError, checkOutput, durationTolerance, overlayHtml } from "../src/clip";

const base: ClipTimelineInput = {
  width: 1280,
  height: 720,
  fps: 30,
  background: "#0a0a0a",
  segments: [
    { id: "a", itemId: "it_a", part: null, inS: 1.5, durationS: 2, fit: "cover" },
    { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 3, fit: "contain", transition: "fade" },
    { id: "c", itemId: "it_c", part: null, inS: 0, durationS: 1, fit: "cover", muted: false },
  ],
  overlays: [{ id: "o1", text: "Hi", startS: 0.5, endS: 2, fontItemId: null, fontSize: 64, color: "#ffffff", position: "bottom" }],
};
const tl = (patch: Partial<ClipTimelineInput> = {}) => ClipTimelineSchema.parse({ ...base, ...patch });
const inputs = [
  { path: "/m/a.mp4", kind: "video" as const, hasAudio: true },
  { path: "/m/b 100%.png", kind: "image" as const, hasAudio: false },
  { path: "/m/c.mp4", kind: "video" as const, hasAudio: true },
];

describe("buildClipArgs", () => {
  it("builds a fixed argv: inputs behind file:, images through image2 with no pattern, fixed codecs", () => {
    const { args, totalS } = buildClipArgs(tl(), inputs, [{ path: "/w/ov0.png", startS: 0.5, endS: 2 }], "/out/x.mp4");
    expect(totalS).toBeCloseTo(5.5);
    expect(args.slice(0, 5)).toEqual(["-nostdin", "-nostats", "-loglevel", "error", "-y"]);
    expect(args.filter((a) => a.startsWith("file:"))).toEqual(["file:/m/a.mp4", "file:/m/b 100%.png", "file:/m/c.mp4", "file:/w/ov0.png", "file:/out/x.mp4"]);
    const ia = args.indexOf("file:/m/a.mp4");
    expect(args.slice(ia - 7, ia)).toEqual(["-ss", "1.500", "-t", "2.000", "-protocol_whitelist", "file", "-i"]);
    const ib = args.indexOf("file:/m/b 100%.png");
    expect(args.slice(ib - 13, ib)).toEqual(["-f", "image2", "-pattern_type", "none", "-loop", "1", "-framerate", "30", "-t", "3.000", "-protocol_whitelist", "file", "-i"]);
    // audit 2026-12-09: every input (segments and overlays) is behind the file-only protocol whitelist.
    expect(args.filter((a) => a === "-protocol_whitelist")).toHaveLength(4);
    for (const f of ["libx264", "aac", "+faststart", "pipe:1", "yuv420p"]) expect(args).toContain(f);
    expect(args[args.indexOf("-t", args.indexOf("-movflags")) + 1]).toBe("5.500");
    expect(args[args.indexOf("-fs") + 1]).toBe(String(200 * 1024 * 1024));
  });

  it("joins cuts with concat and fades with xfade at the layout offset", () => {
    const g = buildClipArgs(tl(), inputs, [], "/o.mp4").args;
    const graph = g[g.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("[v0][v1]xfade=transition=fade:duration=0.500:offset=1.500[vj1]");
    expect(graph).toContain("[a0][a1]acrossfade=d=0.500[aj1]");
    expect(graph).toContain("[vj1][v2]concat=n=2:v=1:a=0,settb=");
    expect(graph).toContain("crop=1280:720");
    expect(graph).toContain("pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=0x0A0A0A");
  });

  it("uses source sound only when the segment is unmuted and the file has audio", () => {
    const g = buildClipArgs(tl(), inputs, [], "/o.mp4").args;
    const graph = g[g.indexOf("-filter_complex") + 1]!;
    expect(graph).not.toContain("[0:a]"); // muted by default
    expect(graph).toContain("[2:a]aresample=48000");
    const silent = buildClipArgs(tl(), [inputs[0]!, inputs[1]!, { ...inputs[2]!, hasAudio: false }], [], "/o.mp4").args;
    expect(silent[silent.indexOf("-filter_complex") + 1]).not.toContain("[2:a]");
  });

  it("enables each overlay only in its time range, end exclusive like the preview, clamped to the clip", () => {
    const g = buildClipArgs(tl(), inputs, [{ path: "/w/o.png", startS: 4, endS: 59 }], "/o.mp4").args;
    // between() includes its end, so a frame at exactly endS (30 * 1/30 = 1.0) showed the caption the preview hides
    // (astra-pkg-maker-r1-3).
    expect(g[g.indexOf("-filter_complex") + 1]).toContain("overlay=0:0:enable='gte(t,4.000)*lt(t,5.500)'");
  });

  it("refuses relative paths and a wrong number of inputs", () => {
    expect(() => buildClipArgs(tl(), [{ ...inputs[0]!, path: "a.mp4" }, inputs[1]!, inputs[2]!], [], "/o.mp4")).toThrow(ClipInputError);
    expect(() => buildClipArgs(tl(), inputs.slice(0, 2), [], "/o.mp4")).toThrow(ClipInputError);
    expect(() => buildClipArgs(tl(), inputs, [], "-i.mp4")).toThrow(ClipInputError);
  });

  it("formats numbers and colours without user text", () => {
    expect(num(1 / 3)).toBe("0.333");
    expect(ffColor("#abcdef80")).toBe("0xABCDEF");
  });
});

describe("helpers", () => {
  it("resolves only absolute, existing ffmpeg paths", () => {
    const has = new Set(["/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe", "/x/ffmpeg"]);
    const exists = (p: string) => has.has(p);
    expect(resolveFfmpeg({}, exists)).toEqual({ ffmpeg: "/opt/homebrew/bin/ffmpeg", ffprobe: "/opt/homebrew/bin/ffprobe" });
    expect(resolveFfmpeg({ STASH_FFMPEG_PATH: "/x/ffmpeg" }, exists)?.ffmpeg).toBe("/x/ffmpeg");
    expect(resolveFfmpeg({ STASH_FFMPEG_PATH: "ffmpeg" }, () => true)?.ffmpeg).toBe("/opt/homebrew/bin/ffmpeg");
    expect(resolveFfmpeg({}, () => false)).toBeNull();
  });

  it("parses -progress across chunk boundaries", () => {
    let r = parseProgress("frame=10\nout_time_us=1000", 4);
    expect(r.progress).toBeNull();
    r = parseProgress(r.rest + "000\nprogress=continue\n", 4);
    expect(r.progress).toBeCloseTo(0.25);
    expect(parseProgress("out_time_ms=8000000\n", 4).progress).toBe(1);
    expect(parseProgress("progress=end\n", 4).progress).toBe(1);
    expect(parseProgress("out_time_us=N/A\n", 4).progress).toBeNull();
  });

  it("parses ffprobe json", () => {
    const p = parseProbe({ streams: [{ codec_type: "video", codec_name: "h264", width: 2, height: 4 }, { codec_type: "audio", codec_name: "aac" }], format: { duration: "1.5" } });
    expect(p).toMatchObject({ durationS: 1.5, width: 2, height: 4, hasAudio: true, videoCodec: "h264" });
    expect(() => parseProbe({ streams: "x" })).toThrow();
  });

  it("checks the output against the plan", () => {
    const t = tl();
    const ok = { durationS: 5.5, width: 1280, height: 720, hasVideo: true, hasAudio: true, videoCodec: "h264", audioCodec: "aac", formatName: "mp4" };
    expect(checkOutput(ok, 1000, t, 5.5, 2000)).toBeNull();
    expect(checkOutput({ ...ok, durationS: 5.5 + durationTolerance(30) + 0.01 }, 1000, t, 5.5, 2000)).toMatch(/long/);
    expect(checkOutput({ ...ok, width: 640 }, 1000, t, 5.5, 2000)).toMatch(/640x720/);
    expect(checkOutput(ok, 3000, t, 5.5, 2000)).toMatch(/limit/);
    expect(checkOutput({ ...ok, audioCodec: null, hasAudio: false }, 1000, t, 5.5, 2000)).toMatch(/audio/);
  });

  it("keeps the last stderr lines short", () => {
    expect(lastLines("a\n\nb\nc\nd\n")).toBe("b | c | d");
  });

  it("escapes overlay text and loads nothing from outside", () => {
    const html = overlayHtml({ text: `<img src="http://x/y">&`, fontSize: 40, color: "#ffffff", position: "top" }, { width: 100, height: 50 });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=&quot;http://x/y&quot;&gt;&amp;");
    expect(html).not.toMatch(/url\(http/);
  });
});
