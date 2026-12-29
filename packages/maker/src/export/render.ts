import { EXPORT_LIMITS } from "@stash/schema";
import { launchChromium, resolveChromium } from "./chromium";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const MAX_REDIRECT_HOPS = 5;

export function isAllowedExportUrl(raw: string, origin?: string): boolean {
  if (raw === "about:blank") return true;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol === "data:" || url.protocol === "blob:") return true;
  return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname) && (origin === undefined || url.origin === origin);
}

export interface GuardRoute {
  request(): { url(): string }; abort(reason?: string): Promise<void>; continue(): Promise<void>;
  fetch?(opts: { url?: string; maxRedirects?: number }): Promise<{ status(): number; headers(): Record<string, string> }>; fulfill?(opts: { response: unknown }): Promise<void>;
}
export async function guardRoute(route: GuardRoute, origin: string | undefined, blocked: string[]): Promise<boolean> {
  const deny = async (u: string) => { blocked.push(u.slice(0, 200)); await route.abort("blockedbyclient"); return false; };
  let url = route.request().url();
  if (!isAllowedExportUrl(url, origin)) return deny(url);
  if (!route.fetch || !route.fulfill) { await route.continue(); return true; }
  let res = await route.fetch({ url, maxRedirects: 0 });
  for (let hop = 0; res.status() >= 300 && res.status() < 400; hop++) {
    const location = res.headers()["location"];
    if (!location) break;
    let next: string;
    try { next = new URL(location, url).toString(); } catch { return deny(location); }
    if (hop >= MAX_REDIRECT_HOPS || !isAllowedExportUrl(next, origin)) return deny(next);
    url = next; res = await route.fetch({ url, maxRedirects: 0 });
  }
  await route.fulfill({ response: res });
  return true;
}

export type ExportFormat = "png" | "jpg" | "pdf";
export type RouteLike = GuardRoute;
export interface PageLike {
  route(pattern: string, handler: (route: RouteLike) => Promise<void> | void): Promise<void>; goto(url: string, opts: { timeout: number; waitUntil: "load" | "networkidle" }): Promise<unknown>;
  evaluate?<T>(fn: (arg: T) => void, arg: T): Promise<unknown>; emulateMedia?(opts: { reducedMotion: "reduce" | null }): Promise<void>; screenshot(opts: { type: "png" | "jpeg"; quality?: number; fullPage: boolean; timeout: number }): Promise<Buffer>; pdf(opts: { width: string; height: string; printBackground: boolean }): Promise<Buffer>;
}
export interface BrowserLike { newPage(opts: { viewport: { width: number; height: number }; deviceScaleFactor: number; javaScriptEnabled: boolean }): Promise<PageLike>; close(): Promise<void>; }
export type Launch = (opts: { executablePath: string; timeout: number }) => Promise<BrowserLike>;
type ExportLimits = { timeoutMs: number; loadTimeoutMs: number; maxEdgePx: number; maxBytes: number; concurrency: number };
export class ExportUnavailableError extends Error {}
export class ExportBusyError extends Error {}
export class ExportLimitError extends Error {}
export type RenderRequest = { url: string; width: number; height: number; format: ExportFormat; scale?: number; quality?: number; javaScript?: boolean; requireLoadedAssets?: boolean; settleVideo?: boolean; positionSite?: (page: PageLike) => Promise<void> };
export type RenderResult = { bytes: Buffer; contentType: string; blocked: string[] };

