import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OverlayLaunch } from "@stash/maker/clip";
import type { BrowserLike, Launch } from "@stash/maker/export";

export const FFMPEG = "/opt/homebrew/bin/ffmpeg";
export const FFPROBE = "/opt/homebrew/bin/ffprobe";
export const hasFfmpeg = existsSync(FFMPEG) && existsSync(FFPROBE);
const ff = (...a: string[]) => execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-y", ...a], { timeout: 30_000, killSignal: "SIGKILL" });

export function makeMedia(storeDir: string): { video: string; image: string } {
  mkdirSync(join(storeDir, "uploads"), { recursive: true });
  const [video, image] = ["uploads/u_00000000000000000000000000000c11.mp4", "uploads/u_00000000000000000000000000000c12.png"];
  if (hasFfmpeg) {
    ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=3", "-f", "lavfi", "-i", "sine=f=330:d=3", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(storeDir, video));
    ff("-f", "lavfi", "-i", "color=c=0x3e46ff:s=400x300", "-frames:v", "1", join(storeDir, image));
  } else { writeFileSync(join(storeDir, video), ""); writeFileSync(join(storeDir, image), ""); }
  return { video, image };
}
export function makeTestPng(dir: string, size = "64x36"): Buffer {
  const p = join(dir, `frame-${size}.png`);
  if (!existsSync(p)) ff("-f", "lavfi", "-i", `color=c=0x3e46ff:s=${size}`, "-frames:v", "1", p);
  return readFileSync(p);
}
export const fakeBrowser = (png: () => Buffer, hooks: { goto?: (url: string) => Promise<{ status(): number }>; evaluate?: (_fn: unknown, v: unknown) => Promise<void> } = {}): Launch =>
  async (): Promise<BrowserLike> => ({
    async newPage() { return { async route() {}, goto: hooks.goto ?? (async () => ({ status: () => 200 })), screenshot: async () => png(), ...(hooks.evaluate ? { evaluate: hooks.evaluate } : {}), pdf: async () => Buffer.alloc(0) }; },
    async close() {},
  });
export function probe(file: string): { durationS: number; width: number; height: number; codecs: string[] } {
  const out = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { timeout: 30_000, killSignal: "SIGKILL" }).toString()) as { format: { duration: string }; streams: { codec_name: string; width?: number; height?: number }[] };
  const v = out.streams.find((s) => s.width)!;
  return { durationS: Number(out.format.duration), width: v.width!, height: v.height!, codecs: out.streams.map((s) => s.codec_name) };
}
export const fakeOverlayLaunch = (dir: string): OverlayLaunch => async () => ({
  async newPage(opts) {
    return {
      async route() {}, async setContent() {},
      async screenshot() {
        const p = join(dir, `ov-${opts.viewport.width}x${opts.viewport.height}.png`);
        if (!existsSync(p)) ff("-f", "lavfi", "-i", `color=c=white@0.5:s=${opts.viewport.width}x${opts.viewport.height},format=rgba`, "-frames:v", "1", p);
        return readFileSync(p);
      },
    };
  },
  async close() {},
});
export const ctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
export const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Request =>
  new Request(`http://127.0.0.1:5348${path}`, { method, headers: body === undefined ? headers : { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
