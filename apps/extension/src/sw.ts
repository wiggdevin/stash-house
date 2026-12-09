/**
 * Saver service worker: the only holder of the token and the only code that calls the Stash House server.
 * The panel talks to it with runtime messages; it never gets the token.
 *
 * Gate 2 (Chrome for Testing 1255, 2026-12-08): opening the side panel through `openPanelOnActionClick` granted no
 * activeTab; `action.onClicked` + `sidePanel.open` did, and the grant on that tab survived a switch to another tab
 * and back. The other tab got no grant. So the icon click opens the panel itself, and a scan of a tab that was never
 * clicked asks the person to click the icon there.
 */
import { ApiError, Client, normalServerUrl, type SaveMeta, type SaveMethod, type SavedItem } from "./api";
import { cropRect, encodeUnder, maxDocHeight, planFrames, stitchPlan, waitBeforeCapture, type ENCODE_STEPS } from "./capture.ts";
import { cancelPick, captureStep, pickRegion, type PageMetrics } from "./capture-page.ts";
import { asHoverSave, HOVER_ORIGINS, HOVER_SCRIPT_ID, reconcile, setHover } from "./hover-logic.ts";
import { PanelScanJobs } from "./jobs";
import { Pairing } from "./pairing.ts";
import { guardedGrab, guardedPick, tabGuard, tabWatch, type TabFacts, type TabGuard } from "./tab-guard.ts";
import { fetchMedia, MEDIA_MAX_BYTES, MEDIA_THUMB_MAX_BYTES, MEDIA_TIMEOUT_MS, MediaError, mediaUrlAllowed } from "./media";
import { fetchInPage, scanPage, type Candidate, type ScanResult } from "./scan";
import { thumbDataUrl } from "./thumb";

const DEFAULT_SERVER = "http://127.0.0.1:5340";
const VERSION = chrome.runtime.getManifest().version;
/** Thumbnail downloads by panel scan: a newer scan of the same panel aborts the older ones (review fix 2, 2z W3). */
const scanJobs = new PanelScanJobs();

interface Stored {
  serverUrl?: string;
  token?: string;
  tokenId?: string;
  expiresAt?: string;
  defaultBoardId?: string;
  pair?: { pairId: string; verifier: string; userCode: string; expiresAt: string };
  /** The hover Save button is on (it also needs the optional host permission and a pairing). */
  hover?: boolean;
  /** QA only: content scripts report per-frame samples of the hover button (docs/qa/design-companion/2f). */
  hoverProbe?: boolean;
  hoverProbeLog?: unknown[];
}
const load = async (): Promise<Stored> => (await chrome.storage.local.get(null)) as Stored;
const serverOf = (s: Stored) => s.serverUrl ?? DEFAULT_SERVER;
async function client(): Promise<Client> {
  const s = await load();
  if (!s.token) throw new ApiError(401, "Not paired");
  return new Client(serverOf(s), s.token);
}

// --- Panel opening: the click itself opens it, with no await before (a user gesture is needed).
chrome.action.onClicked.addListener((tab) => {
  void chrome.sidePanel.open({ windowId: tab.windowId });
});
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => undefined);

// --- Context menu: right-click an image → save it to the default board.
chrome.runtime.onInstalled.addListener(() => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({ id: "save-image", title: "Save image to Stash House", contexts: ["image"] });
    chrome.contextMenus.create({ id: "save-link", title: "Save page to Stash House", contexts: ["page", "link"] });
  });
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    const s = await load();
    const pageUrl = info.pageUrl ?? tab?.url ?? "";
    const base = { pageUrl, pageTitle: tab?.title ?? "", boardId: s.defaultBoardId, method: "menu" as const };
    try {
      if (info.menuItemId === "save-image" && info.srcUrl && tab?.id !== undefined) {
        await saveOne(tab.id, { url: info.srcUrl, kind: "image", w: 0, h: 0, alt: "" }, base);
      } else {
        await (await client()).save({ ...base, kind: "link", assetUrl: info.linkUrl, clientSaveId: crypto.randomUUID(), extVersion: VERSION }, null);
      }
      await badge(tab?.id, "✓", "#1d9e55");
    } catch {
      await badge(tab?.id, "!", "#e5484d");
    }
  })();
});
async function badge(tabId: number | undefined, text: string, color: string) {
  if (tabId === undefined) return;
  await chrome.action.setBadgeBackgroundColor({ color, tabId });
  await chrome.action.setBadgeText({ text, tabId });
  setTimeout(() => void chrome.action.setBadgeText({ text: "", tabId }), 3000);
}

