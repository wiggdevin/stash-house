/**
 * Saver side panel: pair, pick a board, scan the current tab, save the chosen images, see recent saves.
 * Plain DOM with textContent only (page titles, alt text and board names are data, never HTML).
 * Every save starts from a click here; nothing saves on its own.
 */
import type { BoardRef, SavedItem } from "../api";
import { mediaUrlAllowed } from "../media";
import type { Candidate, ScanResult } from "../scan";
import { HOVER_ORIGINS, HOVER_RELEASE_FAILED } from "../hover-logic.ts";
import { fillCache, keepOnly } from "./cache";

type Reply<T> = { ok: true; data: T } | { ok: false; error: string; status: number };
async function ask<T>(msg: unknown): Promise<T> {
  const r = await chrome.runtime.sendMessage<Reply<T>>(msg);
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

interface Status {
  paired: boolean;
  server: string;
  defaultBoardId: string | null;
  pairing: { userCode: string; expiresAt: string } | null;
  offline?: boolean;
  note?: string;
  /** The hover Save button is on and registered. */
  hover?: boolean;
}

const app = document.getElementById("app")!;
/** Make an element. `props` are DOM properties (style as a string), `dataset` data-* values; text goes in as text. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  const { dataset, ...rest } = props as { dataset?: Record<string, string> };
  Object.assign(n, rest);
  if (dataset) for (const [k, v] of Object.entries(dataset)) n.dataset[k] = v;
  for (const k of kids) n.append(k);
  return n;
}

let status: Status | null = null;
let boards: BoardRef[] = [];
let boardId: string | null = null;
let scan: (ScanResult & { tabId: number; scanId: number }) | null = null;
/** This panel instance: its scan numbers are its own (one panel per window; review 2z W3). */
const PANEL_ID = crypto.randomUUID();
/** Each scan's number: the worker cancels thumbnail downloads of older scans (review fix 2). */
let scanSeq = 0;
/** Bumped by every recent-list load, so an older load's covers never enter the cache. */
let recentGen = 0;
const picked = new Set<string>();
/** Thumbnails by page URL: a data: URL from the service worker, or "" when there is none. */
const thumbs = new Map<string, string>();
let recent: SavedItem[] = [];
/** Recent-save covers by item id: a data: URL from the service worker, or "" when there is none. */
const recentThumbs = new Map<string, string>();
let message = "";
/** The scan and save outcome, in a line kept under the Save button so the panel does not shift (review design/1d WARN 17). */
let pageNote: { text: string; bad: boolean } | null = null;
let error = "";
let busy = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;

async function refresh() {
  try {
    status = await ask<Status>({ type: "status" });
    if (status.note) error = status.note;
    if (status.paired && !status.offline) {
      boards = await ask<BoardRef[]>({ type: "boards" });
      boardId ??= status.defaultBoardId && boards.some((b) => b.id === status!.defaultBoardId) ? status.defaultBoardId : (boards[0]?.id ?? null);
      recent = await ask<SavedItem[]>({ type: "recent" });
      void loadRecentThumbs(recent);
    }
    if (status.pairing) startPolling();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  render();
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      const r = await ask<{ state: string }>({ type: "pollPair" });
      if (r.state === "pending") return;
      clearInterval(pollTimer!);
      pollTimer = null;
      message = r.state === "paired" ? "Paired." : "";
      if (r.state === "closed") error = "Pairing was denied or timed out. Try again.";
      await refresh();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      render();
    }
  }, 2000);
}

async function run(fn: () => Promise<void>) {
  busy = true;
  error = "";
  message = "";
  render();
  try {
    await fn();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    busy = false;
    render();
  }
}

async function currentTabId(): Promise<number> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) throw new Error("No tab to scan");
  return tab.id;
}

function pairView(s: Status): Node {
  const server = el("input", { type: "url", value: s.server, ariaLabel: "Stash House address", id: "server" });
  const sec = el("section", {}, el("h2", {}, "Pair with Stash House"));
  if (s.pairing) {
    sec.append(
      el("p", { className: "muted" }, "Check that the Stash House page shows this code, then Approve there."),
      el("p", { className: "code", dataset: { testid: "user-code" } }, s.pairing.userCode),
      el("p", { className: "muted" }, "Waiting for approval…"),
      el("div", { className: "row", style: "margin-top:8px" }, el("button", { id: "cancel-pair", disabled: busy, onclick: () => run(async () => {
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = null;
        await ask({ type: "cancelPair" });
        await refresh();
      }) }, "Cancel")),
    );
  } else {
    sec.append(
      el("p", { className: "muted" }, "Saver sends the image or video you choose, its address, the page address and title to your Stash House server. Nothing else, nowhere else."),
      server,
      el("div", { className: "row", style: "margin-top:8px" }, el("button", { className: "primary", disabled: busy, id: "pair", onclick: () => run(async () => {
        await ask({ type: "pair", server: server.value });
        await refresh();
      }) }, "Pair")),
    );
  }
  return sec;
}

