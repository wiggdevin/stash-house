import { ApiError, checkServer, Client, normalServerUrl, type SaveMeta, type SaveMethod, type SavedItem } from "./api";
import { cropRect, encodeUnder, maxDocHeight, planFrames, stitchPlan, waitBeforeCapture, type ENCODE_STEPS } from "./capture.ts";
import { cancelPick, captureStep, pickRegion, type PageMetrics } from "./capture-page.ts";
import { asHoverSave, asHoverSvg, validPickMessage, HOVER_ORIGINS, HOVER_SCRIPT_ID, type HoverDestination, PROTECTED_VIDEO, rasterSize, reconcile, setHover, sourcePage, STREAMED_VIDEO, svgRefusal, SVG_REFUSED, unwrapNext } from "./hover-logic.ts";
import { orderBoards } from "./board-menu.ts";
import { PanelScanJobs } from "./jobs";
import { Pairing, serialQueue } from "./pairing.ts";
import { accessMissing, accessMissingPending, assertServerAccess, hasServerAccess, onPairedServer, OWN_PAGE, PAIR_AGAIN, PAIRING_CHANGED, releaseServer, ServerAccessError, serverPattern, TAB_UNSEEN, unpairFirst, withRelease, type AccessDeps, type Release } from "./server-access.ts";
import { guardedGrab, guardedPick, TabChanged, tabGuard, tabWatch, type TabFacts, type TabGuard } from "./tab-guard.ts";
import { dropLine, type ScanVerdict } from "./scan-life.ts";
import { fromBase64, MEDIA_THUMB_MAX_BYTES, MEDIA_TIMEOUT_MS, MediaError, fallbackAllowed, lengthMatched, mediaMaxFor, mediaUrlAllowed, readMedia, type MediaKind } from "./media";
import { docAddress, fetchInPage, scanPage, scrollStep, svgToPng, type Candidate, type ScanResult } from "./scan";
import { rebuildSvg } from "./svg-rebuild";
import { imageSize, thumbDataUrl } from "./thumb";
import { checkVideoFile, type VideoFileVerdict } from "./video-file";

const DEFAULT_SERVER = "http://127.0.0.1:5340", VERSION = chrome.runtime.getManifest().version;
const local = chrome.storage.local, noop = () => undefined, scanJobs = new PanelScanJobs();
interface Stored {
  serverUrl?: string; token?: string; tokenId?: string; expiresAt?: string; tokenOrigin?: string;
  recentBoardIds?: string[]; defaultBoardId?: string | null; defaultBoardTitle?: string | null;
  pair?: { pairId: string; verifier: string; userCode: string; expiresAt: string; origin?: string }; hover?: boolean;
}
const legacyOrigin = (s: Stored) => normalServerUrl(s.serverUrl ?? DEFAULT_SERVER) ?? undefined;
const bindOrigins = (s: Stored): Stored => ({ ...s, ...(s.token && !s.tokenOrigin ? { tokenOrigin: legacyOrigin(s) } : {}), ...(s.pair && !s.pair.origin ? { pair: { ...s.pair, origin: legacyOrigin(s) } } : {}) });
const load = async (): Promise<Stored> => bindOrigins((await local.get(null)) as Stored);
const checkedOrigin = (origin: string | undefined): string => { if (!origin || normalServerUrl(origin) !== origin) throw new Error(PAIR_AGAIN); return origin; };
const access: AccessDeps = {
  contains: (origins) => chrome.permissions.contains({ origins }),
  remove: (origins) => chrome.permissions.remove({ origins }),
};
async function bound(s?: Stored) {
  s ??= await load();
  if (!s.token) throw new ApiError(401, "Not paired");
  const origin = checkedOrigin(s.tokenOrigin);
  await assertServerAccess(origin, access, accessMissing);
  return { origin, token: s.token, tokenId: s.tokenId };
}
type Bound = Awaited<ReturnType<typeof bound>>;
const clientOf = (b: Bound) => new Client(b.origin, b.token), client = async () => clientOf(await bound());
const samePairing = (s: Stored, at: Bound) => s.token === at.token && s.tokenId === at.tokenId && s.tokenOrigin === at.origin;
class PairingChanged extends Error {}
class DestinationChanged extends Error { constructor() { super("The destination changed. Check the new label and click again."); } }
function checkDestination(s: Stored, shown: unknown): HoverDestination {
  if (!s.defaultBoardId && shown === null) return null;
  const board = shown as Partial<NonNullable<HoverDestination>> | null;
  if (!s.defaultBoardId || !s.defaultBoardTitle || board?.id !== s.defaultBoardId || board.title !== s.defaultBoardTitle) throw new DestinationChanged();
  return { id: s.defaultBoardId, title: s.defaultBoardTitle };
}
class BatchClient extends Client {
  private readonly at: Bound; private readonly hover?: HoverDestination;
  constructor(at: Bound, hover?: HoverDestination) { super(at.origin, at.token); this.at = at; this.hover = hover; }
  override async save(meta: SaveMeta, file: Blob | null): Promise<SavedItem> {
    const s = await load();
    if (!samePairing(s, this.at)) throw new PairingChanged(PAIRING_CHANGED);
    if (this.hover !== undefined) checkDestination(s, this.hover);
    return super.save(meta, file);
  }
}
const boundHttps = (s: Stored) => { const o = s.token ? s.tokenOrigin : s.pair?.origin; return o?.startsWith("https://") ? o : null; };
type Target = { tabId: number; frameId?: number; documentId?: string };
const injectAt = (t: Target) => (t.documentId ? { tabId: t.tabId, documentIds: [t.documentId] } : { tabId: t.tabId, frameIds: [t.frameId ?? 0] });
const execAt = async <A extends unknown[], T>(t: Target, func: (...args: A) => T | Promise<T>, args?: A) =>
  (await chrome.scripting.executeScript({ target: injectAt(t), func, ...(args ? { args } : {}) }))[0]?.result;
const inPage = async <A extends unknown[], T>(tabId: number, func: (...args: A) => T | Promise<T>, args: A, documentId?: string) =>
  (await chrome.scripting.executeScript({ target: documentId ? { tabId, documentIds: [documentId] } : { tabId }, func, args }))[0]?.result as Awaited<T>;
