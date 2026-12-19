import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MOTION_LIMITS } from "@stash/schema";
import { guardRoute, isAllowedExportUrl, launchChromium, resolveChromium, type BrowserLike, type Launch } from "../export";

export const MOTION_FRAME_CAP = 450;
const MOTION_SCRATCH_MAX_BYTES = 2 * 1024 ** 3;
const FRAME_LOAD_TIMEOUT_MS = 30_000;

export class MotionRenderError extends Error {}
export class MotionUnavailableError extends Error {}

export const frameCount = (durationS: number, fps: number): number => Math.max(1, Math.round(durationS * fps));
export const frameFile = (i: number) => `${String(i + 1).padStart(5, "0")}.png`;

export function framePage(origin: string, canvasId: string, frameId: string, t: number, snapshot?: string): string {
  const url = new URL(`/export/frame/${encodeURIComponent(canvasId)}/${encodeURIComponent(frameId)}`, origin);
  url.searchParams.set("t", String(Math.round(t * 1000) / 1000));
  if (snapshot) url.searchParams.set("snap", snapshot);
  return url.toString();
}

export type SamplePose = { id: string; css: Record<string, string | number> };
declare const document: { querySelectorAll(selector: string): { forEach(fn: (node: { dataset: { pose?: string }; style: { setProperty(p: string, v: string): void } }) => void): void } };

interface SequenceInput {
  origin: string; canvasId: string; frameId: string; snapshot?: string; poses?: (t: number) => SamplePose[];
  width: number; height: number; fps: number; frames: number; dir: string; deadline: number; signal?: AbortSignal; onFrame?: (written: number) => void;
}
export interface SequenceDeps { launch?: Launch; executablePath?: string | null; maxScratchBytes?: number; }

export async function renderSequence(input: SequenceInput, deps: SequenceDeps = {}): Promise<{ frames: number; blocked: string[] }> {
  const { width, height, fps, frames } = input;
  if (!(MOTION_LIMITS.fps as readonly number[]).includes(fps)) throw new MotionRenderError(`fps must be ${MOTION_LIMITS.fps.join(" or ")}`);
  if (!Number.isInteger(frames) || frames < 1 || frames > MOTION_FRAME_CAP) throw new MotionRenderError(`a motion render is 1 to ${MOTION_FRAME_CAP} frames`);
  if (![width, height].every((n) => Number.isInteger(n) && n >= 2 && n <= 4096)) throw new MotionRenderError("frame size must be 2 to 4096 px");
  if (!isAllowedExportUrl(framePage(input.origin, input.canvasId, input.frameId, 0, input.snapshot))) throw new MotionRenderError("the frame page must be loopback http(s)");
  const executablePath = deps.executablePath === undefined ? resolveChromium() : deps.executablePath;
  if (!executablePath) throw new MotionUnavailableError("headless Chromium is not installed (set STASH_CHROMIUM_PATH)");

  const left = () => {
    if (input.signal?.aborted) throw new MotionRenderError("render cancelled");
    const ms = input.deadline - Date.now();
    if (ms <= 0) throw new MotionRenderError("the render ran out of time");
    return ms;
  };
  const blocked: string[] = [], origin = new URL(input.origin).origin;
  const scratchCap = Math.min(deps.maxScratchBytes ?? MOTION_SCRATCH_MAX_BYTES, MOTION_SCRATCH_MAX_BYTES);
  let scratch = 0, browser: BrowserLike | undefined;
  const onAbort = () => void browser?.close().catch(() => undefined);
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    browser = await (deps.launch ?? launchChromium<BrowserLike>)({ executablePath, timeout: Math.min(FRAME_LOAD_TIMEOUT_MS, left()) });
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, javaScriptEnabled: false });
    await page.route("**/*", async (route) => { await guardRoute(route, origin, blocked); });
    for (let i = 0; i < frames; i++) {
      const t = Math.round((i / fps) * 1000) / 1000;
      if (i === 0 || !input.poses) {
        const res = (await page.goto(framePage(input.origin, input.canvasId, input.frameId, t, input.snapshot), { timeout: Math.min(FRAME_LOAD_TIMEOUT_MS, left()), waitUntil: "load" })) as { status?: () => number } | null;
        const status = typeof res?.status === "function" ? res.status() : 200;
        if (status >= 400) throw new MotionRenderError(`frame ${i + 1} of ${frames}: the frame page answered HTTP ${status}`);
      } else {
        left();
        const poses = input.poses(t);
        if (poses.length) {
          if (!page.evaluate) throw new MotionRenderError("the browser cannot apply motion poses");
          await page.evaluate((samples) => {
            const byId = new Map(samples.map(({ id, css }) => [id, css]));
            document.querySelectorAll("[data-pose]").forEach((node) => {
              const css = byId.get(node.dataset.pose ?? "");
              if (css) for (const [p, v] of Object.entries(css)) node.style.setProperty(p, String(v));
            });
          }, poses);
        }
      }
      const png = await page.screenshot({ type: "png", fullPage: false, timeout: Math.min(FRAME_LOAD_TIMEOUT_MS, left()) });
      scratch += png.byteLength;
      if (scratch > scratchCap) throw new MotionRenderError(`the frame images passed ${Math.round(scratchCap / 1024 ** 2)} MB at frame ${i + 1} of ${frames}; use a smaller frame or a shorter animation`);
      await writeFile(join(input.dir, frameFile(i)), png);
      input.onFrame?.(i + 1);
    }
    return { frames, blocked };
  } catch (e) {
    if (input.signal?.aborted) throw new MotionRenderError("render cancelled");
    throw e instanceof MotionRenderError || e instanceof MotionUnavailableError ? e : new MotionRenderError(e instanceof Error ? e.message : "frame capture failed");
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    await browser?.close().catch(() => undefined);
  }
}
