import { writeFile } from "node:fs/promises";
import type { ClipOverlay } from "@stash/schema";
import { launchChromium, resolveChromium } from "../export/chromium";
import { CAPTION_FALLBACK, CAPTION_LINE_HEIGHT, CAPTION_WEIGHT, CAPTION_WIDTH, captionAlign, captionPadding, captionShadow } from "./caption";
import { ClipUnavailableError, ToolRunError } from "./run";

export interface OverlayFont { bytes: Buffer; format: "woff2" | "woff" | "truetype" | "opentype"; }
interface OverlayPage {
  route(pattern: string, handler: (route: { request(): { url(): string }; abort(reason?: string): Promise<void>; continue(): Promise<void> }) => Promise<void> | void): Promise<void>;
  setContent(html: string, opts: { timeout: number; waitUntil: "load" }): Promise<void>;
  screenshot(opts: { type: "png"; omitBackground: boolean; fullPage: boolean; timeout: number }): Promise<Buffer>;
}
interface OverlayBrowser { newPage(opts: { viewport: { width: number; height: number }; deviceScaleFactor: number; javaScriptEnabled: boolean }): Promise<OverlayPage>; close(): Promise<void>; }
export type OverlayLaunch = (opts: { executablePath: string; timeout: number }) => Promise<OverlayBrowser>;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function overlayHtml(o: Pick<ClipOverlay, "text" | "fontSize" | "color" | "position">, size: { width: number; height: number }, font?: OverlayFont): string {
  const face = font
    ? `@font-face{font-family:"ClipFont";src:url(data:font/${font.format === "truetype" ? "ttf" : font.format === "opentype" ? "otf" : font.format};base64,${font.bytes.toString("base64")}) format("${font.format}");font-display:block}`
    : "";
  const family = font ? `"ClipFont", ${CAPTION_FALLBACK}` : CAPTION_FALLBACK;
  return `<!doctype html><html><head><meta charset="utf-8"><style>${face}
html,body{margin:0;width:${size.width}px;height:${size.height}px;background:transparent;overflow:hidden}
body{display:flex;flex-direction:column;justify-content:${captionAlign(o.position)};align-items:center;box-sizing:border-box;padding:${captionPadding(size)}px}
p{margin:0;max-width:${CAPTION_WIDTH};text-align:center;font-family:${family};font-size:${o.fontSize}px;line-height:${CAPTION_LINE_HEIGHT};font-weight:${CAPTION_WEIGHT};color:${o.color};
white-space:pre-wrap;overflow-wrap:anywhere;text-shadow:${captionShadow((n) => `${n}px`)}}
</style></head><body><p>${esc(o.text)}</p></body></html>`;
}

export async function rasterOverlays(
  overlays: readonly ClipOverlay[], size: { width: number; height: number }, paths: readonly string[], fonts: ReadonlyMap<string, OverlayFont>,
  deps: { launch?: OverlayLaunch; executablePath?: string | null; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  if (!overlays.length) return;
  const executablePath = deps.executablePath === undefined ? resolveChromium() : deps.executablePath;
  if (!executablePath) throw new ClipUnavailableError("headless Chromium is not installed, so text overlays cannot be drawn");
  const timeout = deps.timeoutMs ?? 20_000, deadline = Date.now() + timeout;
  const stop = () => new ToolRunError("overlay rendering was cancelled", "aborted", "");
  let browser: OverlayBrowser | undefined;
  const onAbort = () => void browser?.close().catch(() => undefined);
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (deps.signal?.aborted) throw stop();
    browser = await (deps.launch ?? launchChromium<OverlayBrowser>)({ executablePath, timeout });
    if (deps.signal?.aborted) throw stop();
    const page = await browser.newPage({ viewport: size, deviceScaleFactor: 1, javaScriptEnabled: false });
    await page.route("**/*", (route) => (route.request().url().startsWith("data:") ? route.continue() : route.abort("blockedbyclient")));
    for (let i = 0; i < overlays.length; i++) {
      if (deps.signal?.aborted) throw stop();
      const left = deadline - Date.now();
      if (left <= 0) throw new ToolRunError("overlay rendering took too long", "timeout", "");
      const o = overlays[i]!;
      await page.setContent(overlayHtml(o, size, o.fontItemId ? fonts.get(o.fontItemId) : undefined), { timeout: left, waitUntil: "load" });
      await writeFile(paths[i]!, await page.screenshot({ type: "png", omitBackground: true, fullPage: false, timeout: left }));
    }
  } catch (e) {
    if (deps.signal?.aborted && !(e instanceof ToolRunError)) throw stop();
    throw e;
  } finally {
    deps.signal?.removeEventListener("abort", onAbort);
    await browser?.close().catch(() => undefined);
  }
}