const docAddressOf = (tabId: number) => execAt({ tabId }, docAddress).then((u) => (typeof u === "string" && u ? u : undefined), noop);
async function refuseOwnPage(tabId: number): Promise<Stored> {
  const s = await load(), own = boundHttps(s);
  if (!own) return s;
  const url = (await chrome.tabs.get(tabId).catch(noop))?.url || (await docAddressOf(tabId));
  if (url === undefined) throw new Error(TAB_UNSEEN);
  if (onPairedServer(url, own)) throw new Error(OWN_PAGE);
  return s;
}
const hoverExclude = (s: Stored): string[] => { try { const p = serverPattern(boundHttps(s) ?? ""); return p ? [p] : []; } catch { return []; } };

chrome.action.onClicked.addListener((tab) => void chrome.sidePanel.open({ windowId: tab.windowId }));
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(noop);
chrome.runtime.onInstalled.addListener(() => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({ id: "save-image", title: "Stash image to Stash House", contexts: ["image"] });
    chrome.contextMenus.create({ id: "save-video", title: "Stash video to Stash House", contexts: ["video"] });
    chrome.contextMenus.create({ id: "save-link", title: "Stash page to Stash House", contexts: ["page", "link"] });
    chrome.contextMenus.create({ id: "find-similar", title: "Find similar in Stash House", contexts: ["image"] });
  });
  void reconcileHover().catch(noop); void migrate().catch(noop);
});
chrome.contextMenus.onClicked.addListener((info, tab) => void (async () => {
  if (info.menuItemId === "find-similar") return findSimilarFromMenu(info, tab);
  const s = await load(), own = boundHttps(s);
  const base = { pageUrl: info.pageUrl ?? tab?.url ?? "", pageTitle: tab?.title ?? "", boardId: s.defaultBoardId ?? undefined, method: "menu" as const, docUrl: info.frameUrl ?? info.pageUrl };
  try {
    const seen = [tab?.url, info.pageUrl, info.frameUrl];
    if (own && !tab?.url && !info.pageUrl) seen.push(tab?.id === undefined ? undefined : await docAddressOf(tab.id));
    if (own && !seen.some(Boolean)) throw new Error(TAB_UNSEEN);
    if (seen.some((u) => onPairedServer(u, own))) throw new Error(OWN_PAGE);
    const cl = clientOf(await bound(s)), mediaKind = info.menuItemId === "save-video" ? "video" : info.menuItemId === "save-image" ? "image" : null;
    if (mediaKind && info.srcUrl && tab?.id !== undefined)
      await saveOne({ tabId: tab.id, frameId: info.frameId ?? 0 }, { url: info.srcUrl, kind: mediaKind, w: 0, h: 0, alt: "", ...(info.linkUrl ? { link: info.linkUrl } : {}) }, base, cl);
    else if (mediaKind === "video") throw new Error("No video address");
    else await cl.save({ ...sent(base), kind: "link", assetUrl: info.linkUrl, clientSaveId: crypto.randomUUID(), extVersion: VERSION }, null);
    await badge(tab?.id, "✓", "#1d9e55");
  } catch (e) { await badge(tab?.id, "!", "#e5484d", e instanceof AccessError ? e.menuMessage : e instanceof Error ? e.message : "Stash failed"); }
})());
/**
 * Find similar: reads the image exactly as stashing would, holds it on the paired server as a short-lived query and opens
 * that server's search. It never stashes: no call here reaches /api/ext/saves, and every failure ends with a message.
 */
async function findSimilarFromMenu(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) {
  try {
    const s = await load();
    if (!s.token) throw new Error(NOT_PAIRED_FIND);
    if (!info.srcUrl || tab?.id === undefined) throw new Error("No image address to search with");
    const cl = clientOf(await bound(s));
    let got: Awaited<ReturnType<typeof acquireImage>>;
    try { got = await acquireImage({ tabId: tab.id, frameId: info.frameId ?? 0 }, { url: info.srcUrl, kind: "image", w: 0, h: 0, alt: "" }); }
    catch (e) { throw e instanceof AccessError || (e instanceof MediaError && /larger than|own Stash House|SVG/.test(e.message)) ? e : new Error(`${UNREADABLE_FIND} (${e instanceof Error ? e.message : "unknown error"})`); }
    if (got.file.size > QUERY_MAX_BYTES) throw new Error(TOO_LARGE_FIND);
    const type = queryImageType(new Uint8Array(await got.file.slice(0, 32).arrayBuffer()));
    if (!type) throw new Error(UNREADABLE_FIND);
    let id: string;
    try { id = await cl.imageQuery(got.file, type); }
    catch (e) {
      if (e instanceof ApiError && e.status === 401) throw new Error(PAIRING_ENDED_FIND);
      if (e instanceof ApiError && e.status === 413) throw new Error(TOO_LARGE_FIND);
      if (e instanceof ApiError && e.status === 415) throw new Error(UNREADABLE_FIND);
      throw e;
    }
    await chrome.tabs.create({ url: `${cl.server}/search?imageQueryId=${id}` });
    await badge(tab.id, "✓", "#1d9e55");
  } catch (e) { await badge(tab?.id, "!", "#e5484d", e instanceof AccessError ? findAccessMessage(e.origin) : e instanceof Error ? e.message : "Find similar failed"); }
}
const QUERY_MAX_BYTES = 20 * 1024 * 1024;
const findAccessMessage = (origin: string) => { const host = origin.replace(/^https:\/\/|\/\*$/g, ""); return `Chrome blocked reading this image from ${host}. Allow the Saver to read ${host} in Chrome's site settings, then try again.`; };
const NOT_PAIRED_FIND = "Connect the Saver to your Stash House first: open the Saver panel and pair.";
const PAIRING_ENDED_FIND = "This pairing has ended. Open the Saver panel and pair again.";
const TOO_LARGE_FIND = "This image is larger than 20 MB, too large to search with.";
const UNREADABLE_FIND = "Could not read this image to search with";
/** PNG, JPEG, GIF, WebP or AVIF by their first bytes: the kinds the server holds for a search. */
function queryImageType(b: Uint8Array): string | null {
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (b[0] === 0x89 && ascii(1, 3) === "PNG") return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (ascii(4, 4) === "ftyp" && /^avi[fs]$/.test(ascii(8, 4))) return "image/avif";
  return null;
}
const badgeTimers = new Map<number, ReturnType<typeof setTimeout>>();
const clearBadgeTimer = (tabId: number) => {
  const timer = badgeTimers.get(tabId);
  if (timer !== undefined) { clearTimeout(timer); badgeTimers.delete(tabId); }
};
async function badge(tabId: number | undefined, text: string, color: string, why?: string) {
  if (tabId === undefined) return;
  clearBadgeTimer(tabId);
  const defaultTitle = chrome.runtime.getManifest().action?.default_title ?? "Stash House Saver";
  await chrome.action.setBadgeBackgroundColor({ color, tabId });
  await chrome.action.setBadgeText({ text, tabId });
  await chrome.action.setTitle({ title: why ? `Stash House Saver: ${why.slice(0, 200)}` : defaultTitle, tabId });
  const timer = setTimeout(() => {
    if (badgeTimers.get(tabId) !== timer) return;
    badgeTimers.delete(tabId);
    void chrome.action.setBadgeText({ text: "", tabId });
    void chrome.action.setTitle({ title: defaultTitle, tabId });
  }, 3000);
  badgeTimers.set(tabId, timer);
}

