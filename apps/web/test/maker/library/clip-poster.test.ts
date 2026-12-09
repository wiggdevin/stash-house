import { describe, expect, it, vi } from "vitest";
import { clipPoster } from "@/library/server/export/clip-poster";
import type { MakeOutput } from "@stash/schema";

const video: MakeOutput = { kind: "mp4", media: { root: "store", path: "makes/m1/clip/clip-r2.mp4" }, width: 1920, height: 1080, bytes: 10, rev: 2, createdAt: "2026-12-07T00:00:00Z" };
const tools = { ffmpeg: "/bin/ffmpeg", ffprobe: "/bin/ffprobe" };
const probe = vi.fn(async () => ({ durationS: 6.0004, width: 1920, height: 1080, hasVideo: true, hasAudio: true, videoCodec: "h264", audioCodec: "aac", formatName: "mp4" }));

describe("clipPoster", () => {
  it("grabs a JPG beside the MP4 and reads the duration", async () => {
    const run = vi.fn(async (_bin: string, _args: readonly string[]) => ({ stdout: "", stderr: "" }));
    const out = await clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run });
    expect(out.durationS).toBe(6);
    expect(out.poster).toEqual({ media: { root: "store", path: "makes/m1/clip/clip-r2-poster.jpg" }, width: 1920, height: 1080 });
    const args = run.mock.calls[0]![1];
    expect(args).toContain("file:/store/makes/m1/clip/clip-r2.mp4");
    expect(args.at(-1)).toBe("file:/store/makes/m1/clip/clip-r2-poster.jpg");
    expect(args[args.indexOf("-i") - 1]).toBe("file"); // -protocol_whitelist file (audit 2026-12-09)
  });

  it("grabs at the time it is given, kept inside the video (3z BLOCK 1)", async () => {
    const run = vi.fn(async (_bin: string, _args: readonly string[]) => ({ stdout: "", stderr: "" }));
    await clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run, at: 2.5 });
    await clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run, at: 60 });
    const ss = (i: number) => run.mock.calls[i]![1][run.mock.calls[i]![1].indexOf("-ss") + 1];
    expect([ss(0), ss(1)]).toEqual(["2.50", "5.95"]);
  });

  it("gives nulls when ffmpeg is missing or fails", async () => {
    expect(await clipPoster(video, { tools: null })).toEqual({ poster: null, durationS: null });
    const run = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(await clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run })).toEqual({ poster: null, durationS: null });
  });

  it("skips a path that leaves the makes folder (audit 2026-12-09)", async () => {
    const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const out = await clipPoster({ ...video, media: { root: "store", path: "makes/../../etc/x.mp4" } }, { tools, mediaHome: "/store", probe: probe as never, run });
    expect(out).toEqual({ poster: null, durationS: null });
    expect(run).not.toHaveBeenCalled();
  });

  it("skips media outside the store", async () => {
    expect(await clipPoster({ ...video, media: { root: "library", path: "x.mp4" } }, { tools })).toEqual({ poster: null, durationS: null });
  });
});
