import type { Browser, Page } from "playwright-core";
import { chromiumEnv, resolveChromium } from "../../export/chromium";

export type CaptureReason = "unavailable" | "bad_page" | "bad_input" | "cancelled" | "timeout" | "failed";
export class CaptureError extends Error { constructor(message: string, readonly reason: CaptureReason) { super(message); } }

/** What a page must put on `window.__motion`. `seek` may return a promise; `of` is the place of an interaction in the spec, shown at that time with the rest of the piece at rest. `only([])` hides every part, `only(null)` shows all. */
export interface MotionPage { ready(): Promise<void>; seek(ms: number, of?: number): void | Promise<void>; durationMs: number; only(partIds: string[] | null): void | Promise<void> }
export interface PageSource {
  html: string;
  /** Files the page asks for by relative path. Everything else is refused. */
  files?: Record<string, { bytes: Uint8Array; type: string }>;
  /** The page's own background colour, for a page whose `only` hides that too. Parts are then looked at on it, or on a contrasting one where they lie on another part. */
  ground?: string;
  /** From this time on, every later one is drawn as this one. */
  holdMs?: number;
}
export interface CaptureOptions { signal?: AbortSignal; executablePath?: string | null; timeoutMs?: number; launch?: (args: string[], executablePath: string) => Promise<Browser> }

/** Where a page opened here lives. Its files are served from the same place. */
export const PAGE_ORIGIN = "http://motion.invalid";
const ORIGIN = PAGE_ORIGIN, LOAD_MS = 30_000;
/** Only this capture path uses these. The shared launcher is left as it is. */
export const CAPTURE_ARGS = [
  "--disable-gpu", "--disable-extensions", "--no-first-run", "--disable-background-networking", "--disable-sync",
  "--font-render-hinting=none", "--disable-lcd-text", "--force-color-profile=srgb", "--force-device-scale-factor=1",
  "--host-resolver-rules=MAP * ~NOTFOUND", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  // A picture is taken as soon as it is drawn. Otherwise each one waits for two ticks of a 60 Hz clock.
  "--disable-frame-rate-limit", "--disable-gpu-vsync",
];
const POLICY = `default-src ${ORIGIN} data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src ${ORIGIN} data: blob:; form-action 'none'; object-src 'none'`;
const defaultLaunch = async (args: string[], executablePath: string) => (await import("playwright-core")).chromium.launch({ executablePath, timeout: LOAD_MS, headless: true, chromiumSandbox: true, env: chromiumEnv(), args });

export interface OpenMotion {
  durationMs: number;
  /** Requests that were refused, shortened. */
  blocked: string[];
  seek(ms: number, of?: number): Promise<void>;
  only(ids: string[] | null): Promise<void>;
  /** Draws the parts without their shadows, on this colour wherever `only` has hidden the page's own background. For reading boxes: the box of a thing does not take in its shadow. */
  bare(ground: string): Promise<void>;
  /** A lossless PNG. With `scale` it is that much smaller. */
  shot(scale?: number): Promise<Buffer>;
  /** Layout boxes in px of the `data-part` elements that show now: the element's own, and that of what is in it. Quick, but a line of text has the height of its line, not of its ink. */
  rects(): Promise<Record<string, { own: PxRect; content: PxRect; /** False while it is in place but fully see-through. */ shown: boolean }>>;
  /** What each `data-part` element adds by itself: its own transform, size and opacity, without those of what it lies in, and never its colours. */
  poses(): Promise<Record<string, Pose>>;
}
export interface Pose {
  /** As in CSS: a, b, c, d, e, f. */
  matrix: [number, number, number, number, number, number]; /** Size in px before the transform, and the point it turns and grows about as shares of it. */ w: number; h: number; originX: number; originY: number;
  opacity: number; /** False while it is switched off. */ placed: boolean; /** Placed, and neither it nor anything around it is fully see-through. */ seen: boolean;
}
export type PxRect = [x: number, y: number, w: number, h: number];
interface Rect { x: number; y: number; width: number; height: number }
interface El { dataset: { part?: string }; getBoundingClientRect(): Rect; checkVisibility(o: object): boolean }
type Win = { __motion?: MotionPage; document: { documentElement: { style: { background: string } }; adoptedStyleSheets: unknown[]; createRange(): { selectNodeContents(e: El): void; getBoundingClientRect(): Rect }; fonts: Iterable<{ status: string }> & { ready: Promise<unknown> }; images: Iterable<{ complete: boolean; naturalWidth: number; decode(): Promise<void> }>; querySelectorAll(tag: "[data-part]"): Iterable<El>; querySelectorAll(tag: "video"): Iterable<{ error: unknown; readyState: number; seeking: boolean; videoWidth: number; addEventListener(n: string, f: () => void, o: { once: boolean }): void }> }; requestAnimationFrame(f: () => void): void };

