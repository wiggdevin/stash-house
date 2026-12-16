/**
 * Render one loopback page to PNG, JPG or PDF in headless Chromium (owner: integrator core; Maker-B calls it).
 * Containment: every non-loopback request is aborted (guard.ts); scripts are off unless asked; one browser per job,
 * closed in `finally`. Caps: EXPORT_LIMITS (edge, bytes, timeouts, concurrency).
 * Tests inject a fake `launch`; production uses playwright-core with the resolved executable (never a download).
 */
import { EXPORT_LIMITS } from "@stash/schema";
import { chromiumEnv, resolveChromium } from "./chromium";
import { guardRoute, isAllowedExportUrl, type GuardRoute } from "./guard";

export type ExportFormat = "png" | "jpg" | "pdf";

export type RouteLike = GuardRoute;
export interface PageLike {
  route(
    pattern: string,
    handler: (route: RouteLike) => Promise<void> | void,
  ): Promise<void>;
  goto(
    url: string,
    opts: { timeout: number; waitUntil: "load" | "networkidle" },
  ): Promise<unknown>;
  evaluate?<T>(fn: (arg: T) => void, arg: T): Promise<unknown>;
  screenshot(opts: {
    type: "png" | "jpeg";
    quality?: number;
    fullPage: boolean;
    timeout: number;
  }): Promise<Buffer>;
  pdf(opts: {
    width: string;
    height: string;
    printBackground: boolean;
  }): Promise<Buffer>;
}
export interface BrowserLike {
  newPage(opts: {
    viewport: { width: number; height: number };
    deviceScaleFactor: number;
    javaScriptEnabled: boolean;
  }): Promise<PageLike>;
  close(): Promise<void>;
}
export type Launch = (opts: {
  executablePath: string;
  timeout: number;
}) => Promise<BrowserLike>;
export type ExportLimits = {
  timeoutMs: number;
  loadTimeoutMs: number;
  maxEdgePx: number;
  maxBytes: number;
  concurrency: number;
};

/** No browser found: routes answer 503. */
export class ExportUnavailableError extends Error {}
/** Concurrency cap reached: routes answer 429. */
export class ExportBusyError extends Error {}
/** Bad url, edge, size or time: routes answer 400 (input) or 504 (time). */
export class ExportLimitError extends Error {}

export type RenderRequest = {
  /** Must be a loopback http(s) URL served by our own web app. */
  url: string;
  width: number;
  height: number;
  format: ExportFormat;
  scale?: number;
  quality?: number;
  /** Frames render with scripts off. Site exports leave the preview selection script out, so they need none either. */
  javaScript?: boolean;
  /** A review must never capture missing media or a fallback for a failed font. */
  requireLoadedAssets?: boolean;
  /**
   * The page has a paused <video>. A loaded one can still be unpainted at the first capture, and a page with scripts off
   * has no animation frame to wait for; a capture that is thrown away makes Chrome paint it.
   */
  settleVideo?: boolean;
  /** Trusted site review hook, after navigation and before the screenshot. */
  positionSite?: (page: PageLike) => Promise<void>;
};
export type RenderResult = {
  bytes: Buffer;
  contentType: string;
  blocked: string[];
};

let running = 0;

