/**
 * Saver service worker: the only holder of the token and the only code that calls the Stash House server.
 * The panel talks to it with runtime messages; it never gets the token.
 *
 * Gate 2 (Chrome for Testing 1255, 2026-12-08): opening the side panel through `openPanelOnActionClick` granted no
 * activeTab; `action.onClicked` + `sidePanel.open` did, and the grant on that tab survived a switch to another tab
 * and back. The other tab got no grant. So the icon click opens the panel itself, and a scan of a tab that was never
 * clicked asks the person to click the icon there.
 */
import { ApiError, checkServer, Client, normalServerUrl, type SaveMeta, type SaveMethod, type SavedItem } from "./api";
import { cropRect, encodeUnder, maxDocHeight, planFrames, stitchPlan, waitBeforeCapture, type ENCODE_STEPS } from "./capture.ts";
import { cancelPick, captureStep, pickRegion, type PageMetrics } from "./capture-page.ts";
import {
  asHoverSave,
  asHoverSvg,
  validPickMessage,
  HOVER_ORIGINS,
  HOVER_SCRIPT_ID,
  type HoverDestination,
  PROTECTED_VIDEO,
  rasterSize,
  reconcile,
  setHover,
  sourcePage,
  STREAMED_VIDEO,
  svgRefusal,
  SVG_REFUSED,
  unwrapNext,
} from "./hover-logic.ts";
import { orderBoards } from "./board-menu.ts";
import { PanelScanJobs } from "./jobs";
import { Pairing } from "./pairing.ts";
import {
  accessMissing,
  accessMissingPending,
  assertServerAccess,
  hasServerAccess,
  onPairedServer,
  OWN_PAGE,
  PAIR_AGAIN,
  PAIRING_CHANGED,
  releaseServer,
  ServerAccessError,
  serverPattern,
  TAB_UNSEEN,
  unpairFirst,
  withRelease,
  type AccessDeps,
  type Release,
} from "./server-access.ts";
import { guardedGrab, guardedPick, tabGuard, tabWatch, type TabFacts, type TabGuard } from "./tab-guard.ts";
import { dropLine, type ScanVerdict } from "./scan-life.ts";
import { MEDIA_THUMB_MAX_BYTES, MEDIA_TIMEOUT_MS, MediaError, fallbackAllowed, lengthMatched, mediaMaxFor, mediaUrlAllowed, readMedia, type MediaKind } from "./media";
import { docAddress, fetchInPage, scanPage, scrollStep, svgToPng, type Candidate, type ScanResult } from "./scan";
import { rebuildSvg } from "./svg-rebuild";
import { imageSize, thumbDataUrl } from "./thumb";
import { checkVideoFile, type VideoFileVerdict } from "./video-file";

const DEFAULT_SERVER = "http://127.0.0.1:5340";
const VERSION = chrome.runtime.getManifest().version;
/** Thumbnail downloads by panel scan: a newer scan of the same panel aborts the older ones (review fix 2, 2z W3). */
const scanJobs = new PanelScanJobs();

interface Stored {
  /** The address field's last server (the panel's prefill). Never used to call a server: see tokenOrigin, pair.origin. */
  serverUrl?: string;
  token?: string;
  tokenId?: string;
  expiresAt?: string;
  /** The checked origin that issued the token: every call with the token goes there (fix 1 BLOCK 1). */
  tokenOrigin?: string;
  recentBoardIds?: string[];
  defaultBoardId?: string | null; // null: explicit Library pick. Absent: panel can auto-select.
  defaultBoardTitle?: string | null;
  /** A pending attempt, bound to the checked origin it was started on. */
  pair?: { pairId: string; verifier: string; userCode: string; expiresAt: string; origin?: string };
  /** The hover Save button is on (it also needs the optional host permission and a pairing). */
  hover?: boolean;
  /** QA only: content scripts report per-frame samples of the hover button (docs/qa/design-companion/2f). */
  hoverProbe?: boolean;
  hoverProbeLog?: unknown[];
}
/**
 * Upgrade: a Saver before fix 1 stored the token and a pending attempt with no bound origin; both were made against
 * `serverUrl` (or the default server). That origin is bound to them on read; migrate() writes it once, in the queue.
 */
const legacyOrigin = (s: Stored) => normalServerUrl(s.serverUrl ?? DEFAULT_SERVER) ?? undefined;
function bindOrigins(s: Stored): Stored {
  const out = { ...s };
  if (out.token && !out.tokenOrigin) out.tokenOrigin = legacyOrigin(s);
  if (out.pair && !out.pair.origin) out.pair = { ...out.pair, origin: legacyOrigin(s) };
  return out;
}
const load = async (): Promise<Stored> => bindOrigins((await chrome.storage.local.get(null)) as Stored);
/** A stored origin is used only when it is still a checked server address (else: pair again; nothing is called). */
function checkedOrigin(origin: string | undefined): string {
  if (!origin || normalServerUrl(origin) !== origin) throw new Error(PAIR_AGAIN);
  return origin;
}
/** Host access to an https server (server-access.ts); a loopback server is covered by the manifest. */
const access: AccessDeps = {
  contains: (origins) => chrome.permissions.contains({ origins }),
  remove: (origins) => chrome.permissions.remove({ origins }),
};
/** The credential and the origin bound to it, checked: a valid address that Chrome lets the Saver reach. */
async function bound(s?: Stored): Promise<{ origin: string; token: string; tokenId?: string }> {
  s ??= await load();
  if (!s.token) throw new ApiError(401, "Not paired");
  const origin = checkedOrigin(s.tokenOrigin);
  await assertServerAccess(origin, access, accessMissing);
  return { origin, token: s.token, tokenId: s.tokenId };
}
async function client(): Promise<Client> {
  const b = await bound();
  return new Client(b.origin, b.token);
}
type Bound = Awaited<ReturnType<typeof bound>>;
/** True while the stored credential is still `at`: same token, token id and bound origin. */
const samePairing = (s: Stored, at: Bound) => s.token === at.token && s.tokenId === at.tokenId && s.tokenOrigin === at.origin;
class PairingChanged extends Error {}
class DestinationChanged extends Error {
  constructor() {
    super("The destination changed. Check the new label and click again.");
  }
}
/** Never take the write target from the content script. Its snapshot is only a precondition. */
function checkDestination(s: Stored, shown: unknown): HoverDestination {
  if (!s.defaultBoardId && shown === null) return null;
  const board = shown as Partial<NonNullable<HoverDestination>> | null;
  if (!s.defaultBoardId || !s.defaultBoardTitle || board?.id !== s.defaultBoardId || board.title !== s.defaultBoardTitle) {
    throw new DestinationChanged();
  }
  return { id: s.defaultBoardId, title: s.defaultBoardTitle };
}
/**
 * A batch's client (fix 2 item 1): each save checks, right before it is sent and after its file was prepared, that the
 * pairing the batch started with is still the stored one. Else nothing is sent.
 */