// --- Bytes: page-supplied URLs go only through fetchMedia (media.ts: destination policy, no token, no redirects).
// A policy refusal is final; only a network failure (mostly CORS) falls back to a fetch from inside the page.
async function bytesOf(tabId: number, url: string, max = MEDIA_MAX_BYTES, signal?: AbortSignal): Promise<Blob> {
  if (!mediaUrlAllowed(url)) throw new MediaError("Refused: the image address is local or private", true);
  try {
    return await fetchMedia(url, { max, signal });
  } catch (e) {
    if (e instanceof MediaError && e.refused) throw e;
  }
  if (signal?.aborted) throw new MediaError("Cancelled", true);
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: fetchInPage, args: [url, max, MEDIA_TIMEOUT_MS] });
  const got = r?.result;
  if (!got || "error" in got) throw new Error(`Could not read the image${got && "error" in got ? ` (${got.error})` : ""}`);
  const bin = atob(got.b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Blob([buf], { type: got.type });
}

type Base = { pageUrl: string; pageTitle: string; boardId?: string; method: SaveMethod };
async function saveOne(tabId: number, c: Candidate, base: Base): Promise<SavedItem> {
  const c0 = await client();
  const file = await bytesOf(tabId, c.url);
  const meta: SaveMeta = { kind: "image", ...base, assetUrl: c.url, alt: c.alt || undefined, width: c.w || undefined, height: c.h || undefined, clientSaveId: crypto.randomUUID(), extVersion: VERSION };
  return c0.save(meta, file);
}

// --- Captures (extension.md slice 6): visible area, full page, region. They need the activeTab grant of an icon click
// (or the keyboard command) on that tab, like a scan. Frames come from captureVisibleTab, at most two a second.
export type CaptureKind = "visible" | "full" | "region";
let lastCaptureAt = 0;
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
async function captureAndSave(tabId: number, kind: CaptureKind, boardId?: string): Promise<({ item: SavedItem } & Omit<Captured, "blob">) | null> {
  const c0 = await client();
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
    if (e instanceof Error && /activeTab|permission|Cannot access/i.test(e.message)) throw new Error("Saver cannot see this tab yet. Click the Saver icon in the toolbar while this tab is open, then try again.");
    throw e;
  }
  if (!shot) return null;
  const { blob, ...facts } = shot;
  const meta: SaveMeta = { kind: "image", pageUrl: tab.url ?? "", pageTitle: tab.title ?? "", boardId, method: `capture-${kind}`, width: facts.width, height: facts.height, clientSaveId: crypto.randomUUID(), extVersion: VERSION };
  return { item: await c0.save(meta, blob), ...facts };
}
// The keyboard command (manifest "capture-region", Alt+Shift+R) grants activeTab like an icon click.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "capture-region" || tab?.id === undefined) return;
  const tabId = tab.id;
  void (async () => {
    try {
      const out = await captureAndSave(tabId, "region", (await load()).defaultBoardId);
      if (out) await badge(tabId, "✓", "#1d9e55");
    } catch {
      await badge(tabId, "!", "#e5484d");
    }
  })();
});

// --- Hover Save button (slice 2F). Registered as a content script only while it is on, permitted and paired; with it
// off nothing is registered and open tabs are told to remove theirs. Reconciled on startup, install and unpair.
async function hoverRegistered(): Promise<boolean> {
  return (await chrome.scripting.getRegisteredContentScripts({ ids: [HOVER_SCRIPT_ID] })).length > 0;
}
async function hoverWanted(): Promise<boolean> {
  const s = await load();
  return s.hover === true && !!s.token && (await chrome.permissions.contains({ origins: HOVER_ORIGINS }));
}
async function tearDownOpenTabs() {
  for (const t of await chrome.tabs.query({ url: HOVER_ORIGINS })) {
    if (t.id !== undefined) await chrome.tabs.sendMessage(t.id, { type: "stash-hover-teardown" }).catch(() => undefined);
  }
}
async function reconcileHover(): Promise<{ on: boolean }> {
  const want = await hoverWanted();
  const step = reconcile(want, await hoverRegistered());
  if (step === "register") {
    await chrome.scripting.registerContentScripts([{ id: HOVER_SCRIPT_ID, js: ["hover.js"], matches: HOVER_ORIGINS, runAt: "document_idle", allFrames: false, persistAcrossSessions: true }]);
    // Tabs already open get it too (errors: pages Chrome does not let extensions touch).
    for (const t of await chrome.tabs.query({ url: HOVER_ORIGINS })) {
      if (t.id !== undefined) await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["hover.js"] }).catch(() => undefined);
    }
  } else if (step === "unregister") {
    await chrome.scripting.unregisterContentScripts({ ids: [HOVER_SCRIPT_ID] });
    await tearDownOpenTabs();
  }
  return { on: want };
}
chrome.runtime.onStartup.addListener(() => void reconcileHover().catch(() => undefined));
chrome.runtime.onInstalled.addListener(() => void reconcileHover().catch(() => undefined));
chrome.permissions.onRemoved.addListener(() => void reconcileHover().catch(() => undefined));

