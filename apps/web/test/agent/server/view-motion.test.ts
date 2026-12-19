// @vitest-environment node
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

const GIF_1X1 = Uint8Array.from(Buffer.from("47494638396101000100800000000000ffffff21f90400000000002c00000000010001000002024401003b", "hex"));
const PNG_1X1 = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex"));
const EMPTY_MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);
const fakeJpeg = () => { const b = new Uint8Array(64); b.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20]); b.set([0xff, 0xd9], 62); return b; };
const shrink = process.platform === "darwin" ? downscale : async () => fakeJpeg();
const makeRun = (id: string) => ({ runId: id, scope: "library", storeScope: fixtureScope(), tools: new Set(["view_items"]), views: 0, closed: false }) as unknown as LiveRun;
const libItems = () => { const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8")); return (Array.isArray(raw) ? raw : raw.items) as { id: string; kind: string; file?: string | null; remote?: string | null; poster?: string | null }[]; };
const realLibraryMp4 = () => new Uint8Array(readFileSync(join(dataHome(), libItems().find((i) => i.kind === "video" && /\.mp4$/i.test(i.file ?? ""))!.file!)));
const remoteStillWithPosterId = () => libItems().find((i) => i.kind === "image" && !i.file && i.remote && i.poster)!.id;

afterAll(() => { getStore(fixtureScope()).close(); rmSync(dir, { recursive: true, force: true }); });

describe("view_items media visibility & motion sampling [U5]", () => {
  it("handles GIFs, videos with/without/missing posters, remote stills, and resolveSource cover rules", async () => {
    const scope = fixtureScope(), store = getStore(scope);
    const gifItem = store.putItem(buildUserItem({ kind: "image", title: "GIF", payload: { media: { root: "store", path: saveUpload(GIF_1X1, store).path }, width: 1, height: 1 } }));
    const rGif = await viewItems(scope, makeRun("r-gif"), [{ itemId: gifItem.id }], shrink);
    expect([rGif.skipped, inspectImage(Buffer.from(rGif.images[0]!.data, "base64"))?.mime]).toEqual([[], "image/jpeg"]);

    const posterUp = saveUpload(PNG_1X1, store), stubUp = saveUpload(EMPTY_MP4, store);
    const withPoster = store.putItem(buildUserItem({ kind: "video", title: "Vid+Poster", payload: { media: { root: "store", path: stubUp.path }, poster: { root: "store", path: posterUp.path }, width: 320, height: 200 } }));
    const rVP = await viewItems(scope, makeRun("r-vp"), [{ itemId: withPoster.id }], shrink);
    expect(rVP.images[0]?.motion).toMatchObject({ kind: "still", reason: expect.stringContaining("motion sampling failed") });
    expect((await viewItems(scope, makeRun("r-bw"), [{ itemId: withPoster.id, motion: { startMs: 0, endMs: 100 } }])).skipped[0]?.reason).toMatch(/window/);

    const noFrame = store.putItem(buildUserItem({ kind: "video", title: "EmptyVid", payload: { media: { root: "store", path: stubUp.path }, width: 320, height: 200 } }));
    const rNF = await viewItems(scope, makeRun("r-nf"), [{ itemId: noFrame.id }], shrink);
    expect(rNF.skipped[0]!.reason).toMatch(/video.*poster|poster.*video/i);

    const remoteWithPoster = remoteStillWithPosterId();
    const remoteOnly = store.putItem(buildUserItem({ kind: "image", title: "Remote", payload: { media: { root: "remote", url: "https://cdn.example.test/r.png" }, width: 400, height: 300 } }));
    const rRem = await viewItems(scope, makeRun("r-rem"), [{ itemId: remoteWithPoster }, { itemId: remoteOnly.id }], shrink);
    expect(rRem.images.map((i) => i.itemId)).toEqual([remoteWithPoster]);
    expect(rRem.skipped).toEqual([{ itemId: remoteOnly.id, part: null, reason: expect.stringContaining("remote") }]);

    expect(() => resolveSource(scope, { itemId: remoteWithPoster })).toThrow(/remote/i);
    expect(() => resolveSource(scope, { itemId: remoteWithPoster, part: "cover" })).toThrow(/remote/i);
    const baseVid = buildUserItem({ kind: "video", title: "LocalCover", payload: { media: { root: "store", path: stubUp.path }, poster: { root: "remote", url: "https://cdn.example.test/p.png" }, width: 320, height: 200 } });
    const vid = store.putItem({ ...baseVid, cover: { media: { root: "store", path: posterUp.path }, width: 1, height: 1 } });
    expect(resolveSource(scope, { itemId: vid.id })).toMatchObject({ mime: "image/png", file: expect.stringContaining(posterUp.path) });

    if (resolveFfmpeg()) {
      const mp4Up = saveUpload(realLibraryMp4(), store), missingPoster = saveUpload(PNG_1X1, store);
      const posterless = store.putItem(buildUserItem({ kind: "video", title: "Posterless", payload: { media: { root: "store", path: mp4Up.path }, width: 640, height: 640 } }));
      const brokenPoster = store.putItem(buildUserItem({ kind: "video", title: "BrokenPoster", payload: { media: { root: "store", path: mp4Up.path }, poster: { root: "store", path: missingPoster.path }, width: 640, height: 640 } }));
      rmSync(workspaceMediaPath(scope, missingPoster.path), { force: true });
      for (const id of [posterless.id, brokenPoster.id]) {
        const r = await viewItems(scope, makeRun("r-mp4"), [{ itemId: id }], shrink);
        expect(r.skipped).toEqual([]);
        expect(inspectImage(Buffer.from(r.images[0]!.data, "base64"))?.mime).toBe("image/jpeg");
      }
    }
  });

  it.skipIf(!resolveFfmpeg())("samples one-frame flashes, animated GIFs, long-video continuation, abort, and ffmpeg downscale/whitelist flags", async () => {
    const scope = fixtureScope(), store = getStore(scope), bin = resolveFfmpeg()!.ffmpeg;
    const flash = join(dir, "flash.mp4");
    execFileSync(bin, ["-v", "error", "-f", "lavfi", "-i", "color=black:s=120x80:r=30:d=2", "-vf", "drawbox=color=white:t=fill:enable='eq(n,37)'", "-c:v", "libx264", "-y", flash]);
    const item = store.putItem(buildUserItem({ kind: "video", title: "Flash", payload: { media: { root: "store", path: saveUpload(readFileSync(flash), store).path }, poster: { root: "store", path: saveUpload(PNG_1X1, store).path }, width: 120, height: 80 } }));
    const run = makeRun("clip");
    expect((await viewItems(scope, run, [{ itemId: item.id }])).images[0]).toMatchObject({ width: 1024, height: 1024, motion: { kind: "sampled", columns: 4, coverage: "clip", analyzedFrames: 60, frameTimesMs: expect.arrayContaining([0, 1233, 1267, 1967]), largestChangesMs: expect.arrayContaining([1233, 1267]) } });
    expect((await viewItems(scope, run, [{ itemId: item.id, motion: { startMs: 1200, endMs: 1350 } }])).images[0]?.motion).toMatchObject({ coverage: "window", analyzedFrames: 5, frameTimesMs: [1200, 1233, 1267, 1300, 1333] });
    expect((await viewItems(scope, run, [{ itemId: item.id, motion: { startMs: 5000, endMs: 5500 } }])).skipped[0]?.reason).toMatch(/window/);
    expect((await viewItems(scope, run, [{ itemId: item.id, motion: { startMs: 0, endMs: 20 } }])).images[0]?.motion).toMatchObject({ coverage: "window", frameTimesMs: [0], analyzedFrames: 1, lastFrameMs: 0 });
    expect(run.views).toBe(4);
    run.ended = new AbortController();
    const p = viewItems(scope, run, [{ itemId: item.id }]); run.ended.abort();
    await expect(p).rejects.toThrow(/ended/);

    const gif = join(dir, "a.gif"), longV = join(dir, "long.mp4"), bigV = join(dir, "big.mp4");
    execFileSync(bin, ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=40x30:r=10:d=1", "-y", gif]);
    const gItem = store.putItem(buildUserItem({ kind: "image", title: "GIF", payload: { media: { root: "store", path: saveUpload(readFileSync(gif), store).path }, width: 40, height: 30 } }));
    expect((await viewItems(scope, makeRun("gif"), [{ itemId: gItem.id }])).images[0]?.motion).toMatchObject({ kind: "sampled", analyzedFrames: 10, coverage: "clip" });

    execFileSync(bin, ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=40x30:r=30:d=61", "-c:v", "libx264", "-y", longV]);
    const { sampleMotion } = await import("@/agent-server/motion-samples");
    expect((await sampleMotion(longV))?.motion).toMatchObject({ coverage: "partial", resumeAtMs: 60000, analyzedFrames: 1800 });
    expect((await sampleMotion(longV, { startMs: 60000, endMs: 61000 }))?.motion).toMatchObject({ coverage: "window", analyzedFrames: 30 });

    execFileSync(bin, ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=2048x1536:d=0.1", "-frames:v", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", bigV]);
    const bigItem = store.putItem(buildUserItem({ kind: "video", title: "Big", payload: { media: { root: "store", path: saveUpload(new Uint8Array(readFileSync(bigV)), store).path }, width: 2048, height: 1536 } }));
    let dims: { width: number; height: number } | null = null;
    await viewItems(scope, makeRun("big"), [{ itemId: bigItem.id }], async (f, s) => { dims = inspectImage(new Uint8Array(readFileSync(f))); return shrink(f, s); });
    expect(Math.max(dims!.width, dims!.height)).toBeLessThanOrEqual(VIEW_MAX_SIDE);
    const args = videoFrameArgs("/tmp/in.mp4", "/tmp/out.jpg");
    expect(args[args.indexOf("-max_pixels") + 1]).toBe(String(VIEW_VIDEO_MAX_PIXELS));
    expect(args[args.indexOf("-format_whitelist") + 1]).toBe(VIEW_VIDEO_FORMAT_WHITELIST);
    expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file");
  });
});