class BatchClient extends Client {
  private readonly at: Bound;
  private readonly hover?: HoverDestination;
  constructor(at: Bound, hover?: HoverDestination) {
    super(at.origin, at.token);
    this.at = at;
    this.hover = hover;
  }
  override async save(meta: SaveMeta, file: Blob | null): Promise<SavedItem> {
    const s = await load();
    if (!samePairing(s, this.at)) throw new PairingChanged(PAIRING_CHANGED);
    if (this.hover !== undefined) checkDestination(s, this.hover);
    return super.save(meta, file);
  }
}
/** The https origin this browser is bound to (its credential's, else its pending attempt's); null on loopback. */
function boundHttps(s: Stored): string | null {
  const o = s.token ? s.tokenOrigin : s.pair?.origin;
  return o?.startsWith("https://") ? o : null;
}
/** The address of a tab's top document, asked from the document when Chrome hides the tab's; undefined when neither answers. */
async function docAddressOf(tabId: number): Promise<string | undefined> {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: docAddress }).catch(() => [] as { result?: unknown }[]);
  return typeof r?.result === "string" && r.result ? r.result : undefined;
}
/**
 * The paired https app's own pages are not stashed from (fix 1 BLOCK 3): checked here, in the worker, against the
 * tab's real address, or its document's own when Chrome hides the tab's. When neither can be read, the work is refused
 * (fix 2 item 2: fail closed). Exact origin (onPairedServer); the hover exclusion is host-wide because Chrome match
 * patterns carry no port. Loopback: unchanged (the media policy). Returns the pairing it decided on: the operation
 * builds its client from that same snapshot.
 */
async function refuseOwnPage(tabId: number): Promise<Stored> {
  const s = await load();
  const own = boundHttps(s);
  if (!own) return s;
  const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url || (await docAddressOf(tabId));
  if (url === undefined) throw new Error(TAB_UNSEEN);
  if (onPairedServer(url, own)) throw new Error(OWN_PAGE);
  return s;
}
/** The hover script never runs on the paired https server (the Stash House app's own pages), as on loopback http. */
const hoverExclude = (s: Stored): string[] => {
  try {
    const p = serverPattern(boundHttps(s) ?? "");
    return p ? [p] : [];
  } catch {
    return [];
  }
};

// --- Panel opening: the click itself opens it, with no await before (a user gesture is needed).
chrome.action.onClicked.addListener((tab) => {
  void chrome.sidePanel.open({ windowId: tab.windowId });
});
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => undefined);

// --- Context menu: right-click an image or a video → stash it to the default board.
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
    const pageUrl = info.pageUrl ?? tab?.url ?? "";
    const base = { pageUrl, pageTitle: tab?.title ?? "", boardId: s.defaultBoardId ?? undefined, method: "menu" as const, docUrl: info.frameUrl ?? info.pageUrl };
    // The clicked frame: a video is checked and read there (review B1).
    const where = (tabId: number): Target => ({ tabId, frameId: info.frameId ?? 0 });
    try {
      const own = boundHttps(s);
      const seen = [tab?.url, info.pageUrl, info.frameUrl];
      // No page address in the click or the tab: the document is asked; when it cannot answer, refused (fix 2 item 2).
      if (own && !tab?.url && !info.pageUrl) seen.push(tab?.id === undefined ? undefined : await docAddressOf(tab.id));
      if (own && !seen.some(Boolean)) throw new Error(TAB_UNSEEN);
      if (seen.some((u) => onPairedServer(u, own))) throw new Error(OWN_PAGE);
      // The client comes from the same snapshot as the decision above.
      const b = await bound(s);
      const cl = new Client(b.origin, b.token);
      if (info.menuItemId === "save-image" && info.srcUrl && tab?.id !== undefined) {
        await saveOne(where(tab.id), { url: info.srcUrl, kind: "image", w: 0, h: 0, alt: "", ...(info.linkUrl ? { link: info.linkUrl } : {}) }, base, cl);
      } else if (info.menuItemId === "save-video") {
        if (!info.srcUrl || tab?.id === undefined) throw new Error("No video address");
        await saveOne(where(tab.id), { url: info.srcUrl, kind: "video", w: 0, h: 0, alt: "", ...(info.linkUrl ? { link: info.linkUrl } : {}) }, base, cl);
      } else {
        await cl.save({ ...sent(base), kind: "link", assetUrl: info.linkUrl, clientSaveId: crypto.randomUUID(), extVersion: VERSION }, null);
      }
      await badge(tab?.id, "✓", "#1d9e55");
    } catch (e) {
      // The reason is the icon's tooltip while the badge shows (review W1).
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

// --- Bytes: page-supplied URLs go only through readMedia (media.ts: destination policy, no token, no redirects).
// A policy, size or cancel refusal is final; only a network failure (mostly CORS) falls back to a fetch from inside the
// page, which is capped at IN_PAGE_MAX_BYTES (25 MB) for any kind.
/** Where a save's page lives: the scanned document, the clicked frame, or the hover script's document. */
type Target = { tabId: number; frameId?: number; documentId?: string };
const injectAt = (t: Target) => (t.documentId ? { tabId: t.tabId, documentIds: [t.documentId] } : { tabId: t.tabId, frameIds: [t.frameId ?? 0] });
async function bytesOf(t: Target, url: string, kind: MediaKind, max = mediaMaxFor(kind), signal?: AbortSignal, timeoutMs = MEDIA_TIMEOUT_MS): Promise<Blob> {
  // A file of the paired https server itself is not read (on loopback the media policy refuses it already).
  if (onPairedServer(url, boundHttps(await load()))) throw new MediaError(OWN_FILE, true);
  return readMedia(url, {
    kind,
    max,
    signal,
    timeoutMs,
    inPage: async (u, pageMax, left) => {
      const [r] = await chrome.scripting.executeScript({ target: injectAt(t), func: fetchInPage, args: [u, pageMax, left, kind === "video"] });
      return r?.result ?? { error: "no result" };
    },
  });
}

const OWN_FILE = "Refused: this file is on your own Stash House";

/** One video in memory at a time, whatever asked for it (panel, menu or hover; review W7). */
let videoTail: Promise<unknown> = Promise.resolve();
function oneVideoAtATime<T>(f: () => Promise<T>): Promise<T> {
  const run = videoTail.then(f, f);
  videoTail = run.catch(() => undefined);
  return run;
}

/**
 * Just before a video is read (review B1): the page is asked again what the video at `url` is now, in the same
 * document or frame. Every video there whose chosen address is `url` (verify V1) must still give it: one that is now
 * protected or streamed refuses with that reason, and none, a different one, or no answer refuses too.
 */
async function checkOnPage(t: Target, url: string): Promise<void> {
  let found: Candidate[];
  try {
    const [r] = await chrome.scripting.executeScript({ target: injectAt(t), func: scanPage, args: [url] });
    found = (r?.result as ScanResult | undefined)?.items ?? [];
  } catch {
    throw new MediaError("Could not check the video on the page: scan again", true);
  }
  const blocked = found.find((v) => v.blocked);
  if (blocked?.blocked) throw new MediaError(blocked.blocked, true);
  if (!found.length || found.some((v) => v.url !== url)) throw new MediaError("The video is no longer on the page: scan again", true);
}
const VERDICT: Record<Exclude<VideoFileVerdict, "clear">, string> = {
  protected: PROTECTED_VIDEO,
  streamed: STREAMED_VIDEO,
  incomplete: "Video download was incomplete",
  unconfirmed: "Could not confirm the whole video arrived",
  unsupported: "Unsupported video encoding",
  unknown: "Not a whole mp4, webm or mov file",
};

/** `docUrl`: the address of the document the candidate came from, as recorded then; none means "never use the link". */
type Base = { pageUrl: string; pageTitle: string; boardId?: string; method: SaveMethod; docUrl?: string; clientSaveId?: string };

/**
 * The page a stash names as its source (capture 2, review W2): the media's nearest link when sourcePage accepts it
 * against the address of the document the media came from (the hover sender's document, the menu's frame, the panel
 * scan's document, recorded by the worker), else the page address it had. A later chrome.tabs.get is never compared.
 */
/** The fields of Base the server gets (docUrl and clientSaveId are handled explicitly). */
const sent = ({ docUrl: _doc, clientSaveId: _id, ...rest }: Base) => rest;
function pageFor(base: Base, link: string | undefined): string {
  if (!link || !base.docUrl) return base.pageUrl;
  const page = sourcePage(link, base.docUrl);
  return page === base.docUrl ? base.pageUrl : page;
}

/**
 * The scanned document of each tab and its address, recorded by the worker at the scan (review W2). Kept in
 * chrome.storage.session (verify BLOCK 3): an MV3 worker stops after ~30 s idle, and a fresh one must still know which
 * document the panel's rows came from. One record per tab, at most SCAN_TABS_MAX tabs, cleared on navigation and close.
 */
const SCAN_KEY = "scanDocs";
const SCAN_TABS_MAX = 64;
type ScanDoc = { documentId: string; url: string; at: number };
async function scanDocs(): Promise<Record<string, ScanDoc>> {
  const got = (await chrome.storage.session.get(SCAN_KEY).catch(() => ({}) as Record<string, unknown>))[SCAN_KEY];
  return got && typeof got === "object" ? (got as Record<string, ScanDoc>) : {};
}
let scanEdits: Promise<void> = Promise.resolve();
/** Edits run one after another, so two scans or a scan and a navigation do not overwrite each other. */
function editScanDocs(f: (m: Record<string, ScanDoc>) => void): Promise<void> {
  scanEdits = scanEdits
    .then(async () => {
      const m = await scanDocs();
      f(m);
      await chrome.storage.session.set({ [SCAN_KEY]: m });
    })
    .catch(() => undefined);
  return scanEdits;
}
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
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url !== undefined || change.status === "loading") void forgetScan(tabId);
});
/**
 * The scanned document's address, or undefined. With a record for this document: its address while the tab is still
 * there. With none (cleared by an in-page address change, or a worker that never saw the scan): the document itself is
 * asked, by its id; a document that is gone cannot answer, and then the link is not used.
 */