/** Runs in the page. Resolves once everything on it is drawn, or names what is not. */
const settle = async (): Promise<string | null> => {
  const w = globalThis as unknown as Win;
  await w.document.fonts.ready;
  for (const f of w.document.fonts) if (f.status === "error") return "a font did not load";
  for (const i of w.document.images) { try { await i.decode(); } catch { return "an image did not load"; } if (!i.naturalWidth) return "an image did not load"; }
  for (const v of w.document.querySelectorAll("video")) {
    const until = Date.now() + 10_000;
    while (!v.error && (v.seeking || v.readyState < 2) && Date.now() < until) await new Promise((r) => setTimeout(r, 4));
    if (v.error || v.seeking || v.readyState < 2 || !v.videoWidth) return "a video frame did not decode";
  }
  await new Promise<void>((r) => w.requestAnimationFrame(() => r()));
  return null;
};

/** Opens a page that follows the contract, with no network at all, and closes it when `use` ends, fails or is cancelled. */
export const withMotionPage = <T>(source: PageSource, size: { width: number; height: number }, opts: CaptureOptions, use: (m: OpenMotion) => Promise<T>): Promise<T> => withMotionPages(source, size, 1, opts, ([m]) => use(m!));
/** The same page opened several times in one browser, so that work on it can be shared out. */
export async function withMotionPages<T>(source: PageSource, size: { width: number; height: number }, count: number, opts: CaptureOptions, use: (all: OpenMotion[]) => Promise<T>): Promise<T> {
  if (![size.width, size.height].every((n) => Number.isInteger(n) && n >= 2 && n <= 4096)) throw new CaptureError("the frame size must be 2 to 4096 px", "bad_input");
  const executablePath = opts.executablePath === undefined ? resolveChromium() : opts.executablePath;
  if (!executablePath) throw new CaptureError("headless Chromium is not installed (set STASH_CHROMIUM_PATH)", "unavailable");
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? 600_000), stop = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline, blocked: string[] = [];
  let browser: Browser | undefined, closing: Promise<void> | undefined;
  // One close for everyone: a second call returns at once while the first is still ending the browser.
  const close = () => (closing ??= browser?.close().catch(() => undefined));
  const stopped = () => { if (opts.signal?.aborted) throw new CaptureError("capture cancelled", "cancelled"); if (deadline.aborted) throw new CaptureError("the capture ran out of time", "timeout"); };
  stop.addEventListener("abort", close, { once: true });
  try {
    stopped();
    browser = await (opts.launch ?? defaultLaunch)(CAPTURE_ARGS, executablePath);
    stopped();
    const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, javaScriptEnabled: true, serviceWorkers: "block", acceptDownloads: false });
    const refuse = (url: string) => { if (blocked.length < 100) blocked.push(url.slice(0, 200)); };
    await context.routeWebSocket(/.*/, (ws) => { refuse(ws.url()); void ws.close(); });
    await context.route("**/*", async (route) => {
      const url = route.request().url(), u = new URL(url);
      if (u.protocol === "data:" || u.protocol === "blob:") return route.continue();
      const path = decodeURIComponent(u.pathname).replace(/^\/+/, ""), headers = { "content-security-policy": POLICY, "accept-ranges": "bytes" };
      if (u.origin !== ORIGIN) { refuse(url); return route.abort("blockedbyclient"); }
      if (!path) return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", headers, body: source.html });
      const file = source.files && Object.hasOwn(source.files, path) ? source.files[path] : undefined;
      if (!file) { refuse(url); return route.abort("blockedbyclient"); }
      const body = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength), range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers()["range"] ?? "");
      if (!range) return route.fulfill({ status: 200, contentType: file.type, headers, body });
      const from = Number(range[1]), to = Math.min(body.length - 1, range[2] ? Number(range[2]) : Infinity);
      if (from >= body.length || to < from) return route.fulfill({ status: 416, headers: { ...headers, "content-range": `bytes */${body.length}` }, body: "" });
      return route.fulfill({ status: 206, contentType: file.type, headers: { ...headers, "content-range": `bytes ${from}-${to}/${body.length}` }, body: body.subarray(from, to + 1) });
    });
    const open = async (): Promise<OpenMotion> => {
    const page: Page = await context.newPage(); page.setDefaultTimeout(LOAD_MS);
    await page.goto(`${ORIGIN}/`, { waitUntil: "load", timeout: LOAD_MS });
    await page.waitForFunction(() => !!(globalThis as unknown as Win).__motion, undefined, { timeout: LOAD_MS }).catch(() => { stopped(); throw new CaptureError("the page does not expose window.__motion", "bad_page"); });
    const durationMs = await page.evaluate(async () => { const m = (globalThis as unknown as Win).__motion!; await m.ready(); return m.durationMs; });
    if (!Number.isFinite(durationMs) || durationMs <= 0) throw new CaptureError("the page gives no usable duration", "bad_page");
    const settled = async () => { const problem = await page.evaluate(settle); if (problem) throw new CaptureError(problem, "bad_page"); };
    await settled();
    const cdp = await context.newCDPSession(page);
    return {
      durationMs, blocked,
      async seek(ms, of) { stopped(); await page.evaluate(async ([t, n]) => { await (globalThis as unknown as Win).__motion!.seek(t, n); }, [Math.min(ms, source.holdMs ?? Infinity), of] as const); await settled(); },
      async only(ids) { stopped(); await page.evaluate(async (v) => { await (globalThis as unknown as Win).__motion!.only(v); }, ids); },
      async bare(ground) {
        stopped(); await page.evaluate((v) => {
          const w = globalThis as unknown as Win & { CSSStyleSheet: new () => { replaceSync(css: string): void } }; w.document.documentElement.style.background = v;
          if (!w.document.adoptedStyleSheets.length) { const s = new w.CSSStyleSheet(); s.replaceSync("*,*::before,*::after{box-shadow:none!important;text-shadow:none!important}"); w.document.adoptedStyleSheets = [s]; }
        }, ground);
      },
      // `only` shows and hides what `seek` has already waited for, and taking the picture draws the page first.
      async shot(scale = 1) { stopped(); return Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, ...(scale === 1 ? {} : { clip: { x: 0, y: 0, ...size, scale } }) })).data, "base64"); },
      rects: () => page.evaluate(() => {
        const d = (globalThis as unknown as Win).document, range = d.createRange(), out: Record<string, { own: PxRect; content: PxRect; shown: boolean }> = {};
        for (const e of d.querySelectorAll("[data-part]")) { if (!e.checkVisibility({ visibilityProperty: true })) continue; range.selectNodeContents(e); const a = e.getBoundingClientRect(), b = range.getBoundingClientRect(); out[e.dataset.part ?? ""] = { own: [a.x, a.y, a.width, a.height], content: [b.x, b.y, b.width, b.height], shown: e.checkVisibility({ opacityProperty: true }) }; }
        return out;
      }),
      poses: () => page.evaluate(() => {
        const w = globalThis as unknown as Win & { getComputedStyle(e: El): { transform: string; transformOrigin: string; width: string; height: string; opacity: string }; DOMMatrixReadOnly: new (v?: string) => { m11: number; m12: number; m21: number; m22: number; m41: number; m42: number } }, out: Record<string, Pose> = {};
        for (const e of w.document.querySelectorAll("[data-part]")) {
          const s = w.getComputedStyle(e), m = new w.DOMMatrixReadOnly(s.transform === "none" ? undefined : s.transform), width = parseFloat(s.width) || 0, height = parseFloat(s.height) || 0, [x, y] = s.transformOrigin.split(" ").map(parseFloat);
          out[e.dataset.part ?? ""] = { matrix: [m.m11, m.m12, m.m21, m.m22, m.m41, m.m42], w: width, h: height, originX: width ? (x ?? 0) / width : 0.5, originY: height ? (y ?? 0) / height : 0.5, opacity: Number(s.opacity), placed: e.checkVisibility({ visibilityProperty: true }), seen: e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) };
        }
        return out;
      }),
    };
    };
    const made = await use(await Promise.all(Array.from({ length: count }, open)));
    // Cancelled during the last step is still cancelled.
    stopped(); return made;
  } catch (e) {
    stopped();
    throw e instanceof CaptureError ? e : new CaptureError(e instanceof Error ? e.message : "capture failed", "failed");
  } finally {
    stop.removeEventListener("abort", close);
    await close();
  }
}

/** Frames in a length of time, to the nearest whole frame. */
export const frameCount = (durationMs: number, fps: number) => Math.max(1, Math.round((durationMs * fps) / 1000));
/** Frame times in whole ms, rounded down, so a frame never shows a moment after its own time. */
export const frameTimes = (durationMs: number, fps: number): number[] => Array.from({ length: frameCount(durationMs, fps) }, (_, i) => Math.floor((i * 1000) / fps + 1e-6));