function boardsView(): Node {
  const search = el("input", { type: "search", placeholder: "Search boards", ariaLabel: "Search boards" });
  const list = el("div", { className: "boards", role: "listbox", ariaLabel: "Boards" });
  const draw = () => {
    list.replaceChildren(
      ...boards
        .filter((b) => b.title.toLowerCase().includes(search.value.trim().toLowerCase()))
        .map((b) =>
          el("button", { className: "board", ariaPressed: String(b.id === boardId), dataset: { boardId: b.id }, onclick: () => { boardId = b.id; void ask({ type: "setDefaultBoard", boardId: b.id }); render(); } }, el("span", {}, b.title), el("span", { className: "muted" }, String(b.count))),
        ),
    );
  };
  search.oninput = draw;
  draw();
  const title = el("input", { type: "text", placeholder: "New board", ariaLabel: "New board title", maxLength: 200 });
  const add = el("button", { disabled: busy, onclick: () => run(async () => {
    if (!title.value.trim()) return;
    const b = await ask<BoardRef>({ type: "createBoard", title: title.value.trim() });
    boards = [b, ...boards];
    boardId = b.id;
  }) }, "Add");
  return el("section", {}, el("h2", {}, "Board"), search, list, el("div", { className: "row", style: "margin-top:8px" }, title, add));
}

type CaptureOut = { item: SavedItem; width: number; height: number; frames: number; cut: boolean } | null;
/** Capture the current tab (visible area, full page or a dragged region) and save it to the chosen board. */
function captureRow(): Node {
  const go = (kind: "visible" | "full" | "region") => () =>
    run(async () => {
      const board = boards.find((b) => b.id === boardId);
      if (kind === "region") {
        pageNote = { text: "Drag on the page to pick a region. Esc cancels.", bad: false };
        render(); // run() rendered before the hint was set; show it while the person drags (real-Chrome D4)
      }
      let out: CaptureOut;
      try {
        out = await ask<CaptureOut>({ type: "capture", tabId: await currentTabId(), kind, boardId: boardId ?? undefined });
      } catch (e) {
        if (kind === "region") pageNote = null; // the drag hint is over; the error shows on its own (real-Chrome D4)
        throw e;
      }
      if (!out) {
        pageNote = { text: "Capture cancelled.", bad: false };
        return;
      }
      const what = kind === "full" ? "Full page" : kind === "region" ? "Region" : "Visible area";
      pageNote = { text: `${what} saved to ${board?.title ?? "your library"} (${out.width} × ${out.height})${out.cut ? ", cut at the canvas limit" : ""}.`, bad: false };
      recent = await ask<SavedItem[]>({ type: "recent" });
      void loadRecentThumbs(recent);
    });
  return el(
    "div",
    { className: "row capture", role: "group", ariaLabel: "Capture this tab" },
    el("button", { id: "capture-visible", disabled: busy, onclick: go("visible") }, "Visible"),
    el("button", { id: "capture-full", disabled: busy, onclick: go("full") }, "Full page"),
    el("button", { id: "capture-region", disabled: busy, onclick: go("region") }, "Region"),
  );
}