async function scannedDocUrl(tabId: number, documentId: unknown): Promise<string | undefined> {
  if (typeof documentId !== "string") return undefined;
  const rec = (await scanDocs())[String(tabId)];
  if (rec?.documentId === documentId) {
    const now = (await chrome.tabs.get(tabId).catch(() => undefined))?.url;
    return now === rec.url ? rec.url : undefined;
  }
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: docAddress });
    const url = r?.result;
    return typeof url === "string" && /^https?:\/\//i.test(url) && url.length <= 2048 ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Live-test fix 2 and its review: is the scanned document still what the person sees? Events are not trusted here
 * (one can be missed), so the worker checks for itself:
 * - the tab still exists, is in the scanned window and is that window's active tab (review BLOCK 2);
 * - a no-op (it reads nothing) run in the tab's CURRENT main frame answers `true` from frame 0 with the scanned
 *   document id. A reload or navigation makes a new document; a replaced tab id is gone (review WARN 2).
 * When the main frame cannot be reached, the scanned document is asked by its id, only to name the reason: Chrome's
 * "No document with id" means it is gone ("stale"); any other refusal means the Saver lost access ("noAccess";
 * review WARN 3). Both refuse the stash. The error texts are Chrome's; this split was not checked in a browser.
 * Both probes inject immediately: by default Chrome waits until the document is idle, and a slow new page would hold
 * the verdict (and the stale grid) until it finished parsing.
 */
function docAlive(): boolean {
  return true;
}
async function scanVerdict(tabId: number, windowId: unknown, documentId: unknown): Promise<ScanVerdict> {
  if (typeof documentId !== "string" || !documentId || typeof windowId !== "number") return "stale";
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab || tab.active !== true || tab.windowId !== windowId) return "stale";
  let main: chrome.scripting.InjectionResult<boolean>[];
  try {
    main = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: docAlive, injectImmediately: true });
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: docAlive, injectImmediately: true });
      return "stale"; // the scanned document answers, but it is not the tab's main document any more
    } catch (e) {
      return /no document with id/i.test(e instanceof Error ? e.message : String(e)) ? "stale" : "noAccess";
    }
  }
  const [top] = main;
  if (!(main.length === 1 && top?.frameId === 0 && top.documentId === documentId && top.result === true)) return "stale";
  // Read again after the probe (verify V1): a switch while the probe ran leaves the first read out of date.
  const after = await chrome.tabs.get(tabId).catch(() => undefined);
  return after?.active === true && after.windowId === windowId ? "ok" : "stale";
}

