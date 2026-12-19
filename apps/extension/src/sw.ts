import { ApiError, checkServer, Client, normalServerUrl, type SaveMeta, type SaveMethod, type SavedItem } from "./api";
import { cropRect, encodeUnder, maxDocHeight, planFrames, stitchPlan, waitBeforeCapture, type ENCODE_STEPS } from "./capture.ts";
import { cancelPick, captureStep, pickRegion, type PageMetrics } from "./capture-page.ts";
import {
  asHoverSave, asHoverSvg, validPickMessage, HOVER_ORIGINS, HOVER_SCRIPT_ID, type HoverDestination,
  PROTECTED_VIDEO, rasterSize, reconcile, setHover, sourcePage, STREAMED_VIDEO, svgRefusal, SVG_REFUSED, unwrapNext,
} from "./hover-logic.ts";
import { orderBoards } from "./board-menu.ts";
import { PanelScanJobs } from "./jobs";
import { Pairing, serialQueue } from "./pairing.ts";
import {
  accessMissing, accessMissingPending, assertServerAccess, hasServerAccess, onPairedServer, OWN_PAGE, PAIR_AGAIN,
  PAIRING_CHANGED, releaseServer, ServerAccessError, serverPattern, TAB_UNSEEN, unpairFirst, withRelease, type AccessDeps, type Release,
} from "./server-access.ts";
import { guardedGrab, guardedPick, tabGuard, tabWatch, type TabFacts, type TabGuard } from "./tab-guard.ts";
import { dropLine, type ScanVerdict } from "./scan-life.ts";
import { fromBase64, MEDIA_THUMB_MAX_BYTES, MEDIA_TIMEOUT_MS, MediaError, fallbackAllowed, lengthMatched, mediaMaxFor, mediaUrlAllowed, readMedia, type MediaKind } from "./media";
import { docAddress, fetchInPage, scanPage, scrollStep, svgToPng, type Candidate, type ScanResult } from "./scan";
import { rebuildSvg } from "./svg-rebuild";
import { imageSize, thumbDataUrl } from "./thumb";
import { checkVideoFile, type VideoFileVerdict } from "./video-file";

const DEFAULT_SERVER = "http://127.0.0.1:5340";
const VERSION = chrome.runtime.getManifest().version;
const scanJobs = new PanelScanJobs();

interface Stored {
  serverUrl?: string; token?: string; tokenId?: string; expiresAt?: string; tokenOrigin?: string;
  recentBoardIds?: string[]; defaultBoardId?: string | null; defaultBoardTitle?: string | null;
  pair?: { pairId: string; verifier: string; userCode: string; expiresAt: string; origin?: string };
  hover?: boolean;
}
const legacyOrigin = (s: Stored) => normalServerUrl(s.serverUrl ?? DEFAULT_SERVER) ?? undefined;
function bindOrigins(s: Stored): Stored {
  const out = { ...s };
  if (out.token && !out.tokenOrigin) out.tokenOrigin = legacyOrigin(s);
  if (out.pair && !out.pair.origin) out.pair = { ...out.pair, origin: legacyOrigin(s) };
  return out;
}
const load = async (): Promise<Stored> => bindOrigins((await chrome.storage.local.get(null)) as Stored);
function checkedOrigin(origin: string | undefined): string {
  if (!origin || normalServerUrl(origin) !== origin) throw new Error(PAIR_AGAIN);
  return origin;
}
const access: AccessDeps = {
  contains: (origins) => chrome.permissions.contains({ origins }),
  remove: (origins) => chrome.permissions.remove({ origins }),
};
async function bound(s?: Stored): Promise<{ origin: string; token: string; tokenId?: string }> {
  s ??= await load();
  if (!s.token) throw new ApiError(401, "Not paired");
  const origin = checkedOrigin(s.tokenOrigin);
  await assertServerAccess(origin, access, accessMissing);
  return { origin, token: s.token, tokenId: s.tokenId };
}
type Bound = Awaited<ReturnType<typeof bound>>;
const client = async () => { const b = await bound(); return new Client(b.origin, b.token); };
const samePairing = (s: Stored, at: Bound) => s.token === at.token && s.tokenId === at.tokenId && s.tokenOrigin === at.origin;
class PairingChanged extends Error {}
class DestinationChanged extends Error {
  constructor() { super("The destination changed. Check the new label and click again."); }
}
function checkDestination(s: Stored, shown: unknown): HoverDestination {
  if (!s.defaultBoardId && shown === null) return null;
  const board = shown as Partial<NonNullable<HoverDestination>> | null;
  if (!s.defaultBoardId || !s.defaultBoardTitle || board?.id !== s.defaultBoardId || board.title !== s.defaultBoardTitle) throw new DestinationChanged();
  return { id: s.defaultBoardId, title: s.defaultBoardTitle };
}
class BatchClient extends Client {
  private readonly at: Bound;
  private readonly hover?: HoverDestination;
  constructor(at: Bound, hover?: HoverDestination) { super(at.origin, at.token); this.at = at; this.hover = hover; }
  override async save(meta: SaveMeta, file: Blob | null): Promise<SavedItem> {
    const s = await load();
    if (!samePairing(s, this.at)) throw new PairingChanged(PAIRING_CHANGED);
    if (this.hover !== undefined) checkDestination(s, this.hover);
    return super.save(meta, file);
  }
}
const boundHttps = (s: Stored) => { const o = s.token ? s.tokenOrigin : s.pair?.origin; return o?.startsWith("https://") ? o : null; };
async function docAddressOf(tabId: number): Promise<string | undefined> {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: docAddress }).catch(() => [] as { result?: unknown }[]);
  return typeof r?.result === "string" && r.result ? r.result : undefined;
}
async function refuseOwnPage(tabId: number): Promise<Stored> {
  const s = await load(), own = boundHttps(s);
  if (!own) return s;
  const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url || (await docAddressOf(tabId));
  if (url === undefined) throw new Error(TAB_UNSEEN);
  if (onPairedServer(url, own)) throw new Error(OWN_PAGE);
  return s;
}
const hoverExclude = (s: Stored): string[] => {
  try { const p = serverPattern(boundHttps(s) ?? ""); return p ? [p] : []; } catch { return []; }
};

chrome.action.onClicked.addListener((tab) => void chrome.sidePanel.open({ windowId: tab.windowId }));
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => undefined);