async function bytesOf(t: Target, url: string, kind: MediaKind, max = mediaMaxFor(kind), signal?: AbortSignal, timeoutMs = MEDIA_TIMEOUT_MS): Promise<Blob> {
  if (onPairedServer(url, boundHttps(await load()))) throw new MediaError("Refused: this file is on your own Stash House", true);
  return readMedia(url, { kind, max, signal, timeoutMs, inPage: async (u, pageMax, left) => (await execAt(t, fetchInPage, [u, pageMax, left, kind === "video"])) ?? { error: "no result" } });
}

const oneVideoAtATime = serialQueue();
const VERDICT: Record<Exclude<VideoFileVerdict, "clear">, string> = {
  protected: PROTECTED_VIDEO, streamed: STREAMED_VIDEO, incomplete: "Video download was incomplete",
  unconfirmed: "Could not confirm the whole video arrived", unsupported: "Unsupported video encoding", unknown: "Not a whole mp4, webm or mov file",
};
async function checkOnPage(t: Target, url: string) {
  let found: Candidate[];
  try { found = (await execAt(t, scanPage, [url]))?.items ?? []; } catch { throw new MediaError("Could not check the video on the page: scan again", true); }
  const blocked = found.find((v) => v.blocked)?.blocked;
  if (blocked) throw new MediaError(blocked, true);
  if (!found.length || found.some((v) => v.url !== url)) throw new MediaError("The video is no longer on the page: scan again", true);
}

type Base = { pageUrl: string; pageTitle: string; boardId?: string; method: SaveMethod; docUrl?: string; clientSaveId?: string };
const sent = ({ docUrl: _doc, clientSaveId: _id, ...rest }: Base) => rest;
const pageFor = (base: Base, link: string | undefined) => (!link || !base.docUrl ? base.pageUrl : ((p) => (p === base.docUrl ? base.pageUrl : p))(sourcePage(link, base.docUrl)));

const SCAN_KEY = "scanDocs", scanDocQueue = serialQueue();
type ScanDoc = { documentId: string; url: string; at: number };
const scanDocs = async () => { const got = (await chrome.storage.session.get(SCAN_KEY).catch(() => ({}) as Record<string, unknown>))[SCAN_KEY]; return got && typeof got === "object" ? (got as Record<string, ScanDoc>) : {}; };
const editScanDocs = (f: (m: Record<string, ScanDoc>) => void) => scanDocQueue(async () => { const m = await scanDocs(); f(m); await chrome.storage.session.set({ [SCAN_KEY]: m }); }).catch(noop);
const recordScan = (tabId: number, documentId: string | undefined, url: unknown) =>
  !documentId || typeof url !== "string" || url.length > 2048 ? Promise.resolve() : editScanDocs((m) => {
    m[String(tabId)] = { documentId, url, at: Date.now() };
    for (const old = Object.keys(m).sort((a, b) => m[a]!.at - m[b]!.at); old.length > 64; ) delete m[old.shift()!];
  });
const forgetScan = (tabId: number) => editScanDocs((m) => void delete m[String(tabId)]);
chrome.tabs.onRemoved.addListener((tabId) => { clearBadgeTimer(tabId); void forgetScan(tabId); });
chrome.tabs.onUpdated.addListener((tabId, c) => { if (c.url !== undefined || c.status === "loading") void forgetScan(tabId); });

async function scannedDocUrl(tabId: number, documentId: unknown): Promise<string | undefined> {
  if (typeof documentId !== "string") return undefined;
  const rec = (await scanDocs())[String(tabId)];
  if (rec?.documentId === documentId) return (await chrome.tabs.get(tabId).catch(noop))?.url === rec.url ? rec.url : undefined;
  const url = await execAt({ tabId, documentId }, docAddress).catch(noop);
  return typeof url === "string" && /^https?:\/\//i.test(url) && url.length <= 2048 ? url : undefined;
}

function docAlive(): boolean { return true; }
async function scanVerdict(tabId: number, windowId: unknown, documentId: unknown): Promise<ScanVerdict> {
  if (typeof documentId !== "string" || !documentId || typeof windowId !== "number") return "stale";
  const tab = await chrome.tabs.get(tabId).catch(noop);
  if (!tab || tab.active !== true || tab.windowId !== windowId) return "stale";
  let main: chrome.scripting.InjectionResult<boolean>[];
  try { main = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: docAlive, injectImmediately: true }); }
  catch {
    try { await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: docAlive, injectImmediately: true }); return "stale"; }
    catch (e) { return /no document with id/i.test(e instanceof Error ? e.message : String(e)) ? "stale" : "noAccess"; }
  }
  const [top] = main;
  if (!(main.length === 1 && top?.frameId === 0 && top.documentId === documentId && top.result === true)) return "stale";
  const after = await chrome.tabs.get(tabId).catch(noop);
  return after?.active === true && after.windowId === windowId ? "ok" : "stale";
}