function pageView(): Node {
  const sec = el("section", {}, el("h2", {}, "On this page"), captureRow());
  sec.append(el("button", { disabled: busy, id: "scan", onclick: () => run(async () => {
    const tabId = await currentTabId();
    const scanId = ++scanSeq;
    void ask({ type: "cancelThumbs", panel: PANEL_ID, scanId }).catch(() => undefined);
    const r = await ask<ScanResult | { needsClick: true }>({ type: "scan", tabId });
    picked.clear();
    pageNote = null;
    if ("needsClick" in r) {
      scan = null;
      throw new Error("Saver cannot see this tab yet. Click the Saver icon in the toolbar while this tab is open, then Scan again.");
    }
    scan = { ...r, tabId, scanId };
    thumbs.clear();
    void loadThumbs(scan);
    if (!r.items.length) pageNote = { text: "No images of at least 100 px found on this page.", bad: false };
  }) }, scan ? "Scan again" : "Scan this page"));
  if (scan) {
    const grid = el("div", { className: "grid" });
    for (const c of scan.items) {
      // A local or private address is never loaded here and cannot be picked (media.ts policy; review 1z B1).
      if (!mediaUrlAllowed(c.url)) {
        grid.append(el("button", { className: "cell blocked", disabled: true, title: "Local or private address: not saved", dataset: { url: c.url, blocked: "1" } }, el("span", {}, "Blocked")));
        continue;
      }
      // The panel never loads c.url itself (an <img> would follow a redirect to loopback): only the worker's data: URL.
      const cell = el("button", { className: "cell", ariaPressed: String(picked.has(c.url)), title: c.alt || c.url, dataset: { url: c.url }, onclick: () => {
        if (picked.has(c.url)) picked.delete(c.url);
        else picked.add(c.url);
        render();
      } }, thumbView(c));
      grid.append(cell);
    }
    sec.append(grid);
    const board = boards.find((b) => b.id === boardId);
    const n = picked.size;
    sec.append(el("div", { className: "row", style: "margin-top:8px" }, el("button", { className: "primary", id: "save", disabled: busy || n === 0, onclick: () => run(async () => {
      const items: Candidate[] = scan!.items.filter((c) => picked.has(c.url));
      const out = await ask<{ url: string; item?: SavedItem; error?: string }[]>({ type: "save", tabId: scan!.tabId, items, pageUrl: scan!.pageUrl, pageTitle: scan!.pageTitle, boardId: boardId ?? undefined });
      const bad = out.filter((o) => o.error);
      picked.clear();
      const saved = `Saved ${out.length - bad.length} to ${board?.title ?? "your library"}.`;
      pageNote = bad.length ? { text: `${saved} ${bad.map((b) => b.error).join("; ")}`, bad: true } : { text: saved, bad: false };
      recent = await ask<SavedItem[]>({ type: "recent" });
      void loadRecentThumbs(recent);
      boards = await ask<BoardRef[]>({ type: "boards" });
    }) }, n ? `Save ${n} to ${board?.title ?? "library"}` : "Pick images to save")));
  }
  // Always present once a scan exists (one line high), so a result appearing never moves the panel.
  if (scan || pageNote) sec.append(el("p", { className: pageNote?.bad ? "note error" : "note muted", role: "status", id: "page-note" }, pageNote?.text ?? ""));
  return sec;
}

function thumbView(c: Candidate): Node {
  const thumb = thumbs.get(c.url);
  return thumb ? el("img", { src: thumb, alt: c.alt, onload: noUpscale }) : el("span", { className: "muted" }, thumb === "" ? "No preview" : "…");
}
/** An image smaller than its cell is shown at its own size, never blown up into a blurry tile. */
function noUpscale(e: Event) {
  const img = e.currentTarget as HTMLImageElement;
  if (img.naturalWidth < img.clientWidth || img.naturalHeight < img.clientHeight) img.classList.add("small");
}
/** Put one arrived thumbnail into its cell, without rebuilding the panel (inputs keep their text and focus). */
function showThumb(c: Candidate) {
  const cell = [...app.querySelectorAll<HTMLElement>(".grid .cell")].find((n) => n.dataset.url === c.url && !n.dataset.blocked);
  cell?.replaceChildren(thumbView(c));
}

/**
 * Fetch thumbnails through the service worker, a few at a time. A newer scan stops this one: no new downloads, and a
 * result that arrives late never enters the cache (the worker also aborts the old scan's downloads).
 */
async function loadThumbs(s: ScanResult & { tabId: number; scanId: number }) {
  await fillCache({
    items: s.items.filter((c) => mediaUrlAllowed(c.url)),
    key: (c) => c.url,
    cache: thumbs,
    isCurrent: () => scan === s,
    get: (c) => ask<string>({ type: "thumb", tabId: s.tabId, url: c.url, panel: PANEL_ID, scanId: s.scanId }),
    show: (c) => showThumb(c),
  });
}