async function defaultLaunch(opts: {
  executablePath: string;
  timeout: number;
}): Promise<BrowserLike> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    executablePath: opts.executablePath,
    timeout: opts.timeout,
    headless: true,
    chromiumSandbox: true,
    env: chromiumEnv(),
    args: [
      "--disable-gpu",
      "--disable-extensions",
      "--no-first-run",
      "--disable-background-networking",
      "--disable-sync",
    ],
  });
  return browser as unknown as BrowserLike;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ExportLimitError(`export took longer than ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export async function renderPage(
  req: RenderRequest,
  deps: {
    launch?: Launch;
    executablePath?: string | null;
    limits?: ExportLimits;
    /** An abort closes the browser at once and fails the render ("export cancelled"). */
    signal?: AbortSignal;
  } = {},
): Promise<RenderResult> {
  const limits = deps.limits ?? EXPORT_LIMITS;
  const scale = req.scale ?? 1;
  if (!/^https?:/.test(req.url) || !isAllowedExportUrl(req.url))
    throw new ExportLimitError("export url must be loopback http(s)");
  const finite =
    [req.width, req.height, scale].every((n) => Number.isFinite(n)) &&
    scale > 0;
  if (
    !finite ||
    req.width < 1 ||
    req.height < 1 ||
    req.width * scale > limits.maxEdgePx ||
    req.height * scale > limits.maxEdgePx
  ) {
    throw new ExportLimitError(`export edge must be 1..${limits.maxEdgePx}px`);
  }
  const executablePath =
    deps.executablePath === undefined ? resolveChromium() : deps.executablePath;
  if (!executablePath)
    throw new ExportUnavailableError(
      "headless Chromium is not installed (set STASH_CHROMIUM_PATH)",
    );
  if (deps.signal?.aborted) throw new ExportLimitError("export cancelled");
  if (running >= limits.concurrency)
    throw new ExportBusyError("too many exports running");
  running++;
  const blocked: string[] = [];
  const origin = new URL(req.url).origin;
  let browser: BrowserLike | undefined;
  let timedOut = false;
  const work = (async () => {
    browser = await (deps.launch ?? defaultLaunch)({
      executablePath,
      timeout: limits.loadTimeoutMs,
    });
    if (timedOut) throw new ExportLimitError("export timed out");
    const page = await browser.newPage({
      viewport: { width: req.width, height: req.height },
      deviceScaleFactor: scale,
      javaScriptEnabled: req.javaScript ?? false,
    });
    await page.route("**/*", async (route) => {
      await guardRoute(route, origin, blocked);
    });
    const res = (await page.goto(req.url, {
      timeout: limits.loadTimeoutMs,
      waitUntil: "load",
    })) as { status?: () => number } | null;
    const status = typeof res?.status === "function" ? res.status() : 200;
    if (status >= 400)
      throw new ExportLimitError(`the export page answered HTTP ${status}`);
    if (req.requireLoadedAssets) {
      // Browser-side inspection through Playwright. Scripts in the page itself stay disabled.
      const loaded = await page.evaluate?.(async () => {
        const { document } = globalThis as unknown as { document: {
          fonts: Iterable<{ status: string }> & { ready: Promise<unknown> };
          images: Iterable<{ complete: boolean; naturalWidth: number }>;
          querySelectorAll(tag: "video"): Iterable<{ error: unknown; readyState: number; videoWidth: number }>;
        } };
        await document.fonts.ready;
        return Array.from(document.fonts).every(face => face.status !== "error")
          && Array.from(document.images).every(image => image.complete && image.naturalWidth > 0)
          && Array.from(document.querySelectorAll("video")).every(video => !video.error && video.readyState >= 2 && video.videoWidth > 0);
      }, undefined);
      if (loaded !== true) throw new ExportLimitError("A required frame asset could not be loaded.");
    }
    if (req.positionSite) await req.positionSite(page);
    if (req.settleVideo) await page.screenshot({ type: "png", fullPage: false, timeout: limits.loadTimeoutMs });
    const bytes =
      req.format === "pdf"
        ? await page.pdf({
            width: `${req.width}px`,
            height: `${req.height}px`,
            printBackground: true,
          })
        : await page.screenshot({
            type: req.format === "jpg" ? "jpeg" : "png",
            quality: req.format === "jpg" ? (req.quality ?? 90) : undefined,
            fullPage: false,
            timeout: limits.loadTimeoutMs,
          });
    if (bytes.byteLength > limits.maxBytes)
      throw new ExportLimitError(`export over ${limits.maxBytes} bytes`);
    const contentType =
      req.format === "pdf"
        ? "application/pdf"
        : req.format === "jpg"
          ? "image/jpeg"
          : "image/png";
    return { bytes, contentType, blocked };
  })();
  // The slot is released and Chromium closed only once the work itself settles, even after a timeout answered
  // first, so a late launch cannot leave a browser running outside the concurrency cap (audit 2026-12-09).
  const settled = work
    .catch(() => undefined)
    .then(async () => {
      await (browser as BrowserLike | undefined)
        ?.close()
        .catch(() => undefined);
      running--;
    });
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new ExportLimitError("export cancelled"));
    deps.signal?.addEventListener("abort", onAbort, { once: true });
  });
  cancelled.catch(() => undefined);
  try {
    return await Promise.race([withTimeout(work, limits.timeoutMs), cancelled]);
  } catch (e) {
    timedOut = true;
    await (browser as BrowserLike | undefined)?.close().catch(() => undefined);
    throw e;
  } finally {
    if (onAbort) deps.signal?.removeEventListener("abort", onAbort);
    if (!timedOut) await settled;
  }
}