const originPattern = (url: string) => { const u = new URL(url); return `${u.protocol}//${u.hostname}/*`; };
class AccessError extends Error {
  readonly menuMessage: string; readonly origin: string;
  constructor(origin: string, host: string) {
    super(`Chrome blocked reading this file from ${host}. Use "Always allow Saver to read ${host}" to retry.`);
    this.origin = origin; this.menuMessage = `Chrome blocked reading this file from ${host}. Stash it from the Saver panel to allow that site.`;
  }
}
const networkFailure = (e: unknown) => e instanceof Error && !(e instanceof MediaError) && /^Could not read the \w+ \((?!HTTP )/.test(e.message);

const SVG_MAX_SIDE = 4096, PNG_MAX_BYTES = 25 * 1024 * 1024, PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SVG_TIMEOUT_MS = 5000, SVG_ABANDONED_LOCK_MS = 15_000;
let svgTail: Promise<void> = Promise.resolve();
const svgRefused = () => new MediaError(SVG_REFUSED, true);
type SvgSource = { index: number; hash: number } | { text: string };
async function svgPng(t: Target, source: SvgSource, size: (w: number, h: number) => { w: number; h: number }, signal?: AbortSignal): Promise<{ blob: Blob; w: number; h: number }> {
  const prev = svgTail;
  let release!: () => void, timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  let acquired = false, abandoned = false, timedOut = false;
  let work: Promise<{ blob: Blob; w: number; h: number }> | undefined;
  svgTail = new Promise<void>((r) => (release = r));
  const cancelled = new Promise<never>((_, rej) => {
    onAbort = () => { abandoned = true; rej(new MediaError("Cancelled: a newer scan", true)); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
  });
  cancelled.catch(noop);
  try {
    await Promise.race([prev, cancelled]);
    acquired = true;
    const late = new Promise<never>((_, rej) => {
      timer = setTimeout(() => { timedOut = true; abandoned = true; rej(svgRefused()); }, SVG_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    work = drawSvg(t, source, size, () => abandoned);
    late.catch(noop); work.catch(noop);
    return await Promise.race([work, late, cancelled]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (timedOut) release();
    else if (work) {
      let released = false;
      let lockTimer: ReturnType<typeof setTimeout> | undefined;
      const unlock = () => {
        if (released) return;
        released = true;
        clearTimeout(lockTimer);
        release();
      };
      lockTimer = setTimeout(unlock, SVG_ABANDONED_LOCK_MS);
      (lockTimer as { unref?: () => void }).unref?.();
      void work.then(unlock, unlock);
    } else if (acquired) release();
    else void prev.then(release, release);
  }
}
async function drawSvg(t: Target, source: SvgSource, size: (w: number, h: number) => { w: number; h: number }, isAbandoned: () => boolean) {
  if (isAbandoned()) throw svgRefused();
  const got = await execAt(t, rebuildSvg, "text" in source ? [-1, 0, source.text] : [source.index, source.hash, null]);
  if (isAbandoned()) throw svgRefused();
  if (!got) throw new MediaError("Could not read the SVG: scan again", true);
  if ("error" in got) throw new MediaError(got.error, true);
  if ("refused" in got || svgRefusal(got.svg) || !(got.w > 0 && got.h > 0) || got.w > SVG_MAX_SIDE || got.h > SVG_MAX_SIDE) throw svgRefused();
  const want = size(got.w, got.h);
  if (want.w > 2048 || want.h > 2048) throw svgRefused();
  const png = await execAt(t, svgToPng, [got.svg, want.w, want.h]);
  if (isAbandoned()) throw svgRefused();
  if (!png || "error" in png) throw new MediaError(png?.error ?? "Could not draw the SVG", true);
  if (typeof png.b64 !== "string" || png.b64.length > Math.ceil(PNG_MAX_BYTES / 3) * 4) throw svgRefused();
  const buf = fromBase64(png.b64), dims = imageSize(buf);
  if (buf.length > PNG_MAX_BYTES || PNG_SIGNATURE.some((b, i) => buf[i] !== b) || !dims || dims.w !== want.w || dims.h !== want.h) throw svgRefused();
  return { blob: new Blob([buf], { type: "image/png" }), w: want.w, h: want.h };
}
async function saveSvg(t: Target, s: { index: number; hash: number; w: number; h: number; link?: string }, base: Base, cl?: Client) {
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
  if (kind === "video") return oneVideoAtATime(async () => {
    await checkOnPage(t, c.url);
    const file = await bytesOf(t, c.url, kind), verdict = await checkVideoFile(file, { lengthVerified: lengthMatched(file) });
    if (verdict !== "clear") throw new MediaError(VERDICT[verdict], true);
    return c0.save(meta, file);
  });
  const got = await acquireImage(t, c);
  meta.assetUrl = got.used;
  if (got.used !== c.url) meta.width = meta.height = undefined;
  return c0.save(got.drawn ? { ...meta, width: got.drawn.w, height: got.drawn.h } : meta, got.file);
}

/**
 * Reads a still image the way stashing does: the best source first, the shown one as a fallback, the page's own copy when
 * a direct read fails, and an SVG file drawn to PNG. Shared by stashing and Find similar so both read the same bytes.
 */
async function acquireImage(t: Target, c: Candidate): Promise<{ file: Blob; used: string; drawn?: { w: number; h: number } }> {
  const first = unwrapNext(c.best ?? c.url, mediaUrlAllowed), deadline = Date.now() + MEDIA_TIMEOUT_MS;
  const left = () => { const ms = deadline - Date.now(); if (ms <= 0) throw new MediaError("Image download timed out", true); return ms; };
  let used = first, file: Blob;
  try {
    try { file = await bytesOf(t, first, "image", undefined, undefined, left()); }
    catch (e) { if (first === c.url || !fallbackAllowed(e)) throw e; used = c.url; file = await bytesOf(t, c.url, "image", undefined, undefined, left()); }
  } catch (e) {
    if (networkFailure(e) && new URL(used).protocol === "https:" && !(await chrome.permissions.contains({ origins: [originPattern(used)] }).catch(() => true))) throw new AccessError(originPattern(used), new URL(used).hostname);
    throw e;
  }
  if (await looksSvg(file)) {
    if (file.size > 1_000_000 || c.w > SVG_MAX_SIDE || c.h > SVG_MAX_SIDE) throw svgRefused();
    const png = await svgPng(t, { text: await file.text() }, (w, h) => rasterSize(c.w && c.h ? c.w : w, c.w && c.h ? c.h : h));
    return { file: png.blob, used, drawn: { w: png.w, h: png.h } };
  }
  return { file, used };
}

type CaptureKind = "visible" | "full" | "region";
interface Captured { blob: Blob; width: number; height: number; scale: number; frames: number; cut: boolean }
let lastCaptureAt = 0;
const capturing = new Set<number>();
function claimCapture(tabId: number): () => void {
  if (capturing.has(tabId)) throw new Error("A capture is already running on this tab. Finish or cancel it first.");
  capturing.add(tabId); let held = true;
  return () => { if (held) capturing.delete(tabId); held = false; };
}
async function tabFacts(tabId: number, windowId: number): Promise<TabFacts> {
  const [[active], [r]] = await Promise.all([chrome.tabs.query({ active: true, windowId }), chrome.scripting.executeScript({ target: { tabId }, func: () => 0 })]);
  return { activeTabId: active?.id, url: active?.url, documentId: r?.documentId };
}
async function grab(windowId: number, guard: TabGuard): Promise<ImageBitmap> {
  await new Promise((r) => setTimeout(r, waitBeforeCapture(lastCaptureAt, Date.now())));
  const url = await guardedGrab(guard, () => chrome.tabs.captureVisibleTab(windowId, { format: "png" }));
  lastCaptureAt = Date.now();
  return createImageBitmap(new Blob([fromBase64(url.slice(url.indexOf(",") + 1))], { type: "image/png" }));
}
async function finishShot(c: OffscreenCanvas, scale: number, frames = 1, cut = false): Promise<Captured> {
  const { blob, step } = await encodeUnder(async (s: (typeof ENCODE_STEPS)[number]) => {
    if (s.scale === 1) return c.convertToBlob({ type: s.type, quality: s.quality });
    const small = new OffscreenCanvas(Math.max(1, Math.round(c.width * s.scale)), Math.max(1, Math.round(c.height * s.scale)));
    small.getContext("2d")!.drawImage(c, 0, 0, small.width, small.height);
    return small.convertToBlob({ type: s.type, quality: s.quality });
  });
  return { blob, width: Math.round(c.width * step.scale), height: Math.round(c.height * step.scale), scale: scale * step.scale, frames, cut };
}
async function captureFull(tabId: number, windowId: number, guard: TabGuard): Promise<Captured> {
  await guard.check();
  const m = (await inPage(tabId, captureStep, ["begin", 0], guard.documentId)) as PageMetrics | null | undefined;
  if (!m) throw new TabChanged();
  try {
    let c: OffscreenCanvas | null = null, g: OffscreenCanvasRenderingContext2D | null = null, ys: number[] = [], drawn = 0, scale = 1, docH = m.docH;
    const reached: number[] = [];
    for (let i = 0; i === 0 || i < ys.length; i++) {
      await guard.check();
      if (i === 1) await inPage(tabId, captureStep, ["hideFixed", 0], guard.documentId);
      const y = await inPage(tabId, captureStep, ["scroll", i === 0 ? 0 : ys[i]!], guard.documentId);
      if (typeof y !== "number") throw new TabChanged();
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
  } finally { await inPage(tabId, captureStep, ["end", 0], guard.documentId).catch(noop); }
}
const drawShot = (frame: ImageBitmap, w: number, h: number, scale: number, sx = 0, sy = 0) => {
  const c = new OffscreenCanvas(w, h); c.getContext("2d")!.drawImage(frame, sx, sy, w, h, 0, 0, w, h); return finishShot(c, scale);
};
async function captureVisible(windowId: number, guard: TabGuard): Promise<Captured> {
  const frame = await grab(windowId, guard);
  try { return await drawShot(frame, frame.width, frame.height, 1); } finally { frame.close(); }
}
async function captureRegion(tabId: number, windowId: number, guard: TabGuard): Promise<Captured | null> {
  const r = await guardedPick(guard, () => inPage(tabId, pickRegion, []), () => inPage(tabId, cancelPick, []));
  if (!r) return null;
  const frame = await grab(windowId, guard);
  try { const scale = frame.height / r.viewH, crop = cropRect(r, scale, frame.width, frame.height); return crop ? await drawShot(frame, crop.w, crop.h, scale, crop.x, crop.y) : null; }
  finally { frame.close(); }
}
async function captureAndSave(tabId: number, kind: CaptureKind, panel?: Extract<Msg, { type: "capture" }>): Promise<({ item: SavedItem } & Omit<Captured, "blob">) | null> {
  const release = claimCapture(tabId);
  try {
    const before = await refuseOwnPage(tabId), boardId = panel ? panel.boardId : before.defaultBoardId ?? undefined, b = await bound(before), tab = await chrome.tabs.get(tabId);
    let shot: Captured | null;
    try {
      const guard = await tabGuard(tabId, () => tabFacts(tabId, tab.windowId), tabWatch(tabId, tab.windowId, chrome.tabs));
      try { shot = kind === "full" ? await captureFull(tabId, tab.windowId, guard) : kind === "region" ? await captureRegion(tabId, tab.windowId, guard) : await captureVisible(tab.windowId, guard); }
      finally { guard.release(); }
    } catch (e) { if (e instanceof Error && /activeTab|permission|Cannot access/i.test(e.message)) throw new Error(TAB_UNSEEN); throw e; }
    release();
    if (!shot) return null;
    const { blob, ...facts } = shot;
    const item = await clientOf(b).save({ kind: "image", pageUrl: tab.url ?? "", pageTitle: tab.title ?? "", boardId, method: `capture-${kind}`, width: facts.width, height: facts.height, clientSaveId: crypto.randomUUID(), extVersion: VERSION }, blob);
    if (panel) await rememberAfterSave(before, b, boardId, panel.boardTitle);
    return { item, ...facts };
  } finally { release(); }
}
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "capture-region" && tab?.id !== undefined)
    void captureAndSave(tab.id, "region").then((s) => s && badge(tab.id, "✓", "#1d9e55"), (e) => badge(tab.id, "!", "#e5484d", e instanceof Error && e.message === OWN_PAGE ? OWN_PAGE : undefined));
});

const hoverRegistered = async () => (await chrome.scripting.getRegisteredContentScripts({ ids: [HOVER_SCRIPT_ID] })).length > 0;
const hoverWanted = async () => { const s = await load(); return s.hover === true && !!s.token && (await chrome.permissions.contains({ origins: HOVER_ORIGINS })); };
const notifyHover = async (type: "stash-hover-teardown" | "stash-hover-destination-changed") => {
  for (const t of await chrome.tabs.query({ url: HOVER_ORIGINS })) if (t.id !== undefined) await chrome.tabs.sendMessage(t.id, { type }).catch(noop);
};
const hoverQueue = serialQueue();
const reconcileHover = () => hoverQueue(async (): Promise<{ on: boolean }> => {
  const want = await hoverWanted(), [cur] = await chrome.scripting.getRegisteredContentScripts({ ids: [HOVER_SCRIPT_ID] }), step = reconcile(want, !!cur), s = await load(), exclude = hoverExclude(s);
  if (step === "none" && want && cur && ((cur.excludeMatches ?? []).join() !== exclude.join() || cur.persistAcrossSessions === false))
    await chrome.scripting.updateContentScripts([{ id: HOVER_SCRIPT_ID, excludeMatches: exclude, persistAcrossSessions: true }]);
  if (step === "register") {
    await chrome.scripting.registerContentScripts([{ id: HOVER_SCRIPT_ID, js: ["hover.js"], matches: HOVER_ORIGINS, ...(exclude.length ? { excludeMatches: exclude } : {}), runAt: "document_idle", allFrames: false, persistAcrossSessions: true }]);
    for (const t of await chrome.tabs.query({ url: HOVER_ORIGINS })) if (t.id !== undefined && !onPairedServer(t.url, boundHttps(s))) await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["hover.js"] }).catch(noop);
  } else if (step === "unregister") { await chrome.scripting.unregisterContentScripts({ ids: [HOVER_SCRIPT_ID] }); await notifyHover("stash-hover-teardown"); }
  return { on: want };
});
chrome.runtime.onStartup.addListener(() => void reconcileHover().catch(noop));
chrome.runtime.onStartup.addListener(() => void migrate().catch(noop));
chrome.permissions.onRemoved.addListener(() => void reconcileHover().catch(noop));

async function rememberBoard(s: Stored, id?: string | null, title?: string) {
  const name = title ?? (id === s.defaultBoardId ? s.defaultBoardTitle : null);
  if (id === s.defaultBoardId && name === s.defaultBoardTitle) return;
  if (id) await local.set({ defaultBoardId: id, defaultBoardTitle: name ?? null, recentBoardIds: [...new Set([id, ...(s.defaultBoardId ? [s.defaultBoardId] : []), ...(s.recentBoardIds ?? [])])].slice(0, 100) });
  else if (id === null) await local.set({ defaultBoardId: null, defaultBoardTitle: null });
  else await local.remove(["defaultBoardId", "defaultBoardTitle", "recentBoardIds"]);
  if (s.hover) void notifyHover("stash-hover-destination-changed").catch(noop);
}
const withSamePairing = <T>(at: Bound, fn: (cur: Stored) => Promise<T>) => pairing.run(async () => { const cur = await load(); return samePairing(cur, at) ? fn(cur) : undefined; });
const rememberAfterSave = (before: Stored, at: Bound, id?: string, title?: string) =>
  !id || (id === before.defaultBoardId && before.defaultBoardTitle) ? Promise.resolve() : withSamePairing(at, async (cur) => { if (cur.defaultBoardId === before.defaultBoardId && cur.defaultBoardTitle === before.defaultBoardTitle) await rememberBoard(cur, id, title); });

let lookup: { at: Bound; id: string; pending: Promise<void> } | undefined;
async function hoverDestination(s: Stored, at: Bound): Promise<HoverDestination> {
  const id = s.defaultBoardId;
  if (id && !s.defaultBoardTitle) {
    if (!lookup || lookup.id !== id || !samePairing(s, lookup.at)) {
      const pending = clientOf(at).boards().then((list) => withSamePairing(at, async (cur) => {
        const board = cur.defaultBoardId === id && !cur.defaultBoardTitle ? list.find((b) => b.id === id) : undefined;
        if (board) await rememberBoard(cur, id, board.title);
      })).then(noop).finally(() => { if (lookup?.pending === pending) lookup = undefined; });
      lookup = { at, id, pending };
    }
    await lookup.pending; s = await load();
    if (!samePairing(s, at)) throw new PairingChanged(PAIRING_CHANGED);
  }
  if (!s.defaultBoardId) return null;
  if (!s.defaultBoardTitle) throw new Error("Check the board in the side panel.");
  return { id: s.defaultBoardId, title: s.defaultBoardTitle };
}

async function handleContent(msg: unknown, tab: chrome.tabs.Tab, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const type = (msg as { type?: unknown } | null)?.type, save = asHoverSave(msg), svg = save ? null : asHoverSvg(msg);
  let s = await load();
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
    const boards = await clientOf(b).boards();
    s = await pairing.run(async () => {
      const cur = await load();
      if (!samePairing(cur, b) || !(await hoverWanted())) throw new PairingChanged(PAIRING_CHANGED);
      checkDestination(cur, (msg as { destination?: unknown }).destination);
      if (type === "hover-boards") return cur;
      if (pick === null) await rememberBoard(cur, null);
      else { const board = boards.find((row) => row.id === pick?.id && row.title === pick.title); if (!board) throw new DestinationChanged(); await rememberBoard(cur, board.id, board.title); }
      void chrome.runtime.sendMessage?.({ type: "stash-board-picked" }).catch(noop);
      return load();
    });
    if (type === "hover-boards") return orderBoards(boards, [s.defaultBoardId ?? "", ...(s.recentBoardIds ?? [])]);
  }
  const cl = new BatchClient(b, checkDestination(s, pick === undefined ? (msg as { destination?: unknown }).destination : pick));
  const at: Target = { tabId: tab.id, frameId: sender.frameId ?? 0, documentId: sender.documentId }, clientSaveId = save?.clientSaveId ?? svg?.clientSaveId;
  const base: Base = { pageUrl: tab.url, pageTitle: tab.title ?? "", boardId: s.defaultBoardId ?? undefined, method: "hover", docUrl: sender.url, ...(clientSaveId ? { clientSaveId } : {}) };
  if (svg) return saveSvg(at, svg, base, cl);
  if (!save) throw new Error("Unknown message");
  return saveOne(at, { url: save.url, kind: save.kind, w: save.w, h: save.h, alt: save.alt, ...(save.best ? { best: save.best } : {}), ...(save.link ? { link: save.link } : {}) }, base, cl);
}

const STASH_MAX = 20;
// A batch the worker accepted runs to the end; scanVerdict runs once at acceptance.
async function stashItems(msg: Extract<Msg, { type: "save" }>) {
  const out: { index: number; url: string; item?: SavedItem; error?: string; needsAccess?: string }[] = [], items = msg.items.slice(0, STASH_MAX);
  const before = await refuseOwnPage(msg.tabId), at = await bound(before), cl = new BatchClient(at), verdict = await scanVerdict(msg.tabId, msg.windowId, msg.documentId);
  if (verdict !== "ok") throw new Error(dropLine(verdict));
  const docUrl = items.some((c) => c.link) ? await scannedDocUrl(msg.tabId, msg.documentId) : undefined;
  for (const [index, c] of items.entries()) {
    try {
      if (!samePairing(await load(), at)) throw new PairingChanged(PAIRING_CHANGED);
      out.push({ index, url: c.url, item: await saveOne({ tabId: msg.tabId, documentId: typeof msg.documentId === "string" ? msg.documentId : undefined }, c, { pageUrl: msg.pageUrl, pageTitle: msg.pageTitle, boardId: msg.boardId, method: "panel", docUrl }, cl) });
    } catch (e) {
      if (e instanceof PairingChanged) { for (let i = index; i < items.length; i++) out.push({ index: i, url: items[i]!.url, error: PAIRING_CHANGED }); break; }
      out.push({ index, url: c.url, error: e instanceof Error ? e.message : "Stash failed", ...(e instanceof AccessError ? { needsAccess: e.origin } : {}) });
    }
  }
  for (let i = STASH_MAX; i < msg.items.length; i++) out.push({ index: i, url: msg.items[i]!.url, error: `Not stashed: one stash takes at most ${STASH_MAX} items` });
  await rememberAfterSave(before, at, msg.boardId, msg.boardTitle);
  return out;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function startPair(serverRaw: string) {
  const checked = checkServer(serverRaw);
  if ("error" in checked) throw new Error(checked.error);
  const server = checked.origin, s = await load();
  if (s.token) throw new Error(withRelease(unpairFirst(s.tokenOrigin ?? DEFAULT_SERVER), await releaseServer(server, [s.tokenOrigin, s.pair?.origin], access), server));
  await assertServerAccess(server, access);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32))), challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  let p: Awaited<ReturnType<Client["pairStart"]>>;
  try { p = await new Client(server, null).pairStart(challenge); }
  catch (e) { const r = await releaseServer(server, [s.pair?.origin], access); if (e instanceof Error) e.message = withRelease(e.message, r, server); throw e; }
  await local.set({ serverUrl: server, pair: { pairId: p.pairId, verifier, userCode: p.userCode, expiresAt: p.expiresAt, origin: server } });
  for (const old of new Set([s.pair?.origin, s.serverUrl])) await releaseServer(old, [server], access);
  await chrome.tabs.create({ url: `${server}/connect-extension` });
  return { userCode: p.userCode, expiresAt: p.expiresAt };
}
type Pair = NonNullable<Stored["pair"]>;
const dropAttempt = async (pair: Pair | null): Promise<Release> => { await local.remove("pair"); const s = await load(); return releaseServer(pair?.origin, [s.token ? s.tokenOrigin : null], access); };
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
    await local.set({ token: got.token, tokenId: got.tokenId, expiresAt: got.expiresAt, tokenOrigin: origin, serverUrl: origin });
    await local.remove("pair"); await reconcileHover().catch(noop);
  },
  forget: async (got) => { if ((await load()).tokenId === got.tokenId) await local.remove(["token", "tokenId", "expiresAt"]); await reconcileHover().catch(noop); },
  drop: dropAttempt,
  revoke: (got, pair) => new Client(checkedOrigin(pair.origin), got.token).revokeSelf(),
  cancelOnServer: async (pair) => { const origin = checkedOrigin(pair.origin); return (await hasServerAccess(origin, access)) && new Client(origin, null).pairCancel(pair.pairId, pair.verifier); },
});
const migrate = () => pairing.run(async () => {
  const raw = (await local.get(null)) as Stored, next = bindOrigins(raw);
  const patch: Partial<Stored> = { ...(raw.token && !raw.tokenOrigin && next.tokenOrigin ? { tokenOrigin: next.tokenOrigin } : {}), ...(raw.pair && !raw.pair.origin && next.pair?.origin ? { pair: next.pair } : {}) };
  if (Object.keys(patch).length) await local.set(patch);
});