let running = 0;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new ExportLimitError(`export took longer than ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}
export async function renderPage(req: RenderRequest, deps: { launch?: Launch; executablePath?: string | null; limits?: ExportLimits; signal?: AbortSignal } = {}): Promise<RenderResult> {
  const limits = deps.limits ?? EXPORT_LIMITS, scale = req.scale ?? 1;
  if (!/^https?:/.test(req.url) || !isAllowedExportUrl(req.url)) throw new ExportLimitError("export url must be loopback http(s)");
  if (![req.width, req.height, scale].every(Number.isFinite) || scale <= 0 || req.width < 1 || req.height < 1 || req.width * scale > limits.maxEdgePx || req.height * scale > limits.maxEdgePx)
    throw new ExportLimitError(`export edge must be 1..${limits.maxEdgePx}px`);
  const executablePath = deps.executablePath === undefined ? resolveChromium() : deps.executablePath;
  if (!executablePath) throw new ExportUnavailableError("headless Chromium is not installed (set STASH_CHROMIUM_PATH)");
  if (deps.signal?.aborted) throw new ExportLimitError("export cancelled");
  if (running >= limits.concurrency) throw new ExportBusyError("too many exports running");
  running++;
  const blocked: string[] = [], origin = new URL(req.url).origin;
  let browser: BrowserLike | undefined, timedOut = false, onAbort: (() => void) | undefined;
  const work = (async () => {
    browser = await (deps.launch ?? launchChromium<BrowserLike>)({ executablePath, timeout: limits.loadTimeoutMs });
    if (timedOut) throw new ExportLimitError("export timed out");
    const page = await browser.newPage({ viewport: { width: req.width, height: req.height }, deviceScaleFactor: scale, javaScriptEnabled: req.javaScript ?? false });
    await page.route("**/*", async (route) => { await guardRoute(route, origin, blocked); });
    const res = (await page.goto(req.url, { timeout: limits.loadTimeoutMs, waitUntil: "load" })) as { status?: () => number } | null;
    const status = typeof res?.status === "function" ? res.status() : 200;
    if (status >= 400) throw new ExportLimitError(`the export page answered HTTP ${status}`);
    if (req.requireLoadedAssets) {
      const loaded = await page.evaluate?.(async () => {
        const { document } = globalThis as unknown as { document: { fonts: Iterable<{ status: string }> & { ready: Promise<unknown> }; images: Iterable<{ complete: boolean; naturalWidth: number }>; querySelectorAll(tag: "video"): Iterable<{ error: unknown; readyState: number; videoWidth: number }> } };
        await document.fonts.ready;
        return Array.from(document.fonts).every((f) => f.status !== "error") && Array.from(document.images).every((i) => i.complete && i.naturalWidth > 0) && Array.from(document.querySelectorAll("video")).every((v) => !v.error && v.readyState >= 2 && v.videoWidth > 0);
      }, undefined);
      if (loaded !== true) throw new ExportLimitError("A required frame asset could not be loaded.");
    }
    if (req.positionSite) await req.positionSite(page);
    if (req.settleVideo) await page.screenshot({ type: "png", fullPage: false, timeout: limits.loadTimeoutMs });
    const bytes = req.format === "pdf"
      ? await page.pdf({ width: `${req.width}px`, height: `${req.height}px`, printBackground: true })
      : await page.screenshot({ type: req.format === "jpg" ? "jpeg" : "png", quality: req.format === "jpg" ? (req.quality ?? 90) : undefined, fullPage: false, timeout: limits.loadTimeoutMs });
    if (bytes.byteLength > limits.maxBytes) throw new ExportLimitError(`export over ${limits.maxBytes} bytes`);
    return { bytes, contentType: req.format === "pdf" ? "application/pdf" : req.format === "jpg" ? "image/jpeg" : "image/png", blocked };
  })();
  const settled = work.catch(() => undefined).then(async () => { await browser?.close().catch(() => undefined); running--; });
  const cancelled = new Promise<never>((_, rej) => { onAbort = () => rej(new ExportLimitError("export cancelled")); deps.signal?.addEventListener("abort", onAbort, { once: true }); });
  cancelled.catch(() => undefined);
  try { return await Promise.race([withTimeout(work, limits.timeoutMs), cancelled]); }
  catch (e) { timedOut = true; await browser?.close().catch(() => undefined); throw e; }
  finally { if (onAbort) deps.signal?.removeEventListener("abort", onAbort); if (!timedOut) await settled; }
}
