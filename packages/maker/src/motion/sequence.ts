/**
 * Capture a motion frame as a PNG sequence (M2, make-types spec section 4): one headless Chromium, one page, the export
 * request guard and scripts off. The app loads the held frame once and sets each pose through the automation
 * context. Each sample is written as 00001.png… into a folder the caller owns.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MOTION_LIMITS } from "@stash/schema";
import { chromiumEnv, guardRoute, isAllowedExportUrl, resolveChromium, type BrowserLike, type Launch } from "../export";

/** Most frames one render captures: the longest motion frame at the highest fps. */
export const MOTION_FRAME_CAP = 450;
/** Most bytes of frame PNGs one render keeps on disk before the encode (3z W6): 450 frames of about 4.5 MB. */
export const MOTION_SCRATCH_MAX_BYTES = 2 * 1024 ** 3;
/** One page load plus its screenshot. */
export const FRAME_LOAD_TIMEOUT_MS = 30_000;

/** A sequence cannot be captured as asked (bad frame count, page error, out of time): routes answer 422. */
export class MotionRenderError extends Error {}
/** No Chromium: routes answer 503. */
export class MotionUnavailableError extends Error {}

/** How many frames a motion frame has, and the time of each: i / fps for i in 0..n-1 (the last is before durationS). */
export function frameCount(durationS: number, fps: number): number {
  return Math.max(1, Math.round(durationS * fps));
}

/**
 * The export page for one frame time; `t` rounded to the page's 3 decimals. `snapshot` names the frame copy the render
 * holds, so every frame of one render shows the same version of the frame.
 */
export function framePage(origin: string, canvasId: string, frameId: string, t: number, snapshot?: string): string {
  const url = new URL(`/export/frame/${encodeURIComponent(canvasId)}/${encodeURIComponent(frameId)}`, origin);
  url.searchParams.set("t", String(Math.round(t * 1000) / 1000));
  if (snapshot) url.searchParams.set("snap", snapshot);
  return url.toString();
}

/** 00001.png for frame index 0. */
export const frameFile = (i: number) => `${String(i + 1).padStart(5, "0")}.png`;

export type SamplePose = { id: string; css: Record<string, string | number> };

/** The DOM surface used by the callback that Chromium runs. */
declare const document: {
  querySelectorAll(selector: string): {
    forEach(fn: (node: { dataset: { pose?: string }; style: { setProperty(property: string, value: string): void } }) => void): void;
  };
};

export interface SequenceInput {
  /** This app's own loopback origin. */
  origin: string;
  canvasId: string;
  frameId: string;
  /** The frame copy held for this render (the frame page's `snap`); without it each frame reads the live canvas. */
  snapshot?: string;
  /** Pose samples from the same snapshot as the page. */
  poses?: (t: number) => SamplePose[];
  width: number;
  height: number;
  fps: number;
  frames: number;
  /** Existing folder for the PNGs; the caller removes it. */
  dir: string;
  /** Epoch ms: no frame starts after it. */
  deadline: number;
  signal?: AbortSignal;
  /** Frames written so far (1..frames). */
  onFrame?: (written: number) => void;
}

export interface SequenceDeps {
  launch?: Launch;
  executablePath?: string | null;
  /** Tests lower the scratch cap; never above MOTION_SCRATCH_MAX_BYTES. */
  maxScratchBytes?: number;
}

/** The same headless launch the export engine uses (export/render.ts): sandboxed, no GPU, no extensions, no sync. */
async function defaultLaunch(opts: { executablePath: string; timeout: number }): Promise<BrowserLike> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    executablePath: opts.executablePath,
    timeout: opts.timeout,
    headless: true,
    chromiumSandbox: true,
    env: chromiumEnv(),
    args: ["--disable-gpu", "--disable-extensions", "--no-first-run", "--disable-background-networking", "--disable-sync"],
  });
  return browser as unknown as BrowserLike;
}

export async function renderSequence(input: SequenceInput, deps: SequenceDeps = {}): Promise<{ frames: number; blocked: string[] }> {
  const { width, height, fps, frames } = input;
  if (!(MOTION_LIMITS.fps as readonly number[]).includes(fps)) throw new MotionRenderError(`fps must be ${MOTION_LIMITS.fps.join(" or ")}`);
  if (!Number.isInteger(frames) || frames < 1 || frames > MOTION_FRAME_CAP) throw new MotionRenderError(`a motion render is 1 to ${MOTION_FRAME_CAP} frames`);
  if (![width, height].every((n) => Number.isInteger(n) && n >= 2 && n <= 4096)) throw new MotionRenderError("frame size must be 2 to 4096 px");
  const first = framePage(input.origin, input.canvasId, input.frameId, 0, input.snapshot);
  if (!isAllowedExportUrl(first)) throw new MotionRenderError("the frame page must be loopback http(s)");
  const executablePath = deps.executablePath === undefined ? resolveChromium() : deps.executablePath;
  if (!executablePath) throw new MotionUnavailableError("headless Chromium is not installed (set STASH_CHROMIUM_PATH)");

  const left = () => {
    if (input.signal?.aborted) throw new MotionRenderError("render cancelled");
    const ms = input.deadline - Date.now();
    if (ms <= 0) throw new MotionRenderError("the render ran out of time");
    return ms;
  };
  const blocked: string[] = [];
  const origin = new URL(input.origin).origin;
  const scratchCap = Math.min(deps.maxScratchBytes ?? MOTION_SCRATCH_MAX_BYTES, MOTION_SCRATCH_MAX_BYTES);
  let scratch = 0;
  let browser: BrowserLike | undefined;
  // A cancel closes the browser at once, so a page load in flight fails instead of running to its timeout.
  const onAbort = () => void browser?.close().catch(() => undefined);
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    browser = await (deps.launch ?? defaultLaunch)({ executablePath, timeout: Math.min(FRAME_LOAD_TIMEOUT_MS, left()) });
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, javaScriptEnabled: false });
    await page.route("**/*", async (route) => {
      await guardRoute(route, origin, blocked);
    });
    for (let i = 0; i < frames; i++) {
      const t = Math.round((i / fps) * 1000) / 1000;
      if (i === 0 || !input.poses) {
        const timeout = Math.min(FRAME_LOAD_TIMEOUT_MS, left());
        const res = (await page.goto(framePage(input.origin, input.canvasId, input.frameId, t, input.snapshot), { timeout, waitUntil: "load" })) as { status?: () => number } | null;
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
              if (css) for (const [property, value] of Object.entries(css)) node.style.setProperty(property, String(value));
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
