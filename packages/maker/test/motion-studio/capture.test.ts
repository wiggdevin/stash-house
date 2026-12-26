import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { resolveFfmpeg } from "../../src/clip/run";
import { encodeArgs } from "../../src/motion/encode";
import { captureFrames, capturePartBoxes, exportMp4, frameTimes, readPng, withMotionPage } from "../../src/motion-studio/frames";
import { openVideo, streamFrames } from "../../src/motion-studio/measure/decode";
import { canRender, ffmpeg, fixturePage, workDir, type Fixture } from "./fixture";

const box = (id: string, x: number, y: number, w: number, h: number, fill: string, rest = {}) => ({ id, x, y, w, h, fill, ...rest });
/** The names of what this process has running. pgrep ends with 1 when there is nothing, and anything else is a failure to look. */
const children = (): string => { try { return execFileSync("pgrep", ["-lP", String(process.pid)], { timeout: 10_000 }).toString(); } catch (e) { if ((e as { status?: number }).status === 1) return ""; throw e; } };

describe("motion studio capture", () => {
  it("rounds frame times down", () => { expect(frameTimes(250, 24)).toEqual([0, 41, 83, 125, 166, 208]); expect(frameTimes(100, 30)).toEqual([0, 33, 66]); });
  it("only adds BT.709 to the encoder when asked", () => {
    const o = { dir: "/d", fps: 24, out: "/o.mp4", maxBytes: 9 };
    expect(encodeArgs(o).join(" ")).not.toContain("709"); expect(encodeArgs({ ...o, color: "bt709" }).join(" ")).toContain("-colorspace bt709");
  });
});