async function status(ask = true): Promise<object> {
  void migrate().catch(noop);
  let s = await load();
  const stale = s.pair && !(Date.parse(s.pair.expiresAt) > Date.now()) ? s.pair : null;
  if (stale) { await pairing.run(async () => { if ((await load()).pair?.pairId === stale.pairId) await dropAttempt(stale); }); s = await load(); }
  const server = (s.token ? s.tokenOrigin : s.pair?.origin) ?? s.serverUrl ?? DEFAULT_SERVER;
  const base = { server, defaultBoardId: s.defaultBoardId ?? null, pairing: s.pair ? { userCode: s.pair.userCode, expiresAt: s.pair.expiresAt } : null, hover: s.hover === true && (await hoverRegistered().catch(() => false)) };
  if (!s.token) return s.pair?.origin && !(await hasServerAccess(s.pair.origin, access)) ? { ...base, paired: false, noAccess: true, note: accessMissingPending(s.pair.origin) } : { ...base, paired: false };
  if (!s.tokenOrigin || normalServerUrl(s.tokenOrigin) !== s.tokenOrigin) return { ...base, paired: true, offline: true, note: PAIR_AGAIN };
  if (!(await hasServerAccess(s.tokenOrigin, access))) return { ...base, paired: true, noAccess: true, note: accessMissing(s.tokenOrigin) };
  if (!ask) return { ...base, paired: true };
  const checked: Bound = { origin: s.tokenOrigin, token: s.token, tokenId: s.tokenId };
  try { return { ...base, paired: true, expiresAt: (await clientOf(checked).me()).expiresAt }; }
  catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) return { ...base, paired: true, offline: true };
    const released = await withSamePairing(checked, forgetPairing);
    return released === undefined ? status(false) : { ...(await status(false)), note: withRelease("This browser's pairing ended (revoked or expired). Pair again.", released, checked.origin) };
  }
}
async function forgetPairing(s: Stored): Promise<Release> {
  await local.remove(["token", "tokenId", "expiresAt", "tokenOrigin", "pair", "defaultBoardId", "defaultBoardTitle", "recentBoardIds"]);
  await reconcileHover().catch(noop);
  const released = [await releaseServer(s.tokenOrigin, [], access), await releaseServer(s.pair?.origin, [], access)];
  return released.includes("failed") ? "failed" : released[0]!;
}