chrome.runtime.onInstalled.addListener(() => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({ id: "save-image", title: "Stash image to Stash House", contexts: ["image"] });
    chrome.contextMenus.create({ id: "save-video", title: "Stash video to Stash House", contexts: ["video"] });
    chrome.contextMenus.create({ id: "save-link", title: "Stash page to Stash House", contexts: ["page", "link"] });
  });
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    const s = await load();
    const base = { pageUrl: info.pageUrl ?? tab?.url ?? "", pageTitle: tab?.title ?? "", boardId: s.defaultBoardId ?? undefined, method: "menu" as const, docUrl: info.frameUrl ?? info.pageUrl };
    const where = (tabId: number): Target => ({ tabId, frameId: info.frameId ?? 0 });
    try {
      const own = boundHttps(s);
      const seen = [tab?.url, info.pageUrl, info.frameUrl];
      if (own && !tab?.url && !info.pageUrl) seen.push(tab?.id === undefined ? undefined : await docAddressOf(tab.id));
      if (own && !seen.some(Boolean)) throw new Error(TAB_UNSEEN);
      if (seen.some((u) => onPairedServer(u, own))) throw new Error(OWN_PAGE);
      const b = await bound(s), cl = new Client(b.origin, b.token);
      if (info.menuItemId === "save-image" || info.menuItemId === "save-video") {
        const kind = info.menuItemId === "save-video" ? "video" : "image";
        if (!info.srcUrl || tab?.id === undefined) {
          if (kind === "video") throw new Error("No video address");
          await cl.save({ ...sent(base), kind: "link", assetUrl: info.linkUrl, clientSaveId: crypto.randomUUID(), extVersion: VERSION }, null);
        } else await saveOne(where(tab.id), { url: info.srcUrl, kind, w: 0, h: 0, alt: "", ...(info.linkUrl ? { link: info.linkUrl } : {}) }, base, cl);
      } else {
        await cl.save({ ...sent(base), kind: "link", assetUrl: info.linkUrl, clientSaveId: crypto.randomUUID(), extVersion: VERSION }, null);
      }
      await badge(tab?.id, "✓", "#1d9e55");
    } catch (e) {
      await badge(tab?.id, "!", "#e5484d", e instanceof AccessError ? e.menuMessage : e instanceof Error ? e.message : "Stash failed");
    }
  })();
});
async function badge(tabId: number | undefined, text: string, color: string, why?: string) {
  if (tabId === undefined) return;
  await chrome.action.setBadgeBackgroundColor({ color, tabId });
  await chrome.action.setBadgeText({ text, tabId });
  if (why) await chrome.action.setTitle({ title: `Stash House Saver: ${why.slice(0, 200)}`, tabId });
  setTimeout(() => {
    void chrome.action.setBadgeText({ text: "", tabId });
    if (why) void chrome.action.setTitle({ title: chrome.runtime.getManifest().action?.default_title ?? "Stash House Saver", tabId });
  }, 3000);
}

type Target = { tabId: number; frameId?: number; documentId?: string };
const injectAt = (t: Target) => (t.documentId ? { tabId: t.tabId, documentIds: [t.documentId] } : { tabId: t.tabId, frameIds: [t.frameId ?? 0] });
const OWN_FILE = "Refused: this file is on your own Stash House";
async function bytesOf(t: Target, url: string, kind: MediaKind, max = mediaMaxFor(kind), signal?: AbortSignal, timeoutMs = MEDIA_TIMEOUT_MS): Promise<Blob> {
  if (onPairedServer(url, boundHttps(await load()))) throw new MediaError(OWN_FILE, true);
  return readMedia(url, {
    kind, max, signal, timeoutMs,
    inPage: async (u, pageMax, left) => {
      const [r] = await chrome.scripting.executeScript({ target: injectAt(t), func: fetchInPage, args: [u, pageMax, left, kind === "video"] });
      return r?.result ?? { error: "no result" };
    },
  });
}

const oneVideoAtATime = serialQueue();

async function checkOnPage(t: Target, url: string): Promise<void> {
  let found: Candidate[];
  try {
    const [r] = await chrome.scripting.executeScript({ target: injectAt(t), func: scanPage, args: [url] });
    found = (r?.result as ScanResult | undefined)?.items ?? [];
  } catch { throw new MediaError("Could not check the video on the page: scan again", true); }
  const blocked = found.find((v) => v.blocked);
  if (blocked?.blocked) throw new MediaError(blocked.blocked, true);
  if (!found.length || found.some((v) => v.url !== url)) throw new MediaError("The video is no longer on the page: scan again", true);
}
const VERDICT: Record<Exclude<VideoFileVerdict, "clear">, string> = {
  protected: PROTECTED_VIDEO, streamed: STREAMED_VIDEO, incomplete: "Video download was incomplete",
  unconfirmed: "Could not confirm the whole video arrived", unsupported: "Unsupported video encoding", unknown: "Not a whole mp4, webm or mov file",
};

type Base = { pageUrl: string; pageTitle: string; boardId?: string; method: SaveMethod; docUrl?: string; clientSaveId?: string };
const sent = ({ docUrl: _doc, clientSaveId: _id, ...rest }: Base) => rest;
function pageFor(base: Base, link: string | undefined): string {
  if (!link || !base.docUrl) return base.pageUrl;
  const page = sourcePage(link, base.docUrl);
  return page === base.docUrl ? base.pageUrl : page;
}

const SCAN_KEY = "scanDocs", SCAN_TABS_MAX = 64;
type ScanDoc = { documentId: string; url: string; at: number };
async function scanDocs(): Promise<Record<string, ScanDoc>> {
  const got = (await chrome.storage.session.get(SCAN_KEY).catch(() => ({}) as Record<string, unknown>))[SCAN_KEY];
  return got && typeof got === "object" ? (got as Record<string, ScanDoc>) : {};
}
const scanDocQueue = serialQueue();
const editScanDocs = (f: (m: Record<string, ScanDoc>) => void) =>
  scanDocQueue(async () => { const m = await scanDocs(); f(m); await chrome.storage.session.set({ [SCAN_KEY]: m }); }).catch(() => undefined);