describe.skipIf(!canRender)("motion studio capture (headless Chromium)", { timeout: 120_000 }, () => {
  const work = workDir(); afterAll(work.clean);
  it("encodes saturated colours as tagged BT.709 and checks the file by decoding it", async () => {
    const colours = [[230, 20, 20], [20, 190, 40], [30, 50, 230], [240, 200, 20]] as const, page: Fixture = { width: 161, height: 90, durationMs: 500, ground: "#000", parts: colours.map((c, i) => box(`c${i}`, i * 40, 0, 40, 90, `rgb(${c.join(",")})`)) };
    const out = await exportMp4(fixturePage(page), { width: 161, height: 90, fps: 22, out: work.path("colour.mp4") });
    expect([out.frames, out.width, out.height, out.blocked]).toEqual([11, 162, 90, []]);
    const v = await openVideo(out.path); expect([v.matrix, v.matrixTagged, v.times.length]).toEqual(["bt709", true, 11]); expect(v.durationMs).toBeCloseTo(500, 0);
    expect(execFileSync(resolveFfmpeg()!.ffprobe, ["-v", "error", "-show_entries", "stream=color_primaries,color_transfer", "-of", "csv=p=0", out.path]).toString().trim()).toBe("bt709,bt709");
    for await (const f of streamFrames(v, { width: 162, height: 90, pix: "rgb24" })) { colours.forEach((c, i) => c.forEach((want, k) => expect(Math.abs(f.data[(45 * 162 + i * 40 + 20) * 3 + k]! - want), `patch ${i} channel ${k}`).toBeLessThanOrEqual(4))); break; }
  });
  it("gives exact boxes for each part, also where parts overlap, hide and pass each other", async () => {
    const page: Fixture = { width: 320, height: 180, durationMs: 1000, ground: "#111", parts: [box("back", 20, 20, 200, 120, "#fff"), box("front", 60, 40, 50, 40, "#e33", { z: 2, keys: [{ t: 1000, x: 160 }] }), box("late", 260, 20, 30, 30, "#3c3", { from: 500 }), box("same", 260, 100, 20, 20, "#fff"), box("never", 0, 0, 9, 9, "#fff", { opacity: 0 })] };
    const got = await capturePartBoxes(fixturePage(page), { width: 320, height: 180, parts: page.parts.map((p) => p.id), times: [0, 250, 500, 750, 999] });
    const px = (id: string) => got.boxes[id]!.map((b) => [b.t, Math.round(b.x * 320), Math.round(b.y * 180), Math.round(b.w * 320), Math.round(b.h * 180)]);
    expect(px("back")).toEqual([0, 250, 500, 750, 999].map((t) => [t, 20, 20, 200, 120]));
    expect(px("front").filter(([t]) => t! < 999)).toEqual([[0, 60, 40, 50, 40], [250, 85, 40, 50, 40], [500, 110, 40, 50, 40], [750, 135, 40, 50, 40]]);
    expect(px("late")).toEqual([500, 750, 999].map((t) => [t, 260, 20, 30, 30]));
    expect(got.unseen).toEqual(["never"]);
    expect(got.shots).toBeLessThan(5 * 6);
  });
  it("does not mix up parts that trade places between two pictures", async () => {
    // Well apart, so they share pictures; at 500 ms each one jumps to where the next was.
    const at = [20, 90, 160, 230], sizes = [20, 24, 28, 32], page: Fixture = { width: 320, height: 180, durationMs: 1000, ground: "#111", parts: at.map((x, i) => box(`p${i}`, x, 60, sizes[i]!, sizes[i]!, "#fff", { keys: [{ t: 499 }, { t: 500, x: at[(i + 1) % 4] }] })) };
    const got = await capturePartBoxes(fixturePage(page), { width: 320, height: 180, parts: page.parts.map((p) => p.id), times: [0, 250, 500, 750] });
    for (const [i] of at.entries()) expect(got.boxes[`p${i}`]!.map((b) => [Math.round(b.x * 320), Math.round(b.w * 320)])).toEqual([at[i], at[i], at[(i + 1) % 4], at[(i + 1) % 4]].map((x) => [x, sizes[i]]));
  });
  it("lets nothing out to the network and fails on what did not load", async () => {
    const page = (extra: string) => ({ html: fixturePage({ width: 64, height: 64, durationMs: 100, ground: "#000", parts: [] }).html + extra }), size = { width: 64, height: 64, fps: 10 };
    let reached = 0; const server = createServer((s) => { reached++; s.destroy(); }); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = `127.0.0.1:${(server.address() as { port: number }).port}`, seen: string[] = [];
    try {
      const res = await captureFrames(page(`<script>fetch("http://${at}/a").catch(()=>{});new Image().src="http://${at}/b.png";try{new WebSocket("ws://${at}/c")}catch{}</script>`), { ...size, durationMs: 500 }, (f) => { seen.push(`${f.timeMs}:${readPng(f.png).width}`); });
      expect(seen).toEqual([0, 100, 200, 300, 400].map((t) => `${t}:64`)); expect(res.times).toHaveLength(5); expect(reached).toBe(0);
    } finally { server.close(); }
    await expect(captureFrames(page(`<img src="missing.png">`), size, () => undefined)).rejects.toMatchObject({ reason: "bad_page", message: "an image did not load" });
    await expect(captureFrames({ html: "<p>nothing" }, size, () => undefined, { timeoutMs: 4000 })).rejects.toMatchObject({ reason: "timeout" });
  });
  it("waits for a page's own video to reach the right frame", async () => {
    const clip = work.path("steps.mp4"); ffmpeg("-f", "lavfi", "-i", "color=c=black:s=64x64:r=10:d=1,drawbox=x=0:y=0:w=64:h=64:color=white:t=fill:enable='gte(t,0.5)'", "-c:v", "libx264", "-g", "1", "-pix_fmt", "yuv420p", clip);
    const { readFileSync } = await import("node:fs"), html = `<style>body{margin:0}</style><video src="steps.mp4" muted preload="auto" width="64" height="64"></video><script>const v=document.querySelector("video");window.__motion={ready:async()=>{},durationMs:1000,seek:(t)=>{v.currentTime=t/1000+0.01},only(){}}</script>`, light: boolean[] = [];
    const failed = await captureFrames({ html, files: { "steps.mp4": { bytes: readFileSync(clip), type: "video/mp4" } } }, { width: 64, height: 64, fps: 10 }, (f) => { light.push(readPng(f.png).rgb[(32 * 64 + 32) * 3]! > 128); }).then(() => null, (e: { message: string }) => e.message);
    // The bundled headless build may lack H.264; then, and only then, the capture must say so and not return a blank frame.
    const plays = await withMotionPage({ html: `<script>window.__motion={ready:async()=>{},durationMs:document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"')?2:1,seek(){},only(){}}</script>` }, { width: 64, height: 64 }, {}, async (m) => m.durationMs === 2);
    if (!plays) expect(failed).toBe("a video frame did not decode"); else expect(failed).toBeNull(); if (plays) expect(light).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1, 1].map(Boolean));
  });
  it("stops when cancelled", async () => {
    const stop = new AbortController(), page = fixturePage({ width: 64, height: 64, durationMs: 5000, ground: "#000", parts: [] }); let n = 0;
    await expect(captureFrames(page, { width: 64, height: 64, fps: 10 }, () => { if (++n === 3) stop.abort(); }, { signal: stop.signal })).rejects.toMatchObject({ reason: "cancelled" }); expect(n).toBe(3);
    const late = new AbortController(); await expect(withMotionPage(page, { width: 64, height: 64 }, { signal: late.signal }, async () => { late.abort(); return 1; })).rejects.toMatchObject({ reason: "cancelled" });
  });
  it("leaves no file, folder or browser behind when an export is stopped", async () => {
    const dir = work.path("stopped"), stop = new AbortController(); mkdirSync(dir); const run = exportMp4(fixturePage({ width: 64, height: 64, durationMs: 4000, ground: "#000", parts: [] }), { width: 64, height: 64, fps: 10, durationMs: 4000, out: `${dir}/a.mp4` }, { signal: stop.signal, onProgress: (p) => { if (p > 0.1) stop.abort(); } });
    await expect(run).rejects.toMatchObject({ reason: "cancelled" }); expect(readdirSync(dir)).toEqual([]);
    expect(children()).not.toMatch(/chrom|ffmpeg/i);
  });
  it("leaves nothing behind either when it is stopped while the MP4 is being made", async () => {
    // On a busy machine the encoder can be done before anyone looks. Then there was nothing to stop, and it is tried again.
    let seen = false;
    for (let n = 0; n < 5 && !seen; n++) {
      const dir = work.path(`encoding${n}`), stop = new AbortController(); mkdirSync(dir);
      const watch = setInterval(() => { if (!seen && readdirSync(dir, { recursive: true }).some((f) => String(f).endsWith("encoded.mp4")) && /ffmpeg/i.test(children())) { seen = true; stop.abort(); } }, 5);
      const run = exportMp4(fixturePage({ width: 1280, height: 720, durationMs: 3000, ground: "#000", parts: [] }), { width: 1280, height: 720, fps: 30, durationMs: 3000, out: `${dir}/a.mp4` }, { signal: stop.signal }).finally(() => clearInterval(watch));
      const end = await run.then(() => null, (e: unknown) => e); if (!seen) { expect(end).toBeNull(); continue; }
      expect(end).toMatchObject({ reason: "cancelled" }); expect(readdirSync(dir)).toEqual([]);
    }
    expect(seen).toBe(true); expect(children()).not.toMatch(/chrom|ffmpeg/i);
  });
  it("exports into a folder with a percent sign in its name", async () => { const dir = work.path("100%d done"); mkdirSync(dir); const out = await exportMp4(fixturePage({ width: 64, height: 64, durationMs: 300, ground: "#246", parts: [] }), { width: 64, height: 64, fps: 10, out: `${dir}/a.mp4` }); expect(out.frames).toBe(3); expect(readdirSync(dir)).toEqual(["a.mp4"]); });
  it("refuses a page that claims a very long run before it lists any frame", async () => { const t0 = Date.now(); await expect(captureFrames(fixturePage({ width: 64, height: 64, durationMs: 1e15, ground: "#000", parts: [] }), { width: 64, height: 64, fps: 60 }, () => undefined)).rejects.toMatchObject({ reason: "bad_input" }); expect(Date.now() - t0).toBeLessThan(20_000); });
  it("answers a byte range past the end of a file with 416, and one inside it with its bytes", async () => {
    const all = new Uint8Array(20).map((_, i) => i), html = `<script>window.__motion={durationMs:1,only(){},seek(){},ready:async()=>{const ask=(r)=>fetch("a.bin",{headers:{range:"bytes="+r}});const a=await ask("50-"),b=await ask("2-3"),v=new Uint8Array(await b.arrayBuffer());window.__motion.durationMs=a.status*1000+v.length*100+v[0]*10+v[1]}}</script>`;
    // The file is a view into a larger buffer, as a pooled read gives.
    expect(await withMotionPage({ html, files: { "a.bin": { bytes: all.subarray(5, 15), type: "application/octet-stream" } } }, { width: 64, height: 64 }, {}, async (m) => m.durationMs)).toBe(416_000 + 200 + 70 + 8);
  });
});