type Msg =
  | { type: "status" } | { type: "pair"; server: string } | { type: "pollPair" } | { type: "unpair" } | { type: "cancelPair" }
  | { type: "boards"; q?: string } | { type: "defaultBoard" } | { type: "createBoard"; title: string } | { type: "setDefaultBoard"; boardId: string; boardTitle?: string }
  | { type: "scan"; tabId: number; cap?: number } | { type: "scrollStep"; tabId: number; documentId?: string; step: "begin" | "step" | "restore"; y: number }
  | { type: "thumb"; tabId: number; url: string; panel: string; scanId: number; documentId?: string; svg?: { index: number; hash: number } }
  | { type: "cancelThumbs"; panel: string; scanId: number } | { type: "alive"; tabId: number; windowId?: number; documentId?: string }
  | { type: "save"; tabId: number; windowId?: number; documentId?: string; items: Candidate[]; pageUrl: string; pageTitle: string; boardId?: string; boardTitle?: string }
  | { type: "capture"; tabId: number; kind: CaptureKind; boardId?: string; boardTitle?: string } | { type: "setHover"; on: boolean } | { type: "recent" } | { type: "recentThumb"; itemId: string };

async function handle(msg: Msg): Promise<unknown> {
  switch (msg.type) {
    case "status": return status();
    case "pair": return pairing.run(() => startPair(msg.server));
    case "pollPair": return pairing.poll();
    case "unpair": return pairing.run(async () => {
      const s = await load();
      let revoked = !s.token;
      if (s.token) try { await clientOf(await bound(s)).revokeSelf(); revoked = true; } catch (e) { revoked = e instanceof ApiError && e.status === 401; }
      return { ok: true, revoked, released: await forgetPairing(s) };
    });
    case "boards": {
      const before = await load(), at = await bound(before), list = await clientOf(at).boards(msg.q ?? "");
      if (!msg.q) await withSamePairing(at, async (cur) => {
        if (cur.defaultBoardId === null) return;
        const selected = list.find((b) => b.id === cur.defaultBoardId), board = selected ?? list[0];
        if (cur.defaultBoardId === before.defaultBoardId || (selected && !cur.defaultBoardTitle)) await rememberBoard(cur, board?.id, board?.title);
      });
      return list;
    }
    case "defaultBoard": return (await load()).defaultBoardId ?? null;
    case "createBoard": {
      const at = await bound(), board = await clientOf(at).createBoard(msg.title);
      if ((await withSamePairing(at, async (cur) => (await rememberBoard(cur, board.id, board.title), true))) !== true) throw new PairingChanged(PAIRING_CHANGED);
      return board;
    }
    case "setDefaultBoard": await pairing.run(async () => { const cur = await load(); if (cur.token) await rememberBoard(cur, msg.boardId, msg.boardTitle); }); return { ok: true };
    case "scan": {
      try { await refuseOwnPage(msg.tabId); } catch (e) { if (e instanceof Error && e.message === TAB_UNSEEN) return { needsClick: true }; throw e; }
      try {
        const [r] = await chrome.scripting.executeScript({ target: { tabId: msg.tabId }, func: scanPage, args: [null as unknown as undefined, msg.cap === 300 ? 300 : 60] });
        await recordScan(msg.tabId, r?.documentId, (r?.result as ScanResult | undefined)?.pageUrl);
        return { ...(r?.result as ScanResult), documentId: r?.documentId };
      } catch { return { needsClick: true }; }
    }
    case "scrollStep": {
      if (!["begin", "step", "restore"].includes(msg.step)) throw new Error("Unknown step");
      await refuseOwnPage(msg.tabId);
      const y = await execAt({ tabId: msg.tabId, documentId: typeof msg.documentId === "string" ? msg.documentId : undefined }, scrollStep, [msg.step, Number(msg.y) || 0]);
      if (typeof y !== "number" || !Number.isFinite(y)) throw new Error("The page gave no scroll position");
      return y;
    }
    case "thumb": {
      await refuseOwnPage(msg.tabId);
      const signal = scanJobs.of(msg.panel).signal(msg.scanId);
      if (msg.svg) {
        const small = (w: number, h: number) => { const s = Math.min(2, 256 / Math.max(w, h, 1)); return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) }; };
        return thumbDataUrl((await svgPng({ tabId: msg.tabId, documentId: typeof msg.documentId === "string" ? msg.documentId : undefined }, msg.svg, small, signal)).blob);
      }
      return thumbDataUrl(await bytesOf({ tabId: msg.tabId }, msg.url, "image", MEDIA_THUMB_MAX_BYTES, signal));
    }
    case "cancelThumbs": scanJobs.of(msg.panel).cancelBefore(msg.scanId); return { ok: true };
    case "save": return stashItems(msg);
    case "alive": return scanVerdict(msg.tabId, msg.windowId, msg.documentId);
    case "capture": if (!["visible", "full", "region"].includes(msg.kind)) throw new Error("Unknown capture"); return captureAndSave(msg.tabId, msg.kind, msg);
    case "setHover": return setHover(msg.on === true, {
      save: (on) => local.set({ hover: on }),
      reconcile: reconcileHover,
      release: () => chrome.permissions.remove({ origins: HOVER_ORIGINS }),
    });
    case "recent": return (await client()).recent(12);
    case "recentThumb": return thumbDataUrl(await (await client()).cover(msg.itemId, MEDIA_THUMB_MAX_BYTES));
    case "cancelPair": return pairing.cancel();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const reply = (p: Promise<unknown>, extra: (e: unknown) => object) => (
    p.then((data) => sendResponse({ ok: true, data }), (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e), ...extra(e) })), true
  );
  if (sender.id === chrome.runtime.id && sender.tab && !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`))
    return reply(handleContent(msg, sender.tab, sender), (e) => (e instanceof DestinationChanged ? { destinationChanged: true } : {}));
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return;
  return reply(handle(msg as Msg), (e) => ({ status: e instanceof ApiError ? e.status : 0, ...(e instanceof ServerAccessError ? { noServerAccess: true } : {}) }));
});