/** The origin pattern a cross-origin read needs (`https://cdn.example.com/*`), for the panel to ask for (gap 3). */
const originPattern = (url: string) => {
  const u = new URL(url);
  return `${u.protocol}//${u.hostname}/*`;
};
/** A read that neither the worker nor the page could make (no CORS answer) on a site the Saver may not read yet. */
class AccessError extends Error {
  readonly menuMessage: string;
  constructor(
    readonly origin: string,
    host: string,
  ) {
    super(`Chrome blocked reading this file from ${host}. Use "Always allow Saver to read ${host}" to retry.`);
    this.menuMessage = `Chrome blocked reading this file from ${host}. Stash it from the Saver panel to allow that site.`;
  }
}
/** True for a read that failed on the network in both legs (mostly CORS), not on policy, size or an HTTP status. */
const networkFailure = (e: unknown) => e instanceof Error && !(e instanceof MediaError) && /^Could not read the \w+ \((?!HTTP )/.test(e.message);

/** Every SVG is rebuilt and drawn through here (review B1, B2): one at a time, 5 s, abortable, the PNG checked. */
const SVG_RENDER_MS = 5000;
const SVG_MAX_SIDE = 4096;
const SVG_MAX_FILE = 1_000_000;
const PNG_MAX_BYTES = 25 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
let svgTail: Promise<void> = Promise.resolve();
const svgRefused = () => new MediaError(SVG_REFUSED, true);
type SvgSource = { index: number; hash: number } | { text: string };
/**
 * Rebuild an SVG in the page (svg-rebuild.ts: budget, allow-list, references, size) and draw it there to a PNG of
 * `size(w, h)` (the worker cannot decode SVG). Renders queue one behind the other; each has 5 s from its start, after
 * which its result is dropped, it is refused and the next one starts. `signal` (a panel preview of an old scan)
 * stops the wait at once. The PNG must carry the PNG signature, the asked size and at most 25 MB.
 */
async function svgPng(t: Target, source: SvgSource, size: (w: number, h: number) => { w: number; h: number }, signal?: AbortSignal): Promise<{ blob: Blob; w: number; h: number }> {
  const prev = svgTail;
  let release!: () => void;
  svgTail = new Promise<void>((r) => (release = r));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new MediaError("Cancelled: a newer scan", true));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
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
async function drawSvg(t: Target, source: SvgSource, size: (w: number, h: number) => { w: number; h: number }): Promise<{ blob: Blob; w: number; h: number }> {
  const args: [number, number, string | null] = "text" in source ? [-1, 0, source.text] : [source.index, source.hash, null];
  const [r] = await chrome.scripting.executeScript({ target: injectAt(t), func: rebuildSvg, args });
  const got = r?.result as { svg: string; w: number; h: number } | { refused: string } | { error: string } | undefined;
  if (!got) throw new MediaError("Could not read the SVG: scan again", true);
  if ("error" in got) throw new MediaError(got.error, true);
  if ("refused" in got || svgRefusal(got.svg)) throw svgRefused();
  if (!(got.w > 0 && got.h > 0) || got.w > SVG_MAX_SIDE || got.h > SVG_MAX_SIDE) throw svgRefused();
  const want = size(got.w, got.h);
  if (want.w > 2048 || want.h > 2048) throw svgRefused();
  const [p] = await chrome.scripting.executeScript({ target: injectAt(t), func: svgToPng, args: [got.svg, want.w, want.h] });
  const png = p?.result as { b64: string; w: number; h: number } | { error: string } | undefined;
  if (!png || "error" in png) throw new MediaError(png?.error ?? "Could not draw the SVG", true);
  if (typeof png.b64 !== "string" || png.b64.length > Math.ceil(PNG_MAX_BYTES / 3) * 4) throw svgRefused();
  const bin = atob(png.b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  const dims = imageSize(buf);
  if (buf.length > PNG_MAX_BYTES || PNG_SIGNATURE.some((b, i) => buf[i] !== b) || !dims || dims.w !== want.w || dims.h !== want.h) throw svgRefused();
  return { blob: new Blob([buf], { type: "image/png" }), w: want.w, h: want.h };
}
/** Stash an inline <svg> as a PNG (the server accepts no SVG). It has no file address: the page is its source. */
async function saveSvg(t: Target, s: { index: number; hash: number; w: number; h: number; link?: string }, base: Base, cl?: Client): Promise<SavedItem> {
  const c0 = cl ?? (await client());
  const png = await svgPng(t, { index: s.index, hash: s.hash }, rasterSize);
  const meta: SaveMeta = { kind: "image", ...sent(base), pageUrl: pageFor(base, s.link), width: png.w, height: png.h, clientSaveId: base.clientSaveId ?? crypto.randomUUID(), extVersion: VERSION };
  return c0.save(meta, png.blob);
}
const looksSvg = async (b: Blob) => /svg/i.test(b.type) || /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(await b.slice(0, 512).text());

/** `cl`: the client a batch is bound to (fix 1 BLOCK 1); else the current pairing's. */
async function saveOne(t: Target, c: Candidate, base: Base, cl?: Client): Promise<SavedItem> {
  const kind = c.kind === "video" ? "video" : "image";
  if (c.blocked) throw new MediaError(c.blocked, true);
  if (c.svg) return saveSvg(t, { ...c.svg, w: c.w, h: c.h, link: c.link }, base, cl);
  // A streamed address (blob:, MediaSource, an HLS or DASH manifest) from the menu or a hover: named, not fetched.
  if (kind === "video" && (/^(blob|mediasource):/i.test(c.url) || /\.(m3u8|mpd)(?:$|[?#])/i.test(c.url))) throw new MediaError(STREAMED_VIDEO, true);
  const c0 = cl ?? (await client());
  const pageUrl = pageFor(base, c.link);
  const meta: SaveMeta = { kind, ...sent(base), pageUrl, assetUrl: c.url, alt: c.alt || undefined, width: c.w || undefined, height: c.h || undefined, clientSaveId: base.clientSaveId ?? crypto.randomUUID(), extVersion: VERSION };
  if (kind === "image") {
    // Best source (capture 2): the largest srcset or <picture> file, a Next.js optimiser address unwrapped when the
    // inner address passes the policy; when that read fails with a 404, a 410 or on the network, once the address the
    // page showed. Both reads share one deadline (review W1).
    const first = unwrapNext(c.best ?? c.url, mediaUrlAllowed);
    const deadline = Date.now() + MEDIA_TIMEOUT_MS;
    const left = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new MediaError("Image download timed out", true);
      return ms;
    };
    let used = first;
    let file: Blob;
    try {
      try {
        file = await bytesOf(t, first, kind, undefined, undefined, left());
      } catch (e) {
        if (first === c.url || !fallbackAllowed(e)) throw e;
        used = c.url;
        file = await bytesOf(t, c.url, kind, undefined, undefined, left());
      }
    } catch (e) {
      // Only https sites can be allowed (optional_host_permissions); a plain-http read error is said as it is.
      if (networkFailure(e) && new URL(used).protocol === "https:" && !(await chrome.permissions.contains({ origins: [originPattern(used)] }).catch(() => true))) throw new AccessError(originPattern(used), new URL(used).hostname);
      throw e;
    }
    meta.assetUrl = used;
    if (used !== c.url) {
      meta.width = undefined;
      meta.height = undefined;
    }
    if (await looksSvg(file)) {
      // An SVG file: checked, then drawn to a PNG (the server accepts no SVG). The asset address stays the SVG's.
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

// --- Captures (extension.md slice 6): visible area, full page, region. They need the activeTab grant of an icon click
// (or the keyboard command) on that tab, like a scan. Frames come from captureVisibleTab, at most two a second.
export type CaptureKind = "visible" | "full" | "region";
let lastCaptureAt = 0;
/**
 * Tabs with a capture between its start and its screenshot (audit 2 WARN 7): a second one there is refused, so a new
 * region overlay never dims the first one's frame. `claimCapture` returns the release, which only ever frees its own.
 */
const capturing = new Set<number>();
function claimCapture(tabId: number): () => void {
  if (capturing.has(tabId)) throw new Error("A capture is already running on this tab. Finish or cancel it first.");
  capturing.add(tabId);
  let held = true;
  return () => {
    if (held) capturing.delete(tabId);
    held = false;
  };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function inPage<A extends unknown[], T>(tabId: number, func: (...args: A) => T | Promise<T>, args: A): Promise<Awaited<T>> {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return r?.result as Awaited<T>;
}
/** The window's active tab, its URL and the tab's document id (review 2z B1). */
async function tabFacts(tabId: number, windowId: number): Promise<TabFacts> {
  const [active] = await chrome.tabs.query({ active: true, windowId });
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => 0 });
  return { activeTabId: active?.id, url: active?.url, documentId: r?.documentId };
}
async function grab(windowId: number, guard: TabGuard): Promise<ImageBitmap> {
  await sleep(waitBeforeCapture(lastCaptureAt, Date.now()));
  // captureVisibleTab takes the ACTIVE tab's pixels: the guard checks the tab before and after (review 2z B1).
  const url = await guardedGrab(guard, () => chrome.tabs.captureVisibleTab(windowId, { format: "png" }));
  lastCaptureAt = Date.now();
  const bin = atob(url.slice(url.indexOf(",") + 1));
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return createImageBitmap(new Blob([buf], { type: "image/png" }));
}
/** Encode a canvas under the upload cap (PNG first; JPEG and smaller only when the PNG is too big). */
async function encode(c: OffscreenCanvas) {
  return encodeUnder(async (step: (typeof ENCODE_STEPS)[number]) => {
    if (step.scale === 1) return c.convertToBlob({ type: step.type, quality: step.quality });
    const small = new OffscreenCanvas(Math.max(1, Math.round(c.width * step.scale)), Math.max(1, Math.round(c.height * step.scale)));
    small.getContext("2d")!.drawImage(c, 0, 0, small.width, small.height);
    return small.convertToBlob({ type: step.type, quality: step.quality });
  });
}
export interface Captured {
  blob: Blob;
  width: number;
  height: number;
  /** Device pixels per CSS pixel of the capture. */
  scale: number;
  frames: number;
  /** True when the page was taller than a canvas can hold and the bottom was cut. */
  cut: boolean;
}
async function captureFull(tabId: number, windowId: number, guard: TabGuard): Promise<Captured> {
  const m = (await inPage(tabId, captureStep, ["begin", 0])) as PageMetrics;
  try {
    let c: OffscreenCanvas | null = null;
    let g: OffscreenCanvasRenderingContext2D | null = null;
    let ys: number[] = [];
    const reached: number[] = [];
    let drawn = 0;
    let scale = 1;
    let docH = m.docH;
    for (let i = 0; i === 0 || i < ys.length; i++) {
      if (i === 1) await inPage(tabId, captureStep, ["hideFixed", 0]);
      const y = (await inPage(tabId, captureStep, ["scroll", i === 0 ? 0 : ys[i]!])) as number;
      const frame = await grab(windowId, guard);
      try {
        if (i === 0) {
          // The first frame gives the capture's real scale; the plan and canvas follow from it.
          scale = frame.height / m.viewH;
          docH = Math.min(m.docH, maxDocHeight(frame.width, scale));
          ys = planFrames(docH, m.viewH);
          c = new OffscreenCanvas(frame.width, Math.round(docH * scale));
          g = c.getContext("2d");
          if (!g) throw new Error("No canvas");
        }
        reached.push(y);
        const plan = stitchPlan(reached, m.viewH, docH, scale);
        for (const sl of plan.slices.slice(drawn)) g!.drawImage(frame, 0, sl.srcY, frame.width, sl.h, 0, sl.dstY, frame.width, sl.h);
        drawn = plan.slices.length;
      } finally {
        frame.close();
      }
    }
    const { blob, step } = await encode(c!);
    return { blob, width: Math.round(c!.width * step.scale), height: Math.round(c!.height * step.scale), scale: scale * step.scale, frames: reached.length, cut: docH < m.docH };
  } finally {
    await inPage(tabId, captureStep, ["end", 0]).catch(() => undefined);
  }
}
async function captureVisible(windowId: number, guard: TabGuard): Promise<Captured> {
  const frame = await grab(windowId, guard);
  const c = new OffscreenCanvas(frame.width, frame.height);
  c.getContext("2d")!.drawImage(frame, 0, 0);
  frame.close();
  const { blob, step } = await encode(c);
  return { blob, width: Math.round(c.width * step.scale), height: Math.round(c.height * step.scale), scale: step.scale, frames: 1, cut: false };
}
async function captureRegion(tabId: number, windowId: number, guard: TabGuard): Promise<Captured | null> {
  const r = await guardedPick(guard, () => inPage(tabId, pickRegion, []), () => inPage(tabId, cancelPick, []));
  if (!r) return null;
  const frame = await grab(windowId, guard);
  try {
    const scale = frame.height / r.viewH;
    const crop = cropRect(r, scale, frame.width, frame.height);
    if (!crop) return null;
    const c = new OffscreenCanvas(crop.w, crop.h);
    c.getContext("2d")!.drawImage(frame, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
    const { blob, step } = await encode(c);
    return { blob, width: Math.round(crop.w * step.scale), height: Math.round(crop.h * step.scale), scale: scale * step.scale, frames: 1, cut: false };
  } finally {
    frame.close();
  }
}
/** Capture and save. Null when the person cancelled a region. */
async function captureAndSave(tabId: number, kind: CaptureKind, panel?: Extract<Msg, { type: "capture" }>): Promise<({ item: SavedItem } & Omit<Captured, "blob">) | null> {
  const release = claimCapture(tabId);
  try {
    return await captureAndSaveHeld(tabId, kind, release, panel);
  } finally {
    release();
  }
}
async function captureAndSaveHeld(tabId: number, kind: CaptureKind, release: () => void, panel?: Extract<Msg, { type: "capture" }>): Promise<({ item: SavedItem } & Omit<Captured, "blob">) | null> {
  const before = await refuseOwnPage(tabId);
  const boardId = panel ? panel.boardId : before.defaultBoardId ?? undefined;
  const b = await bound(before);
  const c0 = new Client(b.origin, b.token);
  const tab = await chrome.tabs.get(tabId);
  let shot: Captured | null;
  try {
    const guard = await tabGuard(tabId, () => tabFacts(tabId, tab.windowId), tabWatch(tabId, tab.windowId, chrome.tabs));
    try {
      shot = kind === "full" ? await captureFull(tabId, tab.windowId, guard) : kind === "region" ? await captureRegion(tabId, tab.windowId, guard) : await captureVisible(tab.windowId, guard);
    } finally {
      guard.release();
    }
  } catch (e) {
    if (e instanceof Error && /activeTab|permission|Cannot access/i.test(e.message)) throw new Error(TAB_UNSEEN);
    throw e;
  }
  // The screenshot is taken: another capture on this tab may start while this one uploads.
  release();
  if (!shot) return null;
  const { blob, ...facts } = shot;
  const meta: SaveMeta = { kind: "image", pageUrl: tab.url ?? "", pageTitle: tab.title ?? "", boardId, method: `capture-${kind}`, width: facts.width, height: facts.height, clientSaveId: crypto.randomUUID(), extVersion: VERSION };
  const item = await c0.save(meta, blob);
  if (panel) await rememberAfterSave(before, b, boardId, panel.boardTitle);
  return { item, ...facts };
}
// The keyboard command (manifest "capture-region", Alt+Shift+R) grants activeTab like an icon click.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "capture-region" || tab?.id === undefined) return;
  const tabId = tab.id;
  void (async () => {
    try {
      const out = await captureAndSave(tabId, "region");
      if (out) await badge(tabId, "✓", "#1d9e55");
    } catch (e) {
      await badge(tabId, "!", "#e5484d", e instanceof Error && e.message === OWN_PAGE ? OWN_PAGE : undefined);
    }
  })();
});

// --- Hover Save button (slice 2F). Registered as a content script only while it is on, permitted and paired; with it
// off nothing is registered and open tabs are told to remove theirs. Reconciled on startup, install, pair and unpair,
// one change at a time. Scripts already injected in open tabs are not torn down on a new pairing: the worker refuses
// the paired app's own pages (refuseOwnPage, handleContent) instead.
async function hoverRegistered(): Promise<boolean> {
  return (await chrome.scripting.getRegisteredContentScripts({ ids: [HOVER_SCRIPT_ID] })).length > 0;
}
async function hoverWanted(): Promise<boolean> {
  const s = await load();
  return s.hover === true && !!s.token && (await chrome.permissions.contains({ origins: HOVER_ORIGINS }));
}
async function notifyHover(type: "stash-hover-teardown" | "stash-hover-destination-changed") {
  for (const t of await chrome.tabs.query({ url: HOVER_ORIGINS })) {
    if (t.id !== undefined) await chrome.tabs.sendMessage(t.id, { type }).catch(() => undefined);
  }
}
let hoverTail: Promise<unknown> = Promise.resolve();
/** One registration change at a time (fix 1 WARN 3): two reconciles at once must not both register. */
function reconcileHover(): Promise<{ on: boolean }> {
  const run = hoverTail.then(reconcileHoverNow, reconcileHoverNow);
  hoverTail = run.catch(() => undefined);
  return run;
}
async function reconcileHoverNow(): Promise<{ on: boolean }> {
  const want = await hoverWanted();
  const [cur] = await chrome.scripting.getRegisteredContentScripts({ ids: [HOVER_SCRIPT_ID] });
  const step = reconcile(want, !!cur);
  const s = await load();
  const exclude = hoverExclude(s);
  if (step === "none" && want && cur && ((cur.excludeMatches ?? []).join() !== exclude.join() || cur.persistAcrossSessions === false)) {
    // The exclusion follows the bound server. persistAcrossSessions is always sent: an update that leaves it out
    // turns it off in Chrome (review WARN 3).
    await chrome.scripting.updateContentScripts([{ id: HOVER_SCRIPT_ID, excludeMatches: exclude, persistAcrossSessions: true }]);
  }
  if (step === "register") {
    await chrome.scripting.registerContentScripts([{ id: HOVER_SCRIPT_ID, js: ["hover.js"], matches: HOVER_ORIGINS, ...(exclude.length ? { excludeMatches: exclude } : {}), runAt: "document_idle", allFrames: false, persistAcrossSessions: true }]);
    // Tabs already open get it too (errors: pages Chrome does not let extensions touch), except the paired server's.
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

/** Inside the pairing queue. Publish only an invalidation, never a board list or storage changes. */
async function rememberBoard(s: Stored, id?: string | null, title?: string) {
  const name = title ?? (id === s.defaultBoardId ? s.defaultBoardTitle : null);
  if (id === s.defaultBoardId && name === s.defaultBoardTitle) return;
  if (id) {
    const recentBoardIds = [...new Set([id, ...(s.defaultBoardId ? [s.defaultBoardId] : []), ...(s.recentBoardIds ?? [])])].slice(0, 100);
    await chrome.storage.local.set({ defaultBoardId: id, defaultBoardTitle: name ?? null, recentBoardIds });
  } else if (id === null) {
    await chrome.storage.local.set({ defaultBoardId: null, defaultBoardTitle: null });
  } else await chrome.storage.local.remove(["defaultBoardId", "defaultBoardTitle", "recentBoardIds"]);
  if (s.hover) void notifyHover("stash-hover-destination-changed").catch(() => undefined);
}

/** A panel save or capture may finish after a newer pick or an Unpair. Neither should be undone. */
async function rememberAfterSave(before: Stored, at: Bound, id?: string, title?: string) {
  if (!id || (id === before.defaultBoardId && before.defaultBoardTitle)) return;
  await pairing.run(async () => {
    const cur = await load();
    if (samePairing(cur, at) && cur.defaultBoardId === before.defaultBoardId && cur.defaultBoardTitle === before.defaultBoardTitle) {
      await rememberBoard(cur, id, title);
    }
  });
}

// Earlier installs kept only an ID. Share the first lookup across tabs, then use the persisted choice.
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
      })).finally(() => {
        if (lookup?.pending === pending) lookup = undefined;
      });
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

/** Messages from the hover content script: one narrow allow-list, the page facts taken from the sender tab. */
async function handleContent(msg: unknown, tab: chrome.tabs.Tab, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const type = (msg as { type?: unknown } | null)?.type;
  let s = await load();
  if (type === "hover-probe-on") return s.hoverProbe === true;
  if (type === "hover-probe") {
    if (s.hoverProbe !== true) throw new Error("Probe off");
    await chrome.storage.local.set({ hoverProbeLog: [...(s.hoverProbeLog ?? []), msg].slice(-20) });
    return true;
  }
  const save = asHoverSave(msg);
  const svg = save ? null : asHoverSvg(msg);
  if (!save && !svg && type !== "hover-destination" && type !== "hover-boards") throw new Error("Unknown message");
  if (!(await hoverWanted())) throw new Error("Hover stashing is off");
  if (tab.id === undefined || !tab.url || !/^https?:/.test(tab.url)) throw new Error("No page");
  const own = boundHttps(s);
  // The frame's address is needed for the own-page check on an https pairing (fix 2 item 2: fail closed).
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
      // Resolve the choice against the paired server, never use a page-supplied write target.
      if (pick === null) {
        await rememberBoard(cur, null);
      } else {
        const board = boards.find(row => row.id === pick?.id && row.title === pick.title);
        if (!board) throw new DestinationChanged();
        await rememberBoard(cur, board.id, board.title);
      }
      void chrome.runtime.sendMessage?.({ type: "stash-board-picked" }).catch(() => undefined);
      return load();
    });
    if (type === "hover-boards") {
      return orderBoards(boards, [s.defaultBoardId ?? "", ...(s.recentBoardIds ?? [])]);
    }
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
/** The panel's stash of picked items (at most 20); each result carries its item's index (review W8). */
async function stashItems(msg: Extract<Msg, { type: "save" }>) {
  const out: { index: number; url: string; item?: SavedItem; error?: string; needsAccess?: string }[] = [];
  // Only a row with a link needs its document's address; no in-page read otherwise (the video slice's rule).
  const items = msg.items.slice(0, STASH_MAX);
  // The batch is bound to the pairing it started with (fix 1 BLOCK 1), the one the own-page check used: each row is
  // checked again right before it is sent (fix 2 item 1), and the batch stops at the first row that finds it changed.
  const before = await refuseOwnPage(msg.tabId);
  const at = await bound(before);
  const cl = new BatchClient(at);
  // A stash from a scan whose page was reloaded, replaced or left, or is no longer in front: refused whole, before
  // anything is read or sent. A panel save without a document id or window is refused too (review NIT 1).
  // Batch policy (lead's ruling): this check runs once, at acceptance. A batch the worker accepted runs to the end;
  // a later switch or navigation does not stop the rows still to come, and nothing already stashed is undone.
  const verdict = await scanVerdict(msg.tabId, msg.windowId, msg.documentId);
  if (verdict !== "ok") throw new Error(dropLine(verdict));
  const docUrl = items.some((c) => c.link) ? await scannedDocUrl(msg.tabId, msg.documentId) : undefined;
  for (const [index, c] of items.entries()) {
    try {
      if (!samePairing(await load(), at)) throw new PairingChanged(PAIRING_CHANGED);
      out.push({ index, url: c.url, item: await saveOne({ tabId: msg.tabId, documentId: typeof msg.documentId === "string" ? msg.documentId : undefined }, c, { pageUrl: msg.pageUrl, pageTitle: msg.pageTitle, boardId: msg.boardId, method: "panel", docUrl }, cl) });
    } catch (e) {
      if (e instanceof PairingChanged) {
        // This row and every row after it: not sent, not prepared.
        for (const [i, rest] of items.entries()) if (i >= index) out.push({ index: i, url: rest.url, error: PAIRING_CHANGED });
        break;
      }
      // Gap 3: the panel can ask for this one site in the person's click and retry.
      out.push({ index, url: c.url, error: e instanceof Error ? e.message : "Stash failed", ...(e instanceof AccessError ? { needsAccess: e.origin } : {}) });
    }
  }
  // A pick past the cap is not sent: each one is reported, never dropped without a word (audit 2).
  for (const [i, c] of msg.items.entries()) if (i >= STASH_MAX) out.push({ index: i, url: c.url, error: `Not stashed: one stash takes at most ${STASH_MAX} items` });
  await rememberAfterSave(before, at, msg.boardId, msg.boardTitle);
  return out;
}

// --- Pairing (the panel drives the polling while it is open).
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function startPair(serverRaw: string) {
  const checked = checkServer(serverRaw);
  if ("error" in checked) throw new Error(checked.error);
  const server = checked.origin;
  const s = await load();
  // One credential per browser (fix 1 BLOCK 1): a stale panel's Start is refused, and the grant its click asked for
  // is given back unless the paired server or the pending attempt uses the same host.
  if (s.token) {
    const r = await releaseServer(server, [s.tokenOrigin, s.pair?.origin], access);
    throw new Error(withRelease(unpairFirst(s.tokenOrigin ?? DEFAULT_SERVER), r, server));
  }
  // An https server: the panel asked Chrome for its host in the Pair click; without it nothing is sent.
  await assertServerAccess(server, access);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  let p: Awaited<ReturnType<Client["pairStart"]>>;
  try {
    // Checked before anything is stored (asPairStart): a malformed answer leaves no attempt (BLOCK 4).
    p = await new Client(server, null).pairStart(challenge);
  } catch (e) {
    const r = await releaseServer(server, [s.pair?.origin], access);
    if (e instanceof Error) e.message = withRelease(e.message, r, server);
    throw e;
  }
  await chrome.storage.local.set({ serverUrl: server, pair: { pairId: p.pairId, verifier, userCode: p.userCode, expiresAt: p.expiresAt, origin: server } });
  // A replaced attempt or an earlier server on another host: its grant is given back.
  for (const old of new Set([s.pair?.origin, s.serverUrl])) await releaseServer(old, [server], access);
  // The app's fixed approval page on the checked origin; the server's approveUrl is not used (BLOCK 4).
  await chrome.tabs.create({ url: `${server}/connect-extension` });
  return { userCode: p.userCode, expiresAt: p.expiresAt };
}
type Pair = NonNullable<Stored["pair"]>;
/** Forgets an attempt and gives back its grant unless the credential's server uses the same host (WARN 2). */
async function dropAttempt(pair: Pair | null): Promise<Release> {
  await chrome.storage.local.remove("pair");
  const s = await load();
  return releaseServer(pair?.origin, [s.token ? s.tokenOrigin : null], access);
}
/** Poll, Cancel, Start and Unpair run one at a time; a token that arrives after a Cancel is revoked (review 2z W2). */
const pairing = new Pairing<Pair>({
  pending: async () => {
    const s = await load();
    return { pair: s.pair ?? null, paired: !!s.token };
  },
  poll: async (pair) => {
    const origin = checkedOrigin(pair.origin);
    await assertServerAccess(origin, access, accessMissingPending);
    try {
      return await new Client(origin, null).pairPoll(pair.pairId, pair.verifier);
    } catch (e) {
      if (e instanceof ApiError && [403, 404, 410].includes(e.status)) return "closed";
      throw e;
    }
  },
  keep: async (got, pair) => {
    const origin = checkedOrigin(pair.origin);
    await chrome.storage.local.set({ token: got.token, tokenId: got.tokenId, expiresAt: got.expiresAt, tokenOrigin: origin, serverUrl: origin });
    await chrome.storage.local.remove("pair");
    await reconcileHover().catch(() => undefined);
  },
  forget: async (got) => {
    if ((await load()).tokenId === got.tokenId) await chrome.storage.local.remove(["token", "tokenId", "expiresAt"]);
    // keep() registered hover for the token; with it gone the content script goes too.
    await reconcileHover().catch(() => undefined);
  },
  drop: dropAttempt,
  revoke: async (got, pair) => new Client(checkedOrigin(pair.origin), got.token).revokeSelf(),
  // End the request on the server too (review fix 7), so the approval page can no longer approve it; whatever the
  // server says, this browser forgets the attempt. An older server without the cancel route lets it expire. Without
  // access to the server nothing is sent.
  cancelOnServer: async (pair) => {
    const origin = checkedOrigin(pair.origin);
    return (await hasServerAccess(origin, access)) && new Client(origin, null).pairCancel(pair.pairId, pair.verifier);
  },
});
/** Writes the upgrade binding (bindOrigins) once, inside the pairing queue so it cannot overwrite a newer pairing. */
const migrate = () =>
  pairing.run(async () => {
    const raw = (await chrome.storage.local.get(null)) as Stored;
    const next = bindOrigins(raw);
    const patch: Partial<Stored> = {};
    if (raw.token && !raw.tokenOrigin && next.tokenOrigin) patch.tokenOrigin = next.tokenOrigin;
    if (raw.pair && !raw.pair.origin && next.pair?.origin) patch.pair = next.pair;
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  });
chrome.runtime.onStartup.addListener(() => void migrate().catch(() => undefined));
chrome.runtime.onInstalled.addListener(() => void migrate().catch(() => undefined));

/**
 * The panel's view of the pairing. `ask`: the credential is checked with the server. A 401 that belonged to a
 * credential which is no longer the stored one is answered with the status read again after the check, without a
 * second call (fix 2 item 3); never with the old state.
 */
async function status(ask = true): Promise<object> {
  void migrate().catch(() => undefined);
  let s = await load();
  // An attempt that expired while the panel was closed: forgotten, and its grant given back (WARN 2).
  const stale = s.pair && !(Date.parse(s.pair.expiresAt) > Date.now()) ? s.pair : null;
  if (stale) {
    await pairing.run(async () => {
      if ((await load()).pair?.pairId === stale.pairId) await dropAttempt(stale);
    });
    s = await load();
  }
  const server = (s.token ? s.tokenOrigin : s.pair?.origin) ?? s.serverUrl ?? DEFAULT_SERVER;
  const base = { server, defaultBoardId: s.defaultBoardId ?? null, pairing: s.pair ? { userCode: s.pair.userCode, expiresAt: s.pair.expiresAt } : null, hover: s.hover === true && (await hoverRegistered().catch(() => false)) };
  if (!s.token) {
    // A pending https attempt without access: named, and the panel offers Allow again or Cancel (WARN 1).
    if (s.pair?.origin && !(await hasServerAccess(s.pair.origin, access))) return { ...base, paired: false, noAccess: true, note: accessMissingPending(s.pair.origin) };
    return { ...base, paired: false };
  }
  if (!s.tokenOrigin || normalServerUrl(s.tokenOrigin) !== s.tokenOrigin) return { ...base, paired: true, offline: true, note: PAIR_AGAIN };
  // An https server whose host access Chrome no longer holds (hover off takes every https grant, or site
  // settings): said so, and the panel asks again in a click. No call that would fail on CORS.
  if (!(await hasServerAccess(s.tokenOrigin, access))) return { ...base, paired: true, noAccess: true, note: accessMissing(s.tokenOrigin) };
  if (!ask) return { ...base, paired: true };
  const checked: Bound = { origin: s.tokenOrigin, token: s.token, tokenId: s.tokenId };
  try {
    const me = await new Client(checked.origin, checked.token).me();
    return { ...base, paired: true, expiresAt: me.expiresAt };
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) return { ...base, paired: true, offline: true };
    // Only the credential that was checked is forgotten, as Unpair forgets it (fix 2 item 4); a newer one stored
    // meanwhile (another token, token id or origin) stays (BLOCK 1).
    const released = await pairing.run(async () => {
      const now = await load();
      return samePairing(now, checked) ? forgetPairing(now) : null;
    });
    if (released === null) return status(false);
    return { ...(await status(false)), note: withRelease("This browser's pairing ended (revoked or expired). Pair again.", released, checked.origin) };
  }
}
/**
 * Forgets this browser's credential, its pending attempt and its board choice, sets the hover registration to match,
 * and gives back the servers' host access (Unpair, and a 401 on status). Runs inside the pairing queue.
 */
async function forgetPairing(s: Stored): Promise<Release> {
  await chrome.storage.local.remove(["token", "tokenId", "expiresAt", "tokenOrigin", "pair", "defaultBoardId", "defaultBoardTitle", "recentBoardIds"]);
  await reconcileHover().catch(() => undefined);
  const released = [await releaseServer(s.tokenOrigin, [], access), await releaseServer(s.pair?.origin, [], access)];
  return released.includes("failed") ? "failed" : released[0]!;
}

// --- Messages from the panel (only this extension's own pages).
type Msg =
  | { type: "status" }
  | { type: "pair"; server: string }
  | { type: "pollPair" }
  | { type: "unpair" }
  | { type: "boards"; q?: string }
  | { type: "defaultBoard" }
  | { type: "createBoard"; title: string }
  | { type: "setDefaultBoard"; boardId: string; boardTitle?: string }
  | { type: "scan"; tabId: number; cap?: number }
  | { type: "scrollStep"; tabId: number; documentId?: string; step: "begin" | "step" | "restore"; y: number }
  | { type: "thumb"; tabId: number; url: string; panel: string; scanId: number; documentId?: string; svg?: { index: number; hash: number } }
  | { type: "cancelThumbs"; panel: string; scanId: number }
  | { type: "save"; tabId: number; windowId?: number; documentId?: string; items: Candidate[]; pageUrl: string; pageTitle: string; boardId?: string; boardTitle?: string }
  | { type: "alive"; tabId: number; windowId?: number; documentId?: string }
  | { type: "capture"; tabId: number; kind: CaptureKind; boardId?: string; boardTitle?: string }
  | { type: "setHover"; on: boolean }
  | { type: "recent" }
  | { type: "recentThumb"; itemId: string }
  | { type: "cancelPair" };

async function handle(msg: Msg): Promise<unknown> {
  switch (msg.type) {
    case "status":
      return status();
    case "pair":
      return pairing.run(() => startPair(msg.server));
    case "pollPair":
      return pairing.poll();
    case "unpair":
      // In the pairing queue (BLOCK 1): a poll that is out finishes first, so a token it brings back is revoked here.
      return pairing.run(async () => {
        // Revoke on the server first, at the origin bound to the token; whatever happens there (no access, offline),
        // this browser forgets the token (review 1z W7).
        const s = await load();
        let revoked = !s.token;
        if (s.token) {
          try {
            const b = await bound(s);
            await new Client(b.origin, b.token).revokeSelf();
            revoked = true;
          } catch (e) {
            revoked = e instanceof ApiError && e.status === 401; // already revoked or expired
          }
        }
        // After the revoke (it needs the access): the server's host permission is given back, and a pending attempt's.
        return { ok: true, revoked, released: await forgetPairing(s) };
      });
    case "boards": {
      const before = await load();
      const at = await bound(before);
      const list = await new Client(at.origin, at.token).boards(msg.q ?? "");
      if (!msg.q) {
        await pairing.run(async () => {
          const cur = await load();
          if (!samePairing(cur, at)) return;
          if (cur.defaultBoardId === null) return;
          const selected = list.find((b) => b.id === cur.defaultBoardId);
          // A slow list can predate a board just created in another panel.
          if (cur.defaultBoardId !== before.defaultBoardId && (!selected || cur.defaultBoardTitle)) return;
          const board = selected ?? list[0];
          await rememberBoard(cur, board?.id, board?.title);
        });
      }
      return list;
    }
    case "defaultBoard":
      return (await load()).defaultBoardId ?? null;
    case "createBoard": {
      const at = await bound();
      const board = await new Client(at.origin, at.token).createBoard(msg.title);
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
      await pairing.run(async () => {
        const cur = await load();
        if (cur.token) await rememberBoard(cur, msg.boardId, msg.boardTitle);
      });
      return { ok: true };
    case "scan": {
      // Before the try: its catch reads every failure as "click the icon". A tab the Saver cannot see on an https
      // pairing is not scanned; the panel asks for the icon click, as for a scan Chrome refused (fix 2 item 2).
      try {
        await refuseOwnPage(msg.tabId);
      } catch (e) {
        if (e instanceof Error && e.message === TAB_UNSEEN) return { needsClick: true };
        throw e;
      }
      try {
        const cap = msg.cap === 300 ? 300 : 60;
        const [r] = await chrome.scripting.executeScript({ target: { tabId: msg.tabId }, func: scanPage, args: [null as unknown as undefined, cap] }); // Chrome refuses undefined args; scanPage reads null as "no check"
        await recordScan(msg.tabId, r?.documentId, (r?.result as ScanResult | undefined)?.pageUrl);
        return { ...(r?.result as ScanResult), documentId: r?.documentId };
      } catch {
        return { needsClick: true };
      }
    }
    case "scrollStep": {
      // "Scan more" (capture 2): only from the panel's click, in the scanned document.
      if (!["begin", "step", "restore"].includes(msg.step)) throw new Error("Unknown step");
      await refuseOwnPage(msg.tabId);
      const target = typeof msg.documentId === "string" ? { tabId: msg.tabId, documentIds: [msg.documentId] } : { tabId: msg.tabId };
      const [r] = await chrome.scripting.executeScript({ target, func: scrollStep, args: [msg.step, Number(msg.y) || 0] });
      // Last batch W5: no number from the page is a failure, never 0 (0 would pass as "back" for a page at the top).
      const y = r?.result;
      if (typeof y !== "number" || !Number.isFinite(y)) throw new Error("The page gave no scroll position");
      return y;
    }
    case "thumb":
      await refuseOwnPage(msg.tabId);
      // The panel shows page images only through here (same policy, no redirects), never by loading the URL itself.
      // A small re-encoded thumbnail, not the file (review fix 1); a newer scan cancels this download (fix 2).
      // A video's thumbnail is its poster image, asked here by the poster's own address. An inline SVG's is drawn from
      // its checked markup, small.
      if (msg.svg) {
        const at: Target = { tabId: msg.tabId, documentId: typeof msg.documentId === "string" ? msg.documentId : undefined };
        const small = (w: number, h: number) => {
          const scale = Math.min(2, 256 / Math.max(w, h, 1));
          return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
        };
        return thumbDataUrl((await svgPng(at, msg.svg, small, scanJobs.of(msg.panel).signal(msg.scanId))).blob);
      }
      return thumbDataUrl(await bytesOf({ tabId: msg.tabId }, msg.url, "image", MEDIA_THUMB_MAX_BYTES, scanJobs.of(msg.panel).signal(msg.scanId)));
    case "cancelThumbs":
      scanJobs.of(msg.panel).cancelBefore(msg.scanId);
      return { ok: true };
    case "save":
      return stashItems(msg);
    case "alive":
      return scanVerdict(msg.tabId, msg.windowId, msg.documentId);
    case "capture": {
      if (!["visible", "full", "region"].includes(msg.kind)) throw new Error("Unknown capture");
      return captureAndSave(msg.tabId, msg.kind, msg);
    }
    case "setHover": {
      // Turning it on: the panel asked for the host permission in its click handler (a user gesture) first.
      // Off gives the broad host permission back (review 2z W4).
      const out = await setHover(msg.on === true, {
        save: (on) => chrome.storage.local.set({ hover: on }),
        reconcile: reconcileHover,
        release: () => chrome.permissions.remove({ origins: HOVER_ORIGINS }),
      });
      return out;
    }
    case "recent":
      return (await client()).recent(12);
    case "recentThumb":
      // A recent save's cover from the paired server itself, as a data: URL (the panel loads no URL of its own).
      return thumbDataUrl(await (await client()).cover(msg.itemId, MEDIA_THUMB_MAX_BYTES));
    case "cancelPair":
      return pairing.cancel();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The hover content script (this extension's own, in a web page tab): only its narrow message list.
  if (sender.id === chrome.runtime.id && sender.tab && !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) {
    const tab = sender.tab;
    handleContent(msg, tab, sender).then(
      (data) => sendResponse({ ok: true, data }),
      (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e), ...(e instanceof DestinationChanged ? { destinationChanged: true } : {}) }),
    );
    return true;
  }
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return;
  handle(msg as Msg).then(
    (data) => sendResponse({ ok: true, data }),
    (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e), status: e instanceof ApiError ? e.status : 0, ...(e instanceof ServerAccessError ? { noServerAccess: true } : {}) }),
  );
  return true;
});