/** Messages from the hover content script: one narrow allow-list, the page facts taken from the sender tab. */
async function handleContent(msg: unknown, tab: chrome.tabs.Tab): Promise<unknown> {
  const type = (msg as { type?: unknown } | null)?.type;
  const s = await load();
  if (type === "hover-probe-on") return s.hoverProbe === true;
  if (type === "hover-probe") {
    if (s.hoverProbe !== true) throw new Error("Probe off");
    await chrome.storage.local.set({ hoverProbeLog: [...(s.hoverProbeLog ?? []), msg].slice(-20) });
    return true;
  }
  const save = asHoverSave(msg);
  if (!save) throw new Error("Unknown message");
  if (!(await hoverWanted())) throw new Error("Hover saving is off");
  if (tab.id === undefined || !tab.url || !/^https?:/.test(tab.url)) throw new Error("No page");
  return saveOne(tab.id, { url: save.url, kind: "image", w: save.w, h: save.h, alt: save.alt }, { pageUrl: tab.url, pageTitle: tab.title ?? "", boardId: s.defaultBoardId, method: "hover" });
}

// --- Pairing (the panel drives the polling while it is open).
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function startPair(serverRaw: string) {
  const server = normalServerUrl(serverRaw);
  if (!server) throw new Error("Server must be http://127.0.0.1:<port> or http://localhost:<port>");
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const p = await new Client(server, null).pairStart(challenge);
  await chrome.storage.local.set({ serverUrl: server, pair: { pairId: p.pairId, verifier, userCode: p.userCode, expiresAt: p.expiresAt } });
  // Open the app's approval page on the same server it answered from.
  const approve = new URL(p.approveUrl);
  await chrome.tabs.create({ url: `${server}${approve.pathname}` });
  return { userCode: p.userCode, expiresAt: p.expiresAt };
}
/** Poll, Cancel and Start run one at a time; a token that arrives after a Cancel is revoked (review 2z W2). */
const pairing = new Pairing<NonNullable<Stored["pair"]>>({
  pending: async () => {
    const s = await load();
    return { pair: s.pair ?? null, paired: !!s.token };
  },
  poll: async (pair) => {
    try {
      return await new Client(serverOf(await load()), null).pairPoll(pair.pairId, pair.verifier);
    } catch (e) {
      if (e instanceof ApiError && [403, 404, 410].includes(e.status)) return "closed";
      throw e;
    }
  },
  keep: async (got) => {
    await chrome.storage.local.set({ token: got.token, tokenId: got.tokenId, expiresAt: got.expiresAt });
    await chrome.storage.local.remove("pair");
  },
  forget: async (got) => {
    if ((await load()).tokenId === got.tokenId) await chrome.storage.local.remove(["token", "tokenId", "expiresAt"]);
  },
  drop: () => chrome.storage.local.remove("pair"),
  revoke: async (got) => new Client(serverOf(await load()), got.token).revokeSelf(),
  // End the request on the server too (review fix 7), so the approval page can no longer approve it; whatever the
  // server says, this browser forgets the attempt. An older server without the cancel route lets it expire.
  cancelOnServer: async (pair) => new Client(serverOf(await load()), null).pairCancel(pair.pairId, pair.verifier),
});

// --- Messages from the panel (only this extension's own pages).
type Msg =
  | { type: "status" }
  | { type: "pair"; server: string }
  | { type: "pollPair" }
  | { type: "unpair" }
  | { type: "boards"; q?: string }
  | { type: "createBoard"; title: string }
  | { type: "setDefaultBoard"; boardId: string }
  | { type: "scan"; tabId: number }
  | { type: "thumb"; tabId: number; url: string; panel: string; scanId: number }
  | { type: "cancelThumbs"; panel: string; scanId: number }
  | { type: "save"; tabId: number; items: Candidate[]; pageUrl: string; pageTitle: string; boardId?: string }
  | { type: "capture"; tabId: number; kind: CaptureKind; boardId?: string }
  | { type: "setHover"; on: boolean }
  | { type: "recent" }
  | { type: "recentThumb"; path: string }
  | { type: "cancelPair" };