function recordScan(tabId: number, documentId: string | undefined, url: unknown): Promise<void> {
  if (!documentId || typeof url !== "string" || url.length > 2048) return Promise.resolve();
  return editScanDocs((m) => {
    m[String(tabId)] = { documentId, url, at: Date.now() };
    const old = Object.keys(m).sort((a, b) => m[a]!.at - m[b]!.at);
    while (old.length > SCAN_TABS_MAX) delete m[old.shift()!];
  });
}
const forgetScan = (tabId: number) => editScanDocs((m) => void delete m[String(tabId)]);
chrome.tabs.onRemoved.addListener((tabId) => void forgetScan(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.url !== undefined || change.status === "loading") void forgetScan(tabId); });

async function scannedDocUrl(tabId: number, documentId: unknown): Promise<string | undefined> {
  if (typeof documentId !== "string") return undefined;
  const rec = (await scanDocs())[String(tabId)];
  if (rec?.documentId === documentId) return (await chrome.tabs.get(tabId).catch(() => undefined))?.url === rec.url ? rec.url : undefined;
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: docAddress });
    const url = r?.result;
    return typeof url === "string" && /^https?:\/\//i.test(url) && url.length <= 2048 ? url : undefined;
  } catch { return undefined; }
}

function docAlive(): boolean { return true; }
async function scanVerdict(tabId: number, windowId: unknown, documentId: unknown): Promise<ScanVerdict> {
  if (typeof documentId !== "string" || !documentId || typeof windowId !== "number") return "stale";
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab || tab.active !== true || tab.windowId !== windowId) return "stale";
  let main: chrome.scripting.InjectionResult<boolean>[];
  try { main = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: docAlive, injectImmediately: true }); }
  catch {
    try { await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: docAlive, injectImmediately: true }); return "stale"; }
    catch (e) { return /no document with id/i.test(e instanceof Error ? e.message : String(e)) ? "stale" : "noAccess"; }
  }
  const [top] = main;
  if (!(main.length === 1 && top?.frameId === 0 && top.documentId === documentId && top.result === true)) return "stale";
  const after = await chrome.tabs.get(tabId).catch(() => undefined);
  return after?.active === true && after.windowId === windowId ? "ok" : "stale";
}

const originPattern = (url: string) => { const u = new URL(url); return `${u.protocol}//${u.hostname}/*`; };
class AccessError extends Error {
  readonly menuMessage: string;
  constructor(readonly origin: string, host: string) {
    super(`Chrome blocked reading this file from ${host}. Use "Always allow Saver to read ${host}" to retry.`);
    this.menuMessage = `Chrome blocked reading this file from ${host}. Stash it from the Saver panel to allow that site.`;
  }
}
const networkFailure = (e: unknown) => e instanceof Error && !(e instanceof MediaError) && /^Could not read the \w+ \((?!HTTP )/.test(e.message);

const SVG_RENDER_MS = 5000, SVG_MAX_SIDE = 4096, SVG_MAX_FILE = 1_000_000, PNG_MAX_BYTES = 25 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
let svgTail: Promise<void> = Promise.resolve();
const svgRefused = () => new MediaError(SVG_REFUSED, true);
type SvgSource = { index: number; hash: number } | { text: string };
async function svgPng(t: Target, source: SvgSource, size: (w: number, h: number) => { w: number; h: number }, signal?: AbortSignal): Promise<{ blob: Blob; w: number; h: number }> {
  const prev = svgTail;
  let release!: () => void;
  svgTail = new Promise<void>((r) => (release = r));
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new MediaError("Cancelled: a newer scan", true));
    if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
  });
  cancelled.catch(() => undefined);
  try {
    await Promise.race([prev, cancelled]);
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(svgRefused()), SVG_RENDER_MS)));
    late.catch(() => undefined);
    const work = drawSvg(t, source, size);
    work.catch(() => undefined);
    return await Promise.race([work, late, cancelled]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    release();
  }
}
async function drawSvg(t: Target, source: SvgSource, size: (w: number, h: number) => { w: number; h: number }) {
  const args: [number, number, string | null] = "text" in source ? [-1, 0, source.text] : [source.index, source.hash, null];
  const [r] = await chrome.scripting.executeScript({ target: injectAt(t), func: rebuildSvg, args });
  const got = r?.result as { svg: string; w: number; h: number } | { refused: string } | { error: string } | undefined;
  if (!got) throw new MediaError("Could not read the SVG: scan again", true);
  if ("error" in got) throw new MediaError(got.error, true);
  if ("refused" in got || svgRefusal(got.svg) || !(got.w > 0 && got.h > 0) || got.w > SVG_MAX_SIDE || got.h > SVG_MAX_SIDE) throw svgRefused();
  const want = size(got.w, got.h);
  if (want.w > 2048 || want.h > 2048) throw svgRefused();
  const [p] = await chrome.scripting.executeScript({ target: injectAt(t), func: svgToPng, args: [got.svg, want.w, want.h] });
  const png = p?.result as { b64: string; w: number; h: number } | { error: string } | undefined;
  if (!png || "error" in png) throw new MediaError(png?.error ?? "Could not draw the SVG", true);
  if (typeof png.b64 !== "string" || png.b64.length > Math.ceil(PNG_MAX_BYTES / 3) * 4) throw svgRefused();
  const buf = fromBase64(png.b64), dims = imageSize(buf);
  if (buf.length > PNG_MAX_BYTES || PNG_SIGNATURE.some((b, i) => buf[i] !== b) || !dims || dims.w !== want.w || dims.h !== want.h) throw svgRefused();
  return { blob: new Blob([buf], { type: "image/png" }), w: want.w, h: want.h };
}
async function saveSvg(t: Target, s: { index: number; hash: number; w: number; h: number; link?: string }, base: Base, cl?: Client): Promise<SavedItem> {
  const c0 = cl ?? (await client()), png = await svgPng(t, { index: s.index, hash: s.hash }, rasterSize);
  return c0.save({ kind: "image", ...sent(base), pageUrl: pageFor(base, s.link), width: png.w, height: png.h, clientSaveId: base.clientSaveId ?? crypto.randomUUID(), extVersion: VERSION }, png.blob);
}
const looksSvg = async (b: Blob) => /svg/i.test(b.type) || /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(await b.slice(0, 512).text());