/** Fetch recent-save covers through the service worker; covers of saves no longer listed are evicted. */
async function loadRecentThumbs(items: SavedItem[]) {
  const gen = ++recentGen;
  keepOnly(recentThumbs, items.map((r) => r.id));
  await fillCache({
    items: items.filter((r) => r.cover),
    key: (r) => r.id,
    cache: recentThumbs,
    isCurrent: () => gen === recentGen,
    get: (r) => ask<string>({ type: "recentThumb", path: r.cover! }),
    show: (r) => [...app.querySelectorAll<HTMLElement>(".recent .thumb")].find((n) => n.dataset.itemId === r.id)?.replaceChildren(recentThumbView(r)),
    workers: 2,
  });
}
function recentThumbView(r: SavedItem): Node {
  const thumb = recentThumbs.get(r.id);
  if (thumb) return el("img", { src: thumb, alt: "" });
  // 3z WARN 14: a save with no cover, or whose cover failed to load, says so instead of an empty square.
  const none = !r.cover || thumb === "";
  return el("span", { className: none ? "muted none" : "muted" }, none ? "No preview" : "");
}
const ago = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
/** "2 minutes ago", "yesterday": the save time in words. */
function savedWhen(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.round((t - now) / 1000);
  if (Math.abs(s) < 45) return "just now";
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [["minute", 60], ["hour", 3600], ["day", 86400], ["week", 604800]];
  let pick = steps[0]!;
  for (const st of steps) if (Math.abs(s) >= st[1]) pick = st;
  return ago.format(Math.round(s / pick[1]), pick[0]);
}

/**
 * The hover Save button setting. Turning it on asks Chrome for access to web pages right in the click (a permission
 * prompt needs the user gesture, so nothing is awaited before it); off unregisters it and removes it from open tabs.
 */
function hoverView(): Node {
  const on = status?.hover === true;
  const toggle = el("button", { id: "hover-toggle", role: "switch", ariaChecked: String(on), className: on ? "switch on" : "switch", disabled: busy, onclick: () => {
    const asked = on ? null : chrome.permissions.request({ origins: HOVER_ORIGINS });
    void run(async () => {
      if (asked && !(await asked)) throw new Error("The hover button needs access to web pages. Chrome did not allow it.");
      const r = await ask<{ released?: boolean }>({ type: "setHover", on: !on });
      await refresh();
      if (r.released === false) throw new Error(HOVER_RELEASE_FAILED);
    });
  } }, el("span", { className: "knob" }));
  return el(
    "section",
    {},
    el("h2", {}, "Hover button"),
    el("div", { className: "row", style: "justify-content:space-between" }, el("span", {}, "Show Save on images on secure (HTTPS) pages"), toggle),
    el("p", { className: "muted note" }, on ? "On for https pages. Hover an image of at least 160 px and click Save." : "Off. No script runs on the pages you visit."),
  );
}

function recentView(server: string): Node {
  const list = el("ul", { className: "recent", id: "recent" });
  for (const r of recent) {
    list.append(
      el(
        "li",
        {},
        el("span", { className: "thumb", dataset: { itemId: r.id } }, recentThumbView(r)),
        el("span", { className: "meta" }, el("span", { className: "title", title: r.title }, r.title), el("time", { className: "muted", dateTime: r.createdAt }, savedWhen(r.createdAt))),
        el("a", { href: `${server}/i/${encodeURIComponent(r.id)}`, target: "_blank", rel: "noreferrer", ariaLabel: `Open ${r.title} in Stash House` }, "Open"),
      ),
    );
  }
  if (!recent.length) list.append(el("li", { className: "muted" }, "Nothing saved from this browser yet."));
  return el("section", {}, el("h2", {}, "Recent saves"), list);
}

function render() {
  const kids: Node[] = [el("div", { className: "row", style: "justify-content:space-between" }, el("h1", {}, "Stash House Saver"), status?.paired ? el("button", { onclick: () => run(async () => {
    const out = await ask<{ revoked: boolean }>({ type: "unpair" });
    if (out.revoked) message = "Unpaired. The token is revoked.";
    else error = `Unpaired here, but Stash House did not answer: the token stays valid until you revoke it on ${status?.server ?? "your server"}/connect-extension.`;
    boards = [];
    recent = [];
    scan = null;
    boardId = null;
    pageNote = null;
    await refresh();
  }) }, "Unpair") : "")];
  if (message) kids.push(el("p", { className: "muted", role: "status" }, message));
  if (error) kids.push(el("p", { className: "error", role: "alert" }, error));
  if (!status) kids.push(el("p", { className: "muted" }, "Loading…"));
  else if (!status.paired) kids.push(pairView(status));
  else if (status.offline) kids.push(el("p", { className: "error" }, `Stash House at ${status.server} is not answering.`));
  else kids.push(boardsView(), pageView(), hoverView(), recentView(status.server));
  app.replaceChildren(...kids);
}

render();
void refresh();