async function handle(msg: Msg): Promise<unknown> {
  switch (msg.type) {
    case "status": {
      const s = await load();
      const base = { server: serverOf(s), defaultBoardId: s.defaultBoardId ?? null, pairing: s.pair ? { userCode: s.pair.userCode, expiresAt: s.pair.expiresAt } : null, hover: s.hover === true && (await hoverRegistered().catch(() => false)) };
      if (!s.token) return { ...base, paired: false };
      try {
        const me = await new Client(serverOf(s), s.token).me();
        return { ...base, paired: true, expiresAt: me.expiresAt };
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          await chrome.storage.local.remove(["token", "tokenId", "expiresAt"]);
          return { ...base, paired: false, note: "This browser's pairing ended (revoked or expired). Pair again." };
        }
        return { ...base, paired: true, offline: true };
      }
    }
    case "pair":
      return pairing.run(() => startPair(msg.server));
    case "pollPair":
      return pairing.poll();
    case "unpair": {
      // Revoke on the server first; whatever happens there, this browser forgets the token (review 1z W7).
      const s = await load();
      let revoked = !s.token;
      if (s.token) {
        try {
          await new Client(serverOf(s), s.token).revokeSelf();
          revoked = true;
        } catch (e) {
          revoked = e instanceof ApiError && e.status === 401; // already revoked or expired
        }
      }
      await chrome.storage.local.remove(["token", "tokenId", "expiresAt", "pair", "defaultBoardId"]);
      await reconcileHover().catch(() => undefined);
      return { ok: true, revoked };
    }
    case "boards":
      return (await client()).boards(msg.q ?? "");
    case "createBoard":
      return (await client()).createBoard(msg.title);
    case "setDefaultBoard":
      await chrome.storage.local.set({ defaultBoardId: msg.boardId });
      return { ok: true };
    case "scan": {
      try {
        const [r] = await chrome.scripting.executeScript({ target: { tabId: msg.tabId }, func: scanPage });
        return r?.result as ScanResult;
      } catch {
        return { needsClick: true };
      }
    }
    case "thumb":
      // The panel shows page images only through here (same policy, no redirects), never by loading the URL itself.
      // A small re-encoded thumbnail, not the file (review fix 1); a newer scan cancels this download (fix 2).
      return thumbDataUrl(await bytesOf(msg.tabId, msg.url, MEDIA_THUMB_MAX_BYTES, scanJobs.of(msg.panel).signal(msg.scanId)));
    case "cancelThumbs":
      scanJobs.of(msg.panel).cancelBefore(msg.scanId);
      return { ok: true };
    case "save": {
      const out: { url: string; item?: SavedItem; error?: string }[] = [];
      for (const c of msg.items.slice(0, 20)) {
        try {
          out.push({ url: c.url, item: await saveOne(msg.tabId, c, { pageUrl: msg.pageUrl, pageTitle: msg.pageTitle, boardId: msg.boardId, method: "panel" }) });
        } catch (e) {
          out.push({ url: c.url, error: e instanceof Error ? e.message : "Save failed" });
        }
      }
      if (msg.boardId) await chrome.storage.local.set({ defaultBoardId: msg.boardId });
      return out;
    }
    case "capture": {
      if (!["visible", "full", "region"].includes(msg.kind)) throw new Error("Unknown capture");
      const out = await captureAndSave(msg.tabId, msg.kind, msg.boardId);
      if (out && msg.boardId) await chrome.storage.local.set({ defaultBoardId: msg.boardId });
      return out;
    }
    case "setHover":
      // Turning it on: the panel asked for the host permission in its click handler (a user gesture) first.
      // Off gives the broad host permission back (review 2z W4).
      return setHover(msg.on === true, {
        save: (on) => chrome.storage.local.set({ hover: on }),
        reconcile: reconcileHover,
        release: () => chrome.permissions.remove({ origins: HOVER_ORIGINS }),
      });
    case "recent":
      return (await client()).recent(12);
    case "recentThumb":
      // A recent save's cover from the paired server itself, as a data: URL (the panel loads no URL of its own).
      return thumbDataUrl(await (await client()).media(msg.path, MEDIA_THUMB_MAX_BYTES));
    case "cancelPair":
      return pairing.cancel();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The hover content script (this extension's own, in a web page tab): only its narrow message list.
  if (sender.id === chrome.runtime.id && sender.tab && !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) {
    const tab = sender.tab;
    handleContent(msg, tab).then(
      (data) => sendResponse({ ok: true, data }),
      (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }),
    );
    return true;
  }
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return;
  handle(msg as Msg).then(
    (data) => sendResponse({ ok: true, data }),
    (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e), status: e instanceof ApiError ? e.status : 0 }),
  );
  return true;
});