async function saveOne(t: Target, c: Candidate, base: Base, cl?: Client): Promise<SavedItem> {
  const kind = c.kind === "video" ? "video" : "image";
  if (c.blocked) throw new MediaError(c.blocked, true);
  if (c.svg) return saveSvg(t, { ...c.svg, w: c.w, h: c.h, link: c.link }, base, cl);
  if (kind === "video" && (/^(blob|mediasource):/i.test(c.url) || /\.(m3u8|mpd)(?:$|[?#])/i.test(c.url))) throw new MediaError(STREAMED_VIDEO, true);
  const c0 = cl ?? (await client());
  const meta: SaveMeta = { kind, ...sent(base), pageUrl: pageFor(base, c.link), assetUrl: c.url, alt: c.alt || undefined, width: c.w || undefined, height: c.h || undefined, clientSaveId: base.clientSaveId ?? crypto.randomUUID(), extVersion: VERSION };
  if (kind === "image") {
    const first = unwrapNext(c.best ?? c.url, mediaUrlAllowed), deadline = Date.now() + MEDIA_TIMEOUT_MS;
    const left = () => { const ms = deadline - Date.now(); if (ms <= 0) throw new MediaError("Image download timed out", true); return ms; };
    let used = first, file: Blob;
    try {
      try { file = await bytesOf(t, first, kind, undefined, undefined, left()); }
      catch (e) {
        if (first === c.url || !fallbackAllowed(e)) throw e;
        used = c.url;
        file = await bytesOf(t, c.url, kind, undefined, undefined, left());
      }
    } catch (e) {
      if (networkFailure(e) && new URL(used).protocol === "https:" && !(await chrome.permissions.contains({ origins: [originPattern(used)] }).catch(() => true))) throw new AccessError(originPattern(used), new URL(used).hostname);
      throw e;
    }
    meta.assetUrl = used;
    if (used !== c.url) { meta.width = undefined; meta.height = undefined; }
    if (await looksSvg(file)) {
      if (file.size > SVG_MAX_FILE || c.w > SVG_MAX_SIDE || c.h > SVG_MAX_SIDE) throw svgRefused();
      const png = await svgPng(t, { text: await file.text() }, (w, h) => (c.w && c.h ? rasterSize(c.w, c.h) : rasterSize(w, h)));
      return c0.save({ ...meta, width: png.w, height: png.h }, png.blob);
    }
    return c0.save(meta, file);
  }
  return oneVideoAtATime(async () => {
    await checkOnPage(t, c.url);
    const file = await bytesOf(t, c.url, kind);
    const verdict = await checkVideoFile(file, { lengthVerified: lengthMatched(file) });
    if (verdict !== "clear") throw new MediaError(VERDICT[verdict], true);
    return c0.save(meta, file);
  });
}

type CaptureKind = "visible" | "full" | "region";
let lastCaptureAt = 0;
const capturing = new Set<number>();
function claimCapture(tabId: number): () => void {
  if (capturing.has(tabId)) throw new Error("A capture is already running on this tab. Finish or cancel it first.");
  capturing.add(tabId);
  let held = true;
  return () => { if (held) capturing.delete(tabId); held = false; };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function inPage<A extends unknown[], T>(tabId: number, func: (...args: A) => T | Promise<T>, args: A): Promise<Awaited<T>> {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return r?.result as Awaited<T>;
}
async function tabFacts(tabId: number, windowId: number): Promise<TabFacts> {
  const [active] = await chrome.tabs.query({ active: true, windowId });
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => 0 });
  return { activeTabId: active?.id, url: active?.url, documentId: r?.documentId };
}
async function grab(windowId: number, guard: TabGuard): Promise<ImageBitmap> {
  await sleep(waitBeforeCapture(lastCaptureAt, Date.now()));
  const url = await guardedGrab(guard, () => chrome.tabs.captureVisibleTab(windowId, { format: "png" }));
  lastCaptureAt = Date.now();
  return createImageBitmap(new Blob([fromBase64(url.slice(url.indexOf(",") + 1))], { type: "image/png" }));
}
const encode = (c: OffscreenCanvas) => encodeUnder(async (step: (typeof ENCODE_STEPS)[number]) => {
  if (step.scale === 1) return c.convertToBlob({ type: step.type, quality: step.quality });
  const small = new OffscreenCanvas(Math.max(1, Math.round(c.width * step.scale)), Math.max(1, Math.round(c.height * step.scale)));
  small.getContext("2d")!.drawImage(c, 0, 0, small.width, small.height);
  return small.convertToBlob({ type: step.type, quality: step.quality });
});
interface Captured { blob: Blob; width: number; height: number; scale: number; frames: number; cut: boolean; }
async function finishShot(c: OffscreenCanvas, scale: number, frames = 1, cut = false): Promise<Captured> {
  const { blob, step } = await encode(c);
  return { blob, width: Math.round(c.width * step.scale), height: Math.round(c.height * step.scale), scale: scale * step.scale, frames, cut };
}
async function captureFull(tabId: number, windowId: number, guard: TabGuard): Promise<Captured> {
  const m = (await inPage(tabId, captureStep, ["begin", 0])) as PageMetrics;
  try {
    let c: OffscreenCanvas | null = null, g: OffscreenCanvasRenderingContext2D | null = null, ys: number[] = [], drawn = 0, scale = 1, docH = m.docH;
    const reached: number[] = [];
    for (let i = 0; i === 0 || i < ys.length; i++) {
      if (i === 1) await inPage(tabId, captureStep, ["hideFixed", 0]);
      const y = (await inPage(tabId, captureStep, ["scroll", i === 0 ? 0 : ys[i]!])) as number;
      const frame = await grab(windowId, guard);
      try {
        if (i === 0) {
          scale = frame.height / m.viewH; docH = Math.min(m.docH, maxDocHeight(frame.width, scale)); ys = planFrames(docH, m.viewH);
          c = new OffscreenCanvas(frame.width, Math.round(docH * scale)); g = c.getContext("2d");
          if (!g) throw new Error("No canvas");
        }
        reached.push(y);
        const plan = stitchPlan(reached, m.viewH, docH, scale);
        for (const sl of plan.slices.slice(drawn)) g!.drawImage(frame, 0, sl.srcY, frame.width, sl.h, 0, sl.dstY, frame.width, sl.h);
        drawn = plan.slices.length;
      } finally { frame.close(); }
    }
    return finishShot(c!, scale, reached.length, docH < m.docH);
  } finally { await inPage(tabId, captureStep, ["end", 0]).catch(() => undefined); }
}
async function captureVisible(windowId: number, guard: TabGuard): Promise<Captured> {
  const frame = await grab(windowId, guard), c = new OffscreenCanvas(frame.width, frame.height);
  c.getContext("2d")!.drawImage(frame, 0, 0); frame.close();
  return finishShot(c, 1);
}
async function captureRegion(tabId: number, windowId: number, guard: TabGuard): Promise<Captured | null> {
  const r = await guardedPick(guard, () => inPage(tabId, pickRegion, []), () => inPage(tabId, cancelPick, []));
  if (!r) return null;
  const frame = await grab(windowId, guard);
  try {
    const scale = frame.height / r.viewH, crop = cropRect(r, scale, frame.width, frame.height);
    if (!crop) return null;
    const c = new OffscreenCanvas(crop.w, crop.h);
    c.getContext("2d")!.drawImage(frame, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
    return finishShot(c, scale);
  } finally { frame.close(); }
}
async function captureAndSave(tabId: number, kind: CaptureKind, panel?: Extract<Msg, { type: "capture" }>): Promise<({ item: SavedItem } & Omit<Captured, "blob">) | null> {
  const release = claimCapture(tabId);
  try {
    const before = await refuseOwnPage(tabId), boardId = panel ? panel.boardId : before.defaultBoardId ?? undefined;
    const b = await bound(before), c0 = new Client(b.origin, b.token), tab = await chrome.tabs.get(tabId);
    let shot: Captured | null;
    try {
      const guard = await tabGuard(tabId, () => tabFacts(tabId, tab.windowId), tabWatch(tabId, tab.windowId, chrome.tabs));
      try {
        shot = kind === "full" ? await captureFull(tabId, tab.windowId, guard) : kind === "region" ? await captureRegion(tabId, tab.windowId, guard) : await captureVisible(tab.windowId, guard);
      } finally { guard.release(); }
    } catch (e) {
      if (e instanceof Error && /activeTab|permission|Cannot access/i.test(e.message)) throw new Error(TAB_UNSEEN);
      throw e;
    }
    release();
    if (!shot) return null;
    const { blob, ...facts } = shot;
    const item = await c0.save({ kind: "image", pageUrl: tab.url ?? "", pageTitle: tab.title ?? "", boardId, method: `capture-${kind}`, width: facts.width, height: facts.height, clientSaveId: crypto.randomUUID(), extVersion: VERSION }, blob);
    if (panel) await rememberAfterSave(before, b, boardId, panel.boardTitle);
    return { item, ...facts };
  } finally { release(); }
}
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "capture-region" || tab?.id === undefined) return;
  const tabId = tab.id;
  void (async () => {
    try { if (await captureAndSave(tabId, "region")) await badge(tabId, "✓", "#1d9e55"); }
    catch (e) { await badge(tabId, "!", "#e5484d", e instanceof Error && e.message === OWN_PAGE ? OWN_PAGE : undefined); }
  })();
});

const hoverRegistered = async () => (await chrome.scripting.getRegisteredContentScripts({ ids: [HOVER_SCRIPT_ID] })).length > 0;
async function hoverWanted(): Promise<boolean> {
  const s = await load();
  return s.hover === true && !!s.token && (await chrome.permissions.contains({ origins: HOVER_ORIGINS }));
}
async function notifyHover(type: "stash-hover-teardown" | "stash-hover-destination-changed") {
  for (const t of await chrome.tabs.query({ url: HOVER_ORIGINS })) if (t.id !== undefined) await chrome.tabs.sendMessage(t.id, { type }).catch(() => undefined);
}
const hoverQueue = serialQueue();
const reconcileHover = () => hoverQueue(reconcileHoverNow);
async function reconcileHoverNow(): Promise<{ on: boolean }> {
  const want = await hoverWanted();
  const [cur] = await chrome.scripting.getRegisteredContentScripts({ ids: [HOVER_SCRIPT_ID] });
  const step = reconcile(want, !!cur), s = await load(), exclude = hoverExclude(s);
  if (step === "none" && want && cur && ((cur.excludeMatches ?? []).join() !== exclude.join() || cur.persistAcrossSessions === false)) {
    await chrome.scripting.updateContentScripts([{ id: HOVER_SCRIPT_ID, excludeMatches: exclude, persistAcrossSessions: true }]);
  }
  if (step === "register") {
    await chrome.scripting.registerContentScripts([{ id: HOVER_SCRIPT_ID, js: ["hover.js"], matches: HOVER_ORIGINS, ...(exclude.length ? { excludeMatches: exclude } : {}), runAt: "document_idle", allFrames: false, persistAcrossSessions: true }]);
    for (const t of await chrome.tabs.query({ url: HOVER_ORIGINS })) {
      if (t.id !== undefined && !onPairedServer(t.url, boundHttps(s))) await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["hover.js"] }).catch(() => undefined);
    }
  } else if (step === "unregister") {
    await chrome.scripting.unregisterContentScripts({ ids: [HOVER_SCRIPT_ID] });
    await notifyHover("stash-hover-teardown");
  }
  return { on: want };
}
chrome.runtime.onStartup.addListener(() => void reconcileHover().catch(() => undefined));
chrome.runtime.onInstalled.addListener(() => void reconcileHover().catch(() => undefined));
chrome.permissions.onRemoved.addListener(() => void reconcileHover().catch(() => undefined));

