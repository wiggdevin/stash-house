// @vitest-environment node
// Regression tests for agent view_items with GIFs, videos (with and without posters), and remote-only rows with local posters (U5).
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveFfmpeg } from "@stash/maker/clip";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "./helpers";

const dir = tempStore("view-motion");
const { buildUserItem, dataHome, getStore, saveUpload, workspaceMediaPath } = await import("@stash/data");
const { resolveSource } = await import("@/agent-server/sources");
const { downscale, videoFrameArgs, VIEW_MAX_SIDE, VIEW_VIDEO_FORMAT_WHITELIST, VIEW_VIDEO_MAX_PIXELS, viewItems } = await import("@/agent-server/view");
const { inspectImage } = await import("@/agent-server/providers/types");
type LiveRun = import("@/agent-server/state").LiveRun;

// Minimal valid 1x1 GIF89a
const GIF_1X1 = Uint8Array.from(
  Buffer.from("47494638396101000100800000000000ffffff21f90400000000002c00000000010001000002024401003b", "hex"),
);
// Minimal valid 1x1 PNG
const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  ),
);
// Minimal ftyp + empty moov mp4 container (valid container sniff, but no video frames to decode)
const EMPTY_MP4 = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x76,
]);

/** Minimal JPEG (800 x 600) for non-darwin environments where sips is absent. */
function fakeJpeg(): Uint8Array {
  const head = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20];
  const b = new Uint8Array(64);
  b.set(head);
  b.set([0xff, 0xd9], b.length - 2);
  return b;
}

const shrink = process.platform === "darwin" ? downscale : async () => fakeJpeg();

function makeRun(id: string): LiveRun {
  return { runId: id, scope: "library", storeScope: fixtureScope(), tools: new Set(["view_items"]), views: 0, closed: false } as unknown as LiveRun;
}

function realLibraryMp4(): Uint8Array {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  const items: { kind: string; file?: string | null }[] = Array.isArray(raw) ? raw : raw.items;
  const mp4 = items.find((i) => i.kind === "video" && /\.mp4$/i.test(i.file ?? ""));
  if (!mp4?.file) throw new Error("data home needs a local mp4 video fixture");
  return new Uint8Array(readFileSync(join(dataHome(), mp4.file)));
}

function remoteStillWithPosterId(): string {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  const items: { id: string; kind: string; file?: string | null; remote?: string | null; poster?: string | null }[] = Array.isArray(raw) ? raw : raw.items;
  const row = items.find((i) => i.kind === "image" && !i.file && i.remote && i.poster);
  if (!row) throw new Error("data home needs a remote-only image row with a local poster");
  return row.id;
}

afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("view_items media visibility [U5]", () => {
  it("[U5-A] views an uploaded/Saver-saved GIF image as a viewable still", async () => {
    const scope = fixtureScope();
    const store = getStore(scope);
    const saved = saveUpload(GIF_1X1, store);
    const item = store.putItem(
      buildUserItem({
        kind: "image",
        title: "Synthetic GIF",
        payload: { media: { root: "store", path: saved.path }, width: 1, height: 1 },
      }),
    );

    const result = await viewItems(scope, makeRun("r-u5-gif"), [{ itemId: item.id }], shrink);
    expect(result.skipped).toEqual([]);
    expect(result.images).toHaveLength(1);
    const img = inspectImage(Buffer.from(result.images[0]!.data, "base64"));
    expect(img?.mime).toBe("image/jpeg");
  });

  it("[U5-B] views a video with a stored poster and extracts a still or gives a clear reason when a video has no poster", async () => {
    const scope = fixtureScope();
    const store = getStore(scope);

    // 1. Video WITH a stored poster -> viewed via its poster
    const posterUpload = saveUpload(PNG_1X1, store);
    const stubUpload = saveUpload(EMPTY_MP4, store);
    const withPoster = store.putItem(
      buildUserItem({
        kind: "video",
        title: "Video With Poster",
        payload: {
          media: { root: "store", path: stubUpload.path },
          poster: { root: "store", path: posterUpload.path },
          width: 320,
          height: 200,
        },
      }),
    );
    const withPosterRes = await viewItems(scope, makeRun("r-u5-vid-poster"), [{ itemId: withPoster.id }], shrink);
    expect(withPosterRes.skipped).toEqual([]);
    expect(withPosterRes.images).toHaveLength(1);
    expect(withPosterRes.images[0]?.motion).toMatchObject({ kind: "still", reason: expect.stringContaining("motion sampling failed") });
    const missing = await viewItems(scope, makeRun("bad-window"), [{ itemId: withPoster.id, motion: { startMs: 0, endMs: 100 } }]);
    expect(missing.images).toEqual([]);
    expect(missing.skipped[0]?.reason).toMatch(/window/);

    // 2. Posterless video whose frame cannot be decoded -> skipped with a clear video/poster reason (not generic "has no image")
    const noFrame = store.putItem(
      buildUserItem({
        kind: "video",
        title: "Posterless Empty Video",
        payload: { media: { root: "store", path: stubUpload.path }, width: 320, height: 200 },
      }),
    );
    const noFrameRes = await viewItems(scope, makeRun("r-u5-vid-empty"), [{ itemId: noFrame.id }], shrink);
    expect(noFrameRes.images).toHaveLength(0);
    expect(noFrameRes.skipped).toHaveLength(1);
    expect(noFrameRes.skipped[0]!.reason).toMatch(/video/i);
    expect(noFrameRes.skipped[0]!.reason).toMatch(/poster/i);

    // 3. Real posterless MP4 video in store -> when ffmpeg is present, extracts one viewable still frame
    if (resolveFfmpeg()) {
      const realMp4Upload = saveUpload(realLibraryMp4(), store);
      const posterless = store.putItem(
        buildUserItem({
          kind: "video",
          title: "Posterless Real Video",
          payload: { media: { root: "store", path: realMp4Upload.path }, width: 640, height: 640 },
        }),
      );
      const realRes = await viewItems(scope, makeRun("r-u5-vid-real"), [{ itemId: posterless.id }], shrink);
      expect(realRes.skipped).toEqual([]);
      expect(realRes.images).toHaveLength(1);
      const img = inspectImage(Buffer.from(realRes.images[0]!.data, "base64"));
      expect(img?.mime).toBe("image/jpeg");
    }
  });

  it("[U5-C] falls back to the local poster for remote-only library motion stills while still refusing truly remote-only items", async () => {
    const scope = fixtureScope();
    const store = getStore(scope);
    const remoteWithPoster = remoteStillWithPosterId();

    const remoteOnly = store.putItem(
      buildUserItem({
        kind: "image",
        title: "Truly Remote Image",
        payload: { media: { root: "remote", url: "https://cdn.example.test/remote-only.png" }, width: 400, height: 300 },
      }),
    );

    const result = await viewItems(scope, makeRun("r-u5-remote"), [{ itemId: remoteWithPoster }, { itemId: remoteOnly.id }], shrink);
    expect(result.images).toHaveLength(1);
    expect(result.images[0]!.itemId).toBe(remoteWithPoster);
    expect(result.skipped).toEqual([
      { itemId: remoteOnly.id, part: null, reason: expect.stringContaining("remote") },
    ]);
  });

  it("[D2] resolveSource pins 6867dd6d behaviour: remote library image & its cover stay refused, video local cover wins over remote payload poster", () => {
    const scope = fixtureScope();
    const store = getStore(scope);
    const remoteWithPoster = remoteStillWithPosterId();

    // 1. Remote library image and its cover part remain refused to generation/remix
    expect(() => resolveSource(scope, { itemId: remoteWithPoster })).toThrow(/remote/i);
    expect(() => resolveSource(scope, { itemId: remoteWithPoster, part: "cover" })).toThrow(/remote/i);

    // 2. Video with a local stored cover and a remote payload poster resolves via its local cover
    const posterUpload = saveUpload(PNG_1X1, store);
    const stubUpload = saveUpload(EMPTY_MP4, store);
    const baseVid = buildUserItem({
      kind: "video",
      title: "Video Local Cover Remote Poster",
      payload: {
        media: { root: "store", path: stubUpload.path },
        poster: { root: "remote", url: "https://cdn.example.test/remote-poster.png" },
        width: 320,
        height: 200,
      },
    });
    const vid = store.putItem({
      ...baseVid,
      cover: { media: { root: "store", path: posterUpload.path }, width: 1, height: 1 },
    });
    const resolved = resolveSource(scope, { itemId: vid.id });
    expect(resolved.mime).toBe("image/png");
    expect(resolved.file).toContain(posterUpload.path);
  });

  it("[Fix 5] local video whose stored poster file is missing on disk falls back to grabbing a frame from the video", async () => {
    if (!resolveFfmpeg()) return;
    const scope = fixtureScope();
    const store = getStore(scope);
    const posterUpload = saveUpload(PNG_1X1, store);
    const realMp4Upload = saveUpload(realLibraryMp4(), store);
    const vid = store.putItem(
      buildUserItem({
        kind: "video",
        title: "Video Missing Poster File",
        payload: {
          media: { root: "store", path: realMp4Upload.path },
          poster: { root: "store", path: posterUpload.path },
          width: 640,
          height: 640,
        },
      }),
    );
    // Delete the poster file from disk so resolving the poster fails with file not found
    rmSync(workspaceMediaPath(scope, posterUpload.path), { force: true });

    const result = await viewItems(scope, makeRun("r-missing-poster"), [{ itemId: vid.id }], shrink);
    expect(result.skipped).toEqual([]);
    expect(result.images).toHaveLength(1);
    const img = inspectImage(Buffer.from(result.images[0]!.data, "base64"));
    expect(img?.mime).toBe("image/jpeg");
  });

  it.skipIf(!resolveFfmpeg())("scans every frame for a one-frame change, including when an item has a poster", async () => {
    const scope = fixtureScope(), store = getStore(scope);
    const file = join(dir, "flash.mp4");
    execFileSync(resolveFfmpeg()!.ffmpeg, [
      "-v", "error", "-f", "lavfi", "-i", "color=black:s=120x80:r=30:d=2",
      "-vf", "drawbox=color=white:t=fill:enable='eq(n,37)'", "-c:v", "libx264", "-y", file,
    ]);
    const media = saveUpload(readFileSync(file), store), poster = saveUpload(PNG_1X1, store);
    const item = store.putItem(buildUserItem({
      kind: "video", title: "Short change",
      payload: { media: { root: "store", path: media.path }, poster: { root: "store", path: poster.path }, width: 120, height: 80 },
    }));
    const run = makeRun("clip");
    const all = await viewItems(scope, run, [{ itemId: item.id }]);
    expect(all.images[0]).toMatchObject({ width: 1024, height: 1024, motion: {
      kind: "sampled", columns: 4, coverage: "clip", analyzedFrames: 60,
      frameTimesMs: expect.arrayContaining([0, 1233, 1267, 1967]), largestChangesMs: expect.arrayContaining([1233, 1267]),
    } });
    const focused = await viewItems(scope, run, [{ itemId: item.id, motion: { startMs: 1200, endMs: 1350 } }]);
    expect(focused.images[0]?.motion).toMatchObject({ coverage: "window", analyzedFrames: 5, frameTimesMs: [1200, 1233, 1267, 1300, 1333] });
    const pastEnd = await viewItems(scope, run, [{ itemId: item.id, motion: { startMs: 5000, endMs: 5500 } }]);
    expect(pastEnd.images).toEqual([]);
    expect(pastEnd.skipped[0]?.reason).toMatch(/window/);
    const single = await viewItems(scope, run, [{ itemId: item.id, motion: { startMs: 0, endMs: 20 } }]);
    expect(single.images[0]?.motion).toMatchObject({ coverage: "window", frameTimesMs: [0], analyzedFrames: 1, lastFrameMs: 0 });
    expect(run.views).toBe(4);
    const stop = new AbortController();
    run.ended = stop;
    const promise = viewItems(scope, run, [{ itemId: item.id }]);
    stop.abort();
    await expect(promise).rejects.toThrow(/ended/);
  });

  it.skipIf(!resolveFfmpeg())("covers GIF uploads and reports the continuation for a long video", async () => {
    const scope = fixtureScope(), store = getStore(scope);
    const gif = join(dir, "animated.gif");
    const video = join(dir, "long.mp4");
    const bin = resolveFfmpeg()!.ffmpeg;
    execFileSync(bin, ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=40x30:r=10:d=1", "-y", gif]);
    const media = saveUpload(readFileSync(gif), store);
    const item = store.putItem(buildUserItem({ kind: "image", title: "GIF", payload: { media: { root: "store", path: media.path }, width: 40, height: 30 } }));
    const result = await viewItems(scope, makeRun("gif"), [{ itemId: item.id }]);
    expect(result.images[0]?.motion).toMatchObject({ kind: "sampled", analyzedFrames: 10, coverage: "clip" });
    execFileSync(bin, ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=40x30:r=30:d=61", "-c:v", "libx264", "-y", video]);
    const { sampleMotion } = await import("@/agent-server/motion-samples");
    expect((await sampleMotion(video))?.motion).toMatchObject({ coverage: "partial", resumeAtMs: 60000, analyzedFrames: 1800 });
    expect((await sampleMotion(video, { startMs: 60000, endMs: 61000 }))?.motion).toMatchObject({ coverage: "window", analyzedFrames: 30 });
  });

  it("[Fix 6] ffmpeg scales extracted video frames to VIEW_MAX_SIDE inside ffmpeg before shrink runs", async () => {
    const tools = resolveFfmpeg();
    if (!tools) return;
    const scope = fixtureScope();
    const store = getStore(scope);
    const bigMp4Path = join(dir, "big-2048x1536.mp4");
    execFileSync(tools.ffmpeg, [
      "-v", "error",
      "-f", "lavfi",
      "-i", "color=c=blue:s=2048x1536:d=0.1",
      "-frames:v", "1",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-y", bigMp4Path,
    ]);
    const bigUpload = saveUpload(new Uint8Array(readFileSync(bigMp4Path)), store);
    const vid = store.putItem(
      buildUserItem({
        kind: "video",
        title: "Large Posterless Video",
        payload: { media: { root: "store", path: bigUpload.path }, width: 2048, height: 1536 },
      }),
    );

    let extractedDims: { width: number; height: number } | null = null;
    const spyShrink = async (file: string, signal?: AbortSignal) => {
      const info = inspectImage(new Uint8Array(readFileSync(file)));
      extractedDims = info ? { width: info.width, height: info.height } : null;
      return shrink(file, signal);
    };
    const result = await viewItems(scope, makeRun("r-fix6-scale"), [{ itemId: vid.id }], spyShrink);
    expect(result.skipped).toEqual([]);
    expect(result.images).toHaveLength(1);
    expect(extractedDims).not.toBeNull();
    expect(Math.max(extractedDims!.width, extractedDims!.height)).toBeLessThanOrEqual(VIEW_MAX_SIDE);

    const args = videoFrameArgs("/tmp/in.mp4", "/tmp/out.jpg");
    expect(args).toContain("-max_pixels");
    expect(args[args.indexOf("-max_pixels") + 1]).toBe(String(VIEW_VIDEO_MAX_PIXELS));
    expect(args).toContain("-format_whitelist");
    expect(args[args.indexOf("-format_whitelist") + 1]).toBe(VIEW_VIDEO_FORMAT_WHITELIST);
    expect(args).toContain("-protocol_whitelist");
    expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file");
  });
});