async function rememberBoard(s: Stored, id?: string | null, title?: string) {
  const name = title ?? (id === s.defaultBoardId ? s.defaultBoardTitle : null);
  if (id === s.defaultBoardId && name === s.defaultBoardTitle) return;
  if (id) {
    const recentBoardIds = [...new Set([id, ...(s.defaultBoardId ? [s.defaultBoardId] : []), ...(s.recentBoardIds ?? [])])].slice(0, 100);
    await chrome.storage.local.set({ defaultBoardId: id, defaultBoardTitle: name ?? null, recentBoardIds });
  } else if (id === null) await chrome.storage.local.set({ defaultBoardId: null, defaultBoardTitle: null });
  else await chrome.storage.local.remove(["defaultBoardId", "defaultBoardTitle", "recentBoardIds"]);
  if (s.hover) void notifyHover("stash-hover-destination-changed").catch(() => undefined);
}
async function rememberAfterSave(before: Stored, at: Bound, id?: string, title?: string) {
  if (!id || (id === before.defaultBoardId && before.defaultBoardTitle)) return;
  await pairing.run(async () => {
    const cur = await load();
    if (samePairing(cur, at) && cur.defaultBoardId === before.defaultBoardId && cur.defaultBoardTitle === before.defaultBoardTitle) await rememberBoard(cur, id, title);
  });
}

let lookup: { at: Bound; id: string; pending: Promise<void> } | undefined;
async function hoverDestination(s: Stored, at: Bound): Promise<HoverDestination> {
  const id = s.defaultBoardId;
  if (id && !s.defaultBoardTitle) {
    if (!lookup || lookup.id !== id || !samePairing(s, lookup.at)) {
      const pending = new Client(at.origin, at.token).boards().then((list) => pairing.run(async () => {
        const cur = await load();
        if (!samePairing(cur, at) || cur.defaultBoardId !== id || cur.defaultBoardTitle) return;
        const board = list.find((b) => b.id === id);
        if (board) await rememberBoard(cur, id, board.title);
      })).finally(() => { if (lookup?.pending === pending) lookup = undefined; });
      lookup = { at, id, pending };
    }
    await lookup.pending;
    s = await load();
    if (!samePairing(s, at)) throw new PairingChanged(PAIRING_CHANGED);
  }
  if (!s.defaultBoardId) return null;
  if (!s.defaultBoardTitle) throw new Error("Check the board in the side panel.");
  return { id: s.defaultBoardId, title: s.defaultBoardTitle };
}

async function handleContent(msg: unknown, tab: chrome.tabs.Tab, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const type = (msg as { type?: unknown } | null)?.type;
  let s = await load();
  const save = asHoverSave(msg), svg = save ? null : asHoverSvg(msg);
  if (!save && !svg && type !== "hover-destination" && type !== "hover-boards") throw new Error("Unknown message");
  if (!(await hoverWanted())) throw new Error("Hover stashing is off");
  if (tab.id === undefined || !tab.url || !/^https?:/.test(tab.url)) throw new Error("No page");
  const own = boundHttps(s);
  if (own && !sender.url) throw new Error(TAB_UNSEEN);
  if (onPairedServer(tab.url, own) || onPairedServer(sender.url, own)) throw new Error(OWN_PAGE);
  const b = await bound(s);
  if (type === "hover-destination") return hoverDestination(s, b);
  const pick = (msg as { pick?: HoverDestination }).pick;
  if (pick !== undefined && !validPickMessage(msg, save ?? svg)) throw new Error("Unknown message");
  if (type === "hover-boards" || pick !== undefined) {
    if (!tab.url.startsWith("https:") || !sender.url?.startsWith("https:")) throw new Error("No page");
    const boards = await new Client(b.origin, b.token).boards();
    s = await pairing.run(async () => {
      const cur = await load();
      if (!samePairing(cur, b) || !(await hoverWanted())) throw new PairingChanged(PAIRING_CHANGED);
      checkDestination(cur, (msg as { destination?: unknown }).destination);
      if (type === "hover-boards") return cur;
      if (pick === null) await rememberBoard(cur, null);
      else {
        const board = boards.find((row) => row.id === pick?.id && row.title === pick.title);
        if (!board) throw new DestinationChanged();
        await rememberBoard(cur, board.id, board.title);
      }
      void chrome.runtime.sendMessage?.({ type: "stash-board-picked" }).catch(() => undefined);
      return load();
    });
    if (type === "hover-boards") return orderBoards(boards, [s.defaultBoardId ?? "", ...(s.recentBoardIds ?? [])]);
  }
  const cl = new BatchClient(b, checkDestination(s, pick === undefined ? (msg as { destination?: unknown }).destination : pick));
  const at: Target = { tabId: tab.id, frameId: sender.frameId ?? 0, documentId: sender.documentId };
  const clientSaveId = save?.clientSaveId ?? svg?.clientSaveId;
  const base: Base = { pageUrl: tab.url, pageTitle: tab.title ?? "", boardId: s.defaultBoardId ?? undefined, method: "hover", docUrl: sender.url, ...(clientSaveId ? { clientSaveId } : {}) };
  if (svg) return saveSvg(at, svg, base, cl);
  if (!save) throw new Error("Unknown message");
  return saveOne(at, { url: save.url, kind: save.kind, w: save.w, h: save.h, alt: save.alt, ...(save.best ? { best: save.best } : {}), ...(save.link ? { link: save.link } : {}) }, base, cl);
}

const STASH_MAX = 20;
// A batch the worker accepted runs to the end; scanVerdict runs once at acceptance.
async function stashItems(msg: Extract<Msg, { type: "save" }>) {
  const out: { index: number; url: string; item?: SavedItem; error?: string; needsAccess?: string }[] = [];
  const items = msg.items.slice(0, STASH_MAX);
  const before = await refuseOwnPage(msg.tabId), at = await bound(before), cl = new BatchClient(at);
  const verdict = await scanVerdict(msg.tabId, msg.windowId, msg.documentId);
  if (verdict !== "ok") throw new Error(dropLine(verdict));
  const docUrl = items.some((c) => c.link) ? await scannedDocUrl(msg.tabId, msg.documentId) : undefined;
  for (const [index, c] of items.entries()) {
    try {
      if (!samePairing(await load(), at)) throw new PairingChanged(PAIRING_CHANGED);
      out.push({ index, url: c.url, item: await saveOne({ tabId: msg.tabId, documentId: typeof msg.documentId === "string" ? msg.documentId : undefined }, c, { pageUrl: msg.pageUrl, pageTitle: msg.pageTitle, boardId: msg.boardId, method: "panel", docUrl }, cl) });
    } catch (e) {
      if (e instanceof PairingChanged) {
        for (const [i, rest] of items.entries()) if (i >= index) out.push({ index: i, url: rest.url, error: PAIRING_CHANGED });
        break;
      }
      out.push({ index, url: c.url, error: e instanceof Error ? e.message : "Stash failed", ...(e instanceof AccessError ? { needsAccess: e.origin } : {}) });
    }
  }
  for (const [i, c] of msg.items.entries()) if (i >= STASH_MAX) out.push({ index: i, url: c.url, error: `Not stashed: one stash takes at most ${STASH_MAX} items` });
  await rememberAfterSave(before, at, msg.boardId, msg.boardTitle);
  return out;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function startPair(serverRaw: string) {
  const checked = checkServer(serverRaw);
  if ("error" in checked) throw new Error(checked.error);
  const server = checked.origin, s = await load();
  if (s.token) {
    const r = await releaseServer(server, [s.tokenOrigin, s.pair?.origin], access);
    throw new Error(withRelease(unpairFirst(s.tokenOrigin ?? DEFAULT_SERVER), r, server));
  }
  await assertServerAccess(server, access);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  let p: Awaited<ReturnType<Client["pairStart"]>>;
  try { p = await new Client(server, null).pairStart(challenge); }
  catch (e) {
    const r = await releaseServer(server, [s.pair?.origin], access);
    if (e instanceof Error) e.message = withRelease(e.message, r, server);
    throw e;
  }
  await chrome.storage.local.set({ serverUrl: server, pair: { pairId: p.pairId, verifier, userCode: p.userCode, expiresAt: p.expiresAt, origin: server } });
  for (const old of new Set([s.pair?.origin, s.serverUrl])) await releaseServer(old, [server], access);
  await chrome.tabs.create({ url: `${server}/connect-extension` });
  return { userCode: p.userCode, expiresAt: p.expiresAt };
}
type Pair = NonNullable<Stored["pair"]>;
async function dropAttempt(pair: Pair | null): Promise<Release> {
  await chrome.storage.local.remove("pair");
  const s = await load();
  return releaseServer(pair?.origin, [s.token ? s.tokenOrigin : null], access);
}
const pairing = new Pairing<Pair>({
  pending: async () => { const s = await load(); return { pair: s.pair ?? null, paired: !!s.token }; },
  poll: async (pair) => {
    const origin = checkedOrigin(pair.origin);
    await assertServerAccess(origin, access, accessMissingPending);
    try { return await new Client(origin, null).pairPoll(pair.pairId, pair.verifier); }
    catch (e) { if (e instanceof ApiError && [403, 404, 410].includes(e.status)) return "closed"; throw e; }
  },
  keep: async (got, pair) => {
    const origin = checkedOrigin(pair.origin);
    await chrome.storage.local.set({ token: got.token, tokenId: got.tokenId, expiresAt: got.expiresAt, tokenOrigin: origin, serverUrl: origin });
    await chrome.storage.local.remove("pair");
    await reconcileHover().catch(() => undefined);
  },
  forget: async (got) => {
    if ((await load()).tokenId === got.tokenId) await chrome.storage.local.remove(["token", "tokenId", "expiresAt"]);
    await reconcileHover().catch(() => undefined);
  },
  drop: dropAttempt,
  revoke: async (got, pair) => new Client(checkedOrigin(pair.origin), got.token).revokeSelf(),
  cancelOnServer: async (pair) => {
    const origin = checkedOrigin(pair.origin);
    return (await hasServerAccess(origin, access)) && new Client(origin, null).pairCancel(pair.pairId, pair.verifier);
  },
});
const migrate = () => pairing.run(async () => {
  const raw = (await chrome.storage.local.get(null)) as Stored, next = bindOrigins(raw), patch: Partial<Stored> = {};
  if (raw.token && !raw.tokenOrigin && next.tokenOrigin) patch.tokenOrigin = next.tokenOrigin;
  if (raw.pair && !raw.pair.origin && next.pair?.origin) patch.pair = next.pair;
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
});
chrome.runtime.onStartup.addListener(() => void migrate().catch(() => undefined));
chrome.runtime.onInstalled.addListener(() => void migrate().catch(() => undefined));

async function status(ask = true): Promise<object> {
  void migrate().catch(() => undefined);
  let s = await load();
  const stale = s.pair && !(Date.parse(s.pair.expiresAt) > Date.now()) ? s.pair : null;
  if (stale) {
    await pairing.run(async () => { if ((await load()).pair?.pairId === stale.pairId) await dropAttempt(stale); });
    s = await load();
  }
  const server = (s.token ? s.tokenOrigin : s.pair?.origin) ?? s.serverUrl ?? DEFAULT_SERVER;
  const base = { server, defaultBoardId: s.defaultBoardId ?? null, pairing: s.pair ? { userCode: s.pair.userCode, expiresAt: s.pair.expiresAt } : null, hover: s.hover === true && (await hoverRegistered().catch(() => false)) };
  if (!s.token) {
    if (s.pair?.origin && !(await hasServerAccess(s.pair.origin, access))) return { ...base, paired: false, noAccess: true, note: accessMissingPending(s.pair.origin) };
    return { ...base, paired: false };
  }
  if (!s.tokenOrigin || normalServerUrl(s.tokenOrigin) !== s.tokenOrigin) return { ...base, paired: true, offline: true, note: PAIR_AGAIN };
  if (!(await hasServerAccess(s.tokenOrigin, access))) return { ...base, paired: true, noAccess: true, note: accessMissing(s.tokenOrigin) };
  if (!ask) return { ...base, paired: true };
  const checked: Bound = { origin: s.tokenOrigin, token: s.token, tokenId: s.tokenId };
  try { return { ...base, paired: true, expiresAt: (await new Client(checked.origin, checked.token).me()).expiresAt }; }
  catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) return { ...base, paired: true, offline: true };
    const released = await pairing.run(async () => { const now = await load(); return samePairing(now, checked) ? forgetPairing(now) : null; });
    if (released === null) return status(false);
    return { ...(await status(false)), note: withRelease("This browser's pairing ended (revoked or expired). Pair again.", released, checked.origin) };
  }
}
async function forgetPairing(s: Stored): Promise<Release> {
  await chrome.storage.local.remove(["token", "tokenId", "expiresAt", "tokenOrigin", "pair", "defaultBoardId", "defaultBoardTitle", "recentBoardIds"]);
  await reconcileHover().catch(() => undefined);
  const released = [await releaseServer(s.tokenOrigin, [], access), await releaseServer(s.pair?.origin, [], access)];
  return released.includes("failed") ? "failed" : released[0]!;
}

type Msg =
  | { type: "status" } | { type: "pair"; server: string } | { type: "pollPair" } | { type: "unpair" }
  | { type: "boards"; q?: string } | { type: "defaultBoard" } | { type: "createBoard"; title: string }
  | { type: "setDefaultBoard"; boardId: string; boardTitle?: string }
  | { type: "scan"; tabId: number; cap?: number }
  | { type: "scrollStep"; tabId: number; documentId?: string; step: "begin" | "step" | "restore"; y: number }
  | { type: "thumb"; tabId: number; url: string; panel: string; scanId: number; documentId?: string; svg?: { index: number; hash: number } }
  | { type: "cancelThumbs"; panel: string; scanId: number }
  | { type: "save"; tabId: number; windowId?: number; documentId?: string; items: Candidate[]; pageUrl: string; pageTitle: string; boardId?: string; boardTitle?: string }
  | { type: "alive"; tabId: number; windowId?: number; documentId?: string }
  | { type: "capture"; tabId: number; kind: CaptureKind; boardId?: string; boardTitle?: string }
  | { type: "setHover"; on: boolean } | { type: "recent" } | { type: "recentThumb"; itemId: string } | { type: "cancelPair" };

async function handle(msg: Msg): Promise<unknown> {
  switch (msg.type) {
    case "status": return status();
    case "pair": return pairing.run(() => startPair(msg.server));
    case "pollPair": return pairing.poll();
    case "unpair":
      return pairing.run(async () => {
        const s = await load();
        let revoked = !s.token;
        if (s.token) {
          try { const b = await bound(s); await new Client(b.origin, b.token).revokeSelf(); revoked = true; }
          catch (e) { revoked = e instanceof ApiError && e.status === 401; }
        }
        return { ok: true, revoked, released: await forgetPairing(s) };
      });
    case "boards": {
      const before = await load(), at = await bound(before), list = await new Client(at.origin, at.token).boards(msg.q ?? "");
      if (!msg.q) {
        await pairing.run(async () => {
          const cur = await load();
          if (!samePairing(cur, at) || cur.defaultBoardId === null) return;
          const selected = list.find((b) => b.id === cur.defaultBoardId);
          if (cur.defaultBoardId !== before.defaultBoardId && (!selected || cur.defaultBoardTitle)) return;
          const board = selected ?? list[0];
          await rememberBoard(cur, board?.id, board?.title);
        });
      }
      return list;
    }
    case "defaultBoard": return (await load()).defaultBoardId ?? null;
    case "createBoard": {
      const at = await bound(), board = await new Client(at.origin, at.token).createBoard(msg.title);
      let kept = false;
      await pairing.run(async () => {
        const cur = await load();
        if (!samePairing(cur, at)) return;
        await rememberBoard(cur, board.id, board.title);
        kept = true;
      });
      if (!kept) throw new PairingChanged(PAIRING_CHANGED);
      return board;
    }
    case "setDefaultBoard":
      await pairing.run(async () => { const cur = await load(); if (cur.token) await rememberBoard(cur, msg.boardId, msg.boardTitle); });
      return { ok: true };
    case "scan": {
      try { await refuseOwnPage(msg.tabId); }
      catch (e) { if (e instanceof Error && e.message === TAB_UNSEEN) return { needsClick: true }; throw e; }
      try {
        const [r] = await chrome.scripting.executeScript({ target: { tabId: msg.tabId }, func: scanPage, args: [null as unknown as undefined, msg.cap === 300 ? 300 : 60] });
        await recordScan(msg.tabId, r?.documentId, (r?.result as ScanResult | undefined)?.pageUrl);
        return { ...(r?.result as ScanResult), documentId: r?.documentId };
      } catch { return { needsClick: true }; }
    }
    case "scrollStep": {
      if (!["begin", "step", "restore"].includes(msg.step)) throw new Error("Unknown step");
      await refuseOwnPage(msg.tabId);
      const target = typeof msg.documentId === "string" ? { tabId: msg.tabId, documentIds: [msg.documentId] } : { tabId: msg.tabId };
      const [r] = await chrome.scripting.executeScript({ target, func: scrollStep, args: [msg.step, Number(msg.y) || 0] });
      const y = r?.result;
      if (typeof y !== "number" || !Number.isFinite(y)) throw new Error("The page gave no scroll position");
      return y;
    }
    case "thumb":
      await refuseOwnPage(msg.tabId);
      if (msg.svg) {
        const at: Target = { tabId: msg.tabId, documentId: typeof msg.documentId === "string" ? msg.documentId : undefined };
        const small = (w: number, h: number) => { const s = Math.min(2, 256 / Math.max(w, h, 1)); return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) }; };
        return thumbDataUrl((await svgPng(at, msg.svg, small, scanJobs.of(msg.panel).signal(msg.scanId))).blob);
      }
      return thumbDataUrl(await bytesOf({ tabId: msg.tabId }, msg.url, "image", MEDIA_THUMB_MAX_BYTES, scanJobs.of(msg.panel).signal(msg.scanId)));
    case "cancelThumbs": scanJobs.of(msg.panel).cancelBefore(msg.scanId); return { ok: true };
    case "save": return stashItems(msg);
    case "alive": return scanVerdict(msg.tabId, msg.windowId, msg.documentId);
    case "capture":
      if (!["visible", "full", "region"].includes(msg.kind)) throw new Error("Unknown capture");
      return captureAndSave(msg.tabId, msg.kind, msg);
    case "setHover":
      return setHover(msg.on === true, {
        save: (on) => chrome.storage.local.set({ hover: on }),
        reconcile: reconcileHover,
        release: () => chrome.permissions.remove({ origins: HOVER_ORIGINS }),
      });
    case "recent": return (await client()).recent(12);
    case "recentThumb": return thumbDataUrl(await (await client()).cover(msg.itemId, MEDIA_THUMB_MAX_BYTES));
    case "cancelPair": return pairing.cancel();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const reply = (p: Promise<unknown>, extra: (e: unknown) => object) => {
    p.then((data) => sendResponse({ ok: true, data }), (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e), ...extra(e) }));
    return true;
  };
  if (sender.id === chrome.runtime.id && sender.tab && !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) {
    return reply(handleContent(msg, sender.tab, sender), (e) => (e instanceof DestinationChanged ? { destinationChanged: true } : {}));
  }
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return;
  return reply(handle(msg as Msg), (e) => ({ status: e instanceof ApiError ? e.status : 0, ...(e instanceof ServerAccessError ? { noServerAccess: true } : {}) }));
});
