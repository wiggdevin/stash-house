/**
 * Saver side panel: pair, pick a board, scan the current tab, save the chosen images and videos, see recent saves.
 * Plain DOM with textContent only (page titles, alt text and board names are data, never HTML).
 * Every save starts from a click here; nothing saves on its own.
 */
import type { BoardRef, SavedItem } from "../api";
import { mediaUrlAllowed } from "../media";
import type { Candidate, ScanResult } from "../scan";
import { HOVER_MIN, HOVER_ORIGINS, HOVER_RELEASE_FAILED, SVG_REFUSED } from "../hover-logic.ts";
import { scanMore, scanMoreNote } from "../scan-more";
import { SCAN_NO_ACCESS, SCAN_STALE, ScanLife, dropLine, type ScanDrop, type ScanVerdict } from "../scan-life.ts";
import { fillCache, keepOnly, ThumbQueue } from "./cache";
import { blockedRows, retryRows, type StashResult } from "./results";
import { onPairedServer, pairClick, releaseFailed, serverHost, serverPattern, SERVER_FORMS } from "../server-access.ts";

type Reply<T> = { ok: true; data: T } | { ok: false; error: string; status: number; noServerAccess?: boolean };
async function ask<T>(msg: unknown): Promise<T> {
  const r = await chrome.runtime.sendMessage<Reply<T>>(msg);
  if (!r.ok) {
    if (r.noServerAccess) accessLost();
    throw new Error(r.error);
  }
  return r.data;
}
/** A refresh started because Chrome took the server's access away while the panel was open (fix 2 item 5). */
let accessRefresh = false;
/** Reads the status again, once per loss, so the Allow row appears in the open panel; a read inside it adds none. */
function accessLost() {
  if (accessRefresh) return;
  accessRefresh = true;
  void refresh().finally(() => (accessRefresh = false));
}

interface Status {
  paired: boolean;
  server: string;
  defaultBoardId: string | null;
  pairing: { userCode: string; expiresAt: string } | null;
  offline?: boolean;
  /** Paired with an https server whose host access Chrome no longer holds. */
  noAccess?: boolean;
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
/** Bumped on an explicit user board choice in this panel so an older refresh does not clobber it. */
let boardChoiceGen = 0;
/** Bumped when pairing state drops so a late createBoard reply is never adopted after Unpair. */
let pairingGen = 0;
/** The shown scan: its tab, window and document, its thumbnail number and its watch generation (live-fix review). */
let scan: (ScanResult & { documentId: string; tabId: number; windowId: number; scanId: number; gen: number }) | null = null;
/** Live-test fix 2: the scan is dropped when its page reloads or navigates, its tab closes or another tab is active. */
const life = new ScanLife(chrome.tabs, markStale);
/** This panel instance: its scan numbers are its own (one panel per window; review 2z W3). */
const PANEL_ID = crypto.randomUUID();
/** Each scan's number: the worker cancels thumbnail downloads of older scans (review fix 2). */
let scanSeq = 0;
/** The newest scan's watch, and the last watch dropped with its reason (verify V2). */
let scanGen = 0;
let lastDrop: { gen: number; why: ScanDrop } | null = null;
/** Bumped by every recent-list load, so an older load's covers never enter the cache. */
let recentGen = 0;
/** A row's key: kind and address, so an image and a video with the same address are two rows (review W6). */
const rowKey = (c: Candidate) => `${c.kind} ${c.url}`;
const picked = new Set<string>();
/** Inline SVG rows whose preview was refused (review B1, B2): no preview, and they cannot be picked. */
const refusedSvg = new Set<string>();
/** Thumbnails by row key: a data: URL from the service worker, or "" when there is none. */
const thumbs = new Map<string, string>();
let recent: SavedItem[] = [];
/** Recent-save covers by item id: a data: URL from the service worker, or "" when there is none. */
const recentThumbs = new Map<string, string>();
let message = "";
/** The scan and save outcome, in a line kept under the Save button so the panel does not shift (review design/1d WARN 17). */
let pageNote: { text: string; bad: boolean } | null = null;
let error = "";
let busy = false;
/** The address the person typed: kept through Chrome's dialog, a denial and a failure (fix 2 item 7). */
let draftServer: string | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** Candidates kept per scan (capture 2: Scan more can find many on a lazy page). */
const CAP = 300;
/** Rows shown per page of the list; "Show more" adds a page. */
const PAGE_SIZE = 60;
/** The worker's cap on one stash (sw.ts stashItems): picking stops here, so no pick is left out unsaid. */
const STASH_MAX = 20;
let shown = PAGE_SIZE;
/** A Scan more run in progress, and whether the person pressed Stop. */
let more: { stop: boolean } | null = null;
/**
 * Gap 3: items Chrome would not let the Saver read from another site (no CORS answer, hover off). The person can allow
 * that one site from a click here; the permission is removed again afterwards unless the hover button is on.
 */
let blockedBy: { origin: string; items: Candidate[] }[] = [];
/** A file on the paired https server itself. */
const ownFile = (url: string) => !!status && onPairedServer(url, status.server);
const host = (origin: string) => origin.replace(/^https?:\/\//, "").replace(/\/\*$/, "");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Also follow a choice made while this panel is already open.
chrome.runtime.onMessage?.addListener((msg, sender) => {
  if (sender.tab || (msg as { type?: string })?.type !== "stash-board-picked") return;
  boardChoiceGen++;
  void refresh();
});

async function refresh() {
  const choiceGen = boardChoiceGen;
  try {
    status = await ask<Status>({ type: "status" });
    if (!status.paired) pairingGen++;
    if (status.note) error = status.note;
    // No data calls while Chrome withholds the server's access: the access row asks for it again (fix 1 WARN 1).
    if (status.paired && !status.offline && !status.noAccess) {
      boards = await ask<BoardRef[]>({ type: "boards" });
      const got = await ask<string | null>({ type: "defaultBoard" }).catch(() => undefined);
      const workerDefault = got === null || typeof got === "string" ? got : status.defaultBoardId;
      status.defaultBoardId = workerDefault;
      if (boardChoiceGen === choiceGen) {
        boardId = got === null ? null : workerDefault && boards.some((b) => b.id === workerDefault) ? workerDefault : (boards[0]?.id ?? null);
      }
      recent = await ask<SavedItem[]>({ type: "recent" });
      void loadRecentThumbs(recent);
    }
    if (status.pairing && !status.noAccess) startPolling();
    else stopPolling();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  render();
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function startPolling() {
  if (pollTimer) return;
  const timer = setInterval(async () => {
    try {
      const r = await ask<{ state: string }>({ type: "pollPair" });
      // Polling stopped (Cancel, or an earlier poll ended it) while this one was out: its answer is stale.
      if (pollTimer !== timer) return;
      if (r.state === "pending") return;
      clearInterval(pollTimer!);
      pollTimer = null;
      message = r.state === "paired" ? "Paired." : "";
      if (r.state === "closed") error = "Pairing was denied or timed out. Try again.";
      await refresh();
    } catch (e) {
      if (pollTimer !== timer) return;
      error = e instanceof Error ? e.message : String(e);
      render();
    }
  }, 2000);
  pollTimer = timer;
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

async function currentTab(): Promise<{ tabId: number; windowId: number }> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) throw new Error("No tab to scan");
  return { tabId: tab.id, windowId: tab.windowId };
}
const currentTabId = async () => (await currentTab()).tabId;

function pairView(s: Status): Node {
  const server = el("input", { type: "url", value: draftServer ?? s.server, placeholder: SERVER_FORMS, title: SERVER_FORMS, ariaLabel: "Stash House address", id: "server" });
  server.oninput = () => (draftServer = server.value);
  const sec = el("section", {}, el("h2", {}, "Pair with Stash House"));
  if (s.pairing) {
    sec.append(
      el("p", { className: "muted" }, "Check that the Stash House page shows this code, then Approve there."),
      el("p", { className: "code", dataset: { testid: "user-code" } }, s.pairing.userCode),
      // Without access to the server the attempt cannot be polled: Allow again, or Cancel (fix 1 WARN 1).
      s.noAccess ? serverAccessRow(s.server) : el("p", { className: "muted" }, "Waiting for approval…"),
      el("div", { className: "row", style: "margin-top:8px" }, el("button", { id: "cancel-pair", disabled: busy, onclick: () => run(async () => {
        stopPolling();
        const r = await ask<{ released?: string }>({ type: "cancelPair" });
        await refresh();
        if (r.released === "failed") throw new Error(releaseFailed(s.server));
      }) }, "Cancel")),
    );
  } else {
    sec.append(
      el("p", { className: "muted" }, "Saver sends the image or video you choose, its address, the page address and title to your Stash House server. Nothing else, nowhere else."),
      server,
      el("p", { className: "muted note" }, "An https server: Chrome asks you to let Saver reach it. Chrome's permission covers the whole host, on every port."),
      el("div", { className: "row", style: "margin-top:8px" }, el("button", { className: "primary", disabled: busy, id: "pair", onclick: () => {
        // An https server's host is asked for here, in the click (nothing awaited first); loopback asks nothing.
        const asked = pairClick(server.value, { request: (origins) => chrome.permissions.request({ origins }), pair: (to) => ask({ type: "pair", server: to }) });
        draftServer = server.value;
        void run(async () => {
          await asked;
          draftServer = null; // started: the pending view shows the attempt's own server
          await refresh();
        });
      } }, "Pair")),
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
          el("button", { className: "board", ariaPressed: String(b.id === boardId), dataset: { boardId: b.id }, onclick: () => { boardChoiceGen++; boardId = b.id; if (status) status.defaultBoardId = b.id; void ask({ type: "setDefaultBoard", boardId: b.id, boardTitle: b.title }).catch((e) => { error = e instanceof Error ? e.message : String(e); render(); }); render(); } }, el("span", {}, b.title), el("span", { className: "muted" }, String(b.count))),
        ),
    );
  };
  search.oninput = draw;
  draw();
  const title = el("input", { type: "text", placeholder: "New board", ariaLabel: "New board title", maxLength: 200 });
  const add = el("button", { disabled: busy, onclick: () => run(async () => {
    if (!title.value.trim()) return;
    const pGen = pairingGen;
    const b = await ask<BoardRef>({ type: "createBoard", title: title.value.trim() });
    if (pGen !== pairingGen || !status?.paired) return;
    boardChoiceGen++;
    boards = [b, ...boards];
    boardId = b.id;
    if (status) status.defaultBoardId = b.id;
  }) }, "Add");
  return el("section", {}, el("h2", {}, "Board"), search, list, el("div", { className: "row", style: "margin-top:8px" }, title, add));
}

type CaptureOut = { item: SavedItem; width: number; height: number; frames: number; cut: boolean } | null;
/** Capture the current tab (visible area, full page or a dragged region) and save it to the chosen board. */
function captureRow(): Node {
  const go = (kind: "visible" | "full" | "region") => () =>
    run(async () => {
      const chosen = boardId;
      const board = boards.find((b) => b.id === chosen);
      if (kind === "region") {
        pageNote = { text: "Drag on the page to pick a region. Esc cancels.", bad: false };
        render(); // run() rendered before the hint was set; show it while the person drags (real-Chrome D4)
      }
      let out: CaptureOut;
      try {
        out = await ask<CaptureOut>({ type: "capture", tabId: await currentTabId(), kind, boardId: chosen ?? undefined, boardTitle: board?.title });
      } catch (e) {
        if (kind === "region") pageNote = null; // the drag hint is over; the error shows on its own (real-Chrome D4)
        throw e;
      }
      if (!out) {
        pageNote = { text: "Capture cancelled.", bad: false };
        return;
      }
      const what = kind === "full" ? "Full page" : kind === "region" ? "Region" : "Visible area";
      pageNote = { text: `${what} stashed to ${board?.title ?? "your library"} (${out.width} × ${out.height})${out.cut ? ", cut at the canvas limit" : ""}.`, bad: false };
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
    const { tabId, windowId } = await currentTab();
    const scanId = ++scanSeq;
    // The old grid goes when the new scan begins: its watch ends here, and it is never left on screen unwatched (verify V2).
    dropScan(null);
    void ask({ type: "cancelThumbs", panel: PANEL_ID, scanId }).catch(() => undefined);
    // Watched from before the request: a switch during the scan is seen (live-fix review BLOCK 1).
    const gen = life.begin(tabId, windowId);
    scanGen = gen;
    let r: ScanResult | { needsClick: true };
    try {
      r = await ask<ScanResult | { needsClick: true }>({ type: "scan", tabId, cap: CAP });
    } catch (e) {
      dropScan(null); // the older scan's watch already ended: it is not left on screen unwatched
      throw e;
    }
    if ("needsClick" in r) {
      dropScan(null);
      throw new Error("Saver cannot see this tab yet. Click the Saver icon in the toolbar while this tab is open, then Scan again.");
    }
    // A scan must name its document (review NIT 1): every later check and stash is pinned to it.
    const documentId = r.documentId;
    if (typeof documentId !== "string" || !documentId) return dropScan(SCAN_STALE);
    life.ready(gen, () => ask<ScanVerdict>({ type: "alive", tabId, windowId, documentId }));
    // Checked before it is shown: the tab must still be in front, on the scanned document.
    const v = await life.verify(gen);
    if (v !== "ok") return dropScan(dropLine(v));
    // Another check may have dropped this watch while the ok was on its way (verify V2): shown only if still watched.
    if (gen !== scanGen) return;
    if (!life.live(gen)) return dropScan(dropLine(lastDrop?.gen === gen ? lastDrop.why : "stale"));
    picked.clear();
    refusedSvg.clear();
    pageNote = null;
    blockedBy = [];
    shown = PAGE_SIZE;
    scan = { ...r, documentId, tabId, windowId, scanId, gen };
    thumbQueue.reset();
    thumbs.clear();
    void loadThumbs(scan);
    if (!r.items.length) pageNote = { text: `No images or videos of at least ${HOVER_MIN} px found on this page. A lazy page may show more after Scan more.`, bad: false };
  }) }, scan || pageNote?.text === SCAN_STALE || pageNote?.text === SCAN_NO_ACCESS ? "Scan again" : "Scan this page"));
  if (scan) sec.append(scanMoreRow());
  if (scan) {
    const grid = el("div", { className: "grid" });
    for (const c of scan.items.slice(0, shown)) {
      // A streamed or protected video: shown, with the reason, but it cannot be picked.
      const why = c.blocked ?? (refusedSvg.has(rowKey(c)) ? SVG_REFUSED : undefined);
      if (why) {
        grid.append(el("button", { className: "cell blocked", disabled: true, title: why, dataset: { url: c.url, blocked: "1" } }, el("span", {}, why)));
        continue;
      }
      // A local or private address is never loaded here and cannot be picked (media.ts policy; review 1z B1).
      // A file of the paired https server itself (the Stash House app's own page) is blocked the same way.
      if (!c.svg && (!mediaUrlAllowed(c.url) || ownFile(c.url))) {
        grid.append(el("button", { className: "cell blocked", disabled: true, title: ownFile(c.url) ? "Your own Stash House: not stashed" : "Local or private address: not stashed", dataset: { url: c.url, blocked: "1" } }, el("span", {}, "Blocked")));
        continue;
      }
      // The panel never loads c.url itself (an <img> would follow a redirect to loopback): only the worker's data: URL.
      const key = rowKey(c);
      const cell = el("button", { className: "cell", ariaPressed: String(picked.has(key)), title: c.alt || c.url, dataset: { url: c.url, key }, onclick: () => {
        if (picked.has(key)) picked.delete(key);
        else if (picked.size >= STASH_MAX) pageNote = { text: `One stash takes at most ${STASH_MAX} items. Stash these first, then pick more.`, bad: false };
        else picked.add(key);
        render();
      } }, ...cellView(c));
      grid.append(cell);
    }
    sec.append(grid);
    const left = scan.items.length - shown;
    if (left > 0) sec.append(el("button", { id: "show-more", style: "margin-top:8px", onclick: () => {
      shown += PAGE_SIZE;
      render();
      void loadThumbs(scan!);
    } }, `Show ${Math.min(left, PAGE_SIZE)} more of ${scan.items.length}`));
    const board = boards.find((b) => b.id === boardId);
    const n = picked.size;
    sec.append(el("div", { className: "row", style: "margin-top:8px" }, el("button", { className: "primary stash", id: "save", disabled: busy || n === 0, onclick: () => run(async () => {
      const items: Candidate[] = scan!.items.filter((c) => picked.has(rowKey(c)));
      picked.clear();
      await stashItems(items);
    }) }, n ? `Stash ${n} to ${board?.title ?? "library"}` : "Pick items to stash")));
    for (const b of blockedBy) sec.append(accessRow(b));
  }
  // Always present once a scan exists (one line high), so a result appearing never moves the panel.
  if (scan || pageNote) sec.append(el("p", { className: pageNote?.bad ? "note error" : "note muted", role: "status", id: "page-note" }, pageNote?.text ?? ""));
  return sec;
}

/** Send the chosen items; items Chrome would not let the Saver read are kept for one Allow-and-retry per site. */
type StashOut = (StashResult & { item?: SavedItem })[];
async function stashItems(items: Candidate[], retried?: string) {
  // The board is the one shown at the click.
  const chosen = boardId;
  const board = boards.find((b) => b.id === chosen);
  // Live-test fix 2: never a stash from a scan of a page that is gone or not in front (checked again at send time).
  const s = scan;
  if (!s) return;
  // A dropped check has already shown its line (markStale).
  if ((await life.verify(s.gen)) !== "ok" || scan !== s) return;
  let out: StashOut;
  try {
    out = await ask<StashOut>({ type: "save", tabId: s.tabId, windowId: s.windowId, documentId: s.documentId, items, pageUrl: s.pageUrl, pageTitle: s.pageTitle, boardId: chosen ?? undefined, boardTitle: board?.title });
  } catch (e) {
    // The worker refused: the scanned document is gone, not in front, or the Saver lost access to it.
    if (e instanceof Error && (e.message === SCAN_STALE || e.message === SCAN_NO_ACCESS)) return void (scan === s && dropScan(e.message));
    throw e;
  }
  const bad = out.filter((o) => o.error);
  const done = `Stashed ${out.length - bad.length} to ${board?.title ?? "your library"}.`;
  // The scan went stale while the worker ran the batch (review WARN 4): its line stays; the outcome is said apart.
  // The library is refreshed either way (verify V3).
  if (scan !== s) message = done;
  else {
    // A one-site retry (`retried`) keeps the other sites' Allow-and-retry rows.
    blockedBy = retried === undefined ? blockedRows(items, out) : retryRows(blockedBy, retried, items, out);
    pageNote = bad.length ? { text: `${done} ${bad.map((b) => b.error).join("; ")}`, bad: true } : { text: done, bad: false };
  }
  recent = await ask<SavedItem[]>({ type: "recent" });
  void loadRecentThumbs(recent);
  boards = await ask<BoardRef[]>({ type: "boards" });
}

/** Live-test fix 2: the scan of watch `gen` changed or is not in front. Only that scan is dropped (review WARN 1). */
function markStale(gen: number, why: ScanDrop) {
  lastDrop = { gen, why }; // a scan not shown yet shows this line when its answer comes (verify V2)
  if (scan?.gen === gen) dropScan(dropLine(why));
}
/**
 * Drop the shown scan (if any) and show `line`. Only that scan's thumbnails are cancelled: scan numbers after it
 * belong to a newer scan, maybe still in flight, and are left alone (review WARN 1).
 */
function dropScan(line: string | null) {
  life.end();
  if (scan) void ask({ type: "cancelThumbs", panel: PANEL_ID, scanId: scan.scanId + 1 }).catch(() => undefined);
  scan = null;
  picked.clear();
  refusedSvg.clear();
  blockedBy = [];
  shown = PAGE_SIZE;
  thumbQueue.reset();
  thumbs.clear();
  if (more) more.stop = true;
  pageNote = line ? { text: line, bad: false } : null;
  render();
}

/**
 * Gap 3: ask Chrome for this one site in the click itself (a permission prompt needs the user gesture, so nothing is
 * awaited before it). The grant is a standing one (last batch B1), but turning hover off removes https://*\/*, and
 * Chrome's remove also takes every site grant that pattern covers (live-fix review P1), so the note promises no more
 * than that. A denial leaves the rows blocked.
 */
function accessRow(b: { origin: string; items: Candidate[] }): Node {
  const name = host(b.origin);
  const standing = "Allowed until you turn hover off or remove it in Chrome settings.";
  return el(
    "div",
    {},
    el("div", { className: "row", style: "margin-top:8px" }, el("button", { className: "access", disabled: busy, title: standing, dataset: { origin: b.origin }, onclick: () => {
      const asked = chrome.permissions.request({ origins: [b.origin] });
      void run(async () => {
        if (!(await asked)) throw new Error(`Chrome did not allow reading ${name}. Nothing was stashed from it.`);
        await stashItems(b.items, b.origin);
      });
    } }, `Always allow Saver to read ${name}`)),
    el("p", { className: "muted note" }, standing),
  );
}

/**
 * "Scan more" (capture 2): scroll the page one screen at a time so a lazy page loads its images, collect what
 * appears, then scroll back. Only from this click. Stop stays clickable while it runs.
 */
function scanMoreRow(): Node {
  if (more) {
    const run0 = more;
    return el("div", { className: "row", style: "margin-top:8px" }, el("span", { className: "muted" }, run0.stop ? "Stopping…" : `Scanning more… ${scan?.items.length ?? 0} found`), el("button", { id: "scan-stop", disabled: run0.stop, onclick: () => {
      run0.stop = true;
      render();
    } }, "Stop"));
  }
  return el("div", { className: "row", style: "margin-top:8px" }, el("button", { id: "scan-more", disabled: busy || (scan?.items.length ?? 0) >= CAP, onclick: () => run(async () => {
    const s = scan!;
    const at = { tabId: s.tabId, documentId: s.documentId };
    const ctl = { stop: false };
    more = ctl;
    render();
    try {
      const end = await scanMore({
        begin: () => ask<number>({ type: "scrollStep", ...at, step: "begin", y: 0 }),
        step: () => ask<number>({ type: "scrollStep", ...at, step: "step", y: 0 }),
        wait: () => sleep(700),
        collect: async (isLive) => {
          const r = await ask<ScanResult | { needsClick: true }>({ type: "scan", tabId: s.tabId, cap: CAP });
          if ("needsClick" in r || r.documentId !== s.documentId) throw new Error("The page changed or closed");
          if (scan !== s) throw new Error("A new scan replaced this one");
          if (!isLive()) return 0; // the step ran out of time: a late answer is not merged
          const have = new Set(s.items.map(rowKey));
          const fresh = r.items.filter((c) => !have.has(rowKey(c))).slice(0, Math.max(0, CAP - s.items.length));
          s.items.push(...fresh);
          render();
          void loadThumbs(s);
          if (s.items.length >= CAP) ctl.stop = true;
          return fresh.length;
        },
        restore: (y) => ask<number>({ type: "scrollStep", ...at, step: "restore", y }),
        stopped: () => ctl.stop,
      });
      if (scan === s) pageNote = { text: scanMoreNote(end, s.items.length, CAP), bad: end.reason === "failed" || !end.back };
    } finally {
      more = null;
    }
  }) }, "Scan more"));
}

function thumbView(c: Candidate): Node {
  const thumb = thumbs.get(rowKey(c));
  return thumb ? el("img", { src: thumb, alt: c.alt, onload: noUpscale }) : el("span", { className: "muted" }, thumb === "" ? (c.kind === "video" ? "No poster" : "No preview") : "…");
}
/** A cell's content: the thumbnail, and for a video a small "Video" mark with its length when the page knows it. */
function cellView(c: Candidate): Node[] {
  if (c.kind !== "video") return [thumbView(c)];
  const d = c.duration;
  const t = Math.round(d ?? 0);
  const length = d ? ` ${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}` : "";
  return [thumbView(c), el("span", { className: "mark" }, "Video", length)];
}
/** An image smaller than its cell is shown at its own size, never blown up into a blurry tile. */
function noUpscale(e: Event) {
  const img = e.currentTarget as HTMLImageElement;
  if (img.naturalWidth < img.clientWidth || img.naturalHeight < img.clientHeight) img.classList.add("small");
}
/** Put one arrived thumbnail into its cell, without rebuilding the panel (inputs keep their text and focus). */
/** A refused inline SVG (review B1, B2): its cell becomes a disabled row with the reason; a pick of it is dropped. */
function refuseSvg(c: Candidate) {
  const key = rowKey(c);
  refusedSvg.add(key);
  if (picked.delete(key)) return render();
  const cell = [...app.querySelectorAll<HTMLElement>(".grid .cell")].find((n) => n.dataset.key === key && !n.dataset.blocked);
  cell?.replaceWith(el("button", { className: "cell blocked", disabled: true, title: SVG_REFUSED, dataset: { url: c.url, blocked: "1" } }, el("span", {}, SVG_REFUSED)));
}
function showThumb(c: Candidate) {
  const cell = [...app.querySelectorAll<HTMLElement>(".grid .cell")].find((n) => n.dataset.key === rowKey(c) && !n.dataset.blocked);
  cell?.replaceChildren(...cellView(c));
}

/**
 * Fetch thumbnails through the service worker, a few at a time. A newer scan stops this one: no new downloads, and a
 * result that arrives late never enters the cache (the worker also aborts the old scan's downloads).
 */
type ScanRef = ScanResult & { tabId: number; scanId: number };
/** One thumbnail queue for this panel (review W5): at most 3 downloads, none twice; a new scan resets it. */
const thumbQueue = new ThumbQueue<{ c: Candidate; s: ScanRef }>({
  key: (t) => rowKey(t.c),
  cache: thumbs,
  get: ({ c, s }) =>
    scan !== s
      ? Promise.resolve("")
      : c.svg
      ? ask<string>({ type: "thumb", tabId: s.tabId, documentId: s.documentId, url: c.url, svg: c.svg, panel: PANEL_ID, scanId: s.scanId }).catch((e: unknown) => {
          // A refused SVG (not a failed one): the row shows no preview and cannot be picked.
          if (scan === s && e instanceof Error && e.message === SVG_REFUSED) refuseSvg(c);
          throw e;
        })
      : c.kind === "video"
      ? ask<string>({ type: "thumb", tabId: s.tabId, url: c.poster, panel: PANEL_ID, scanId: s.scanId })
      : ask<string>({ type: "thumb", tabId: s.tabId, url: c.url, panel: PANEL_ID, scanId: s.scanId }),
  show: ({ c, s }) => void (scan === s && showThumb(c)),
});
function loadThumbs(s: ScanRef) {
  // A video's thumbnail is its poster (an image, through the worker like any other); a video with none keeps a plain tile.
  const hasPoster = (c: Candidate) => !!c.poster && mediaUrlAllowed(c.poster) && !ownFile(c.poster);
  const rows = s.items.slice(0, shown);
  for (const c of rows) if (c.kind === "video" && !c.blocked && !hasPoster(c)) thumbs.set(rowKey(c), "");
  thumbQueue.add(rows.filter((c) => !c.blocked && (c.svg || (mediaUrlAllowed(c.url) && !ownFile(c.url))) && (c.kind !== "video" || hasPoster(c))).map((c) => ({ c, s })));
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
    get: (r) => ask<string>({ type: "recentThumb", itemId: r.id }),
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
    el("div", { className: "row", style: "justify-content:space-between" }, el("span", {}, "Show Stash on images and videos on https pages"), toggle),
    el("p", { className: "muted note" }, on ? `On. Hover an image or video of at least ${HOVER_MIN} px and click Stash.${hoverOffNote()}` : "Off. No script runs on the pages you visit."),
  );
}

/** Hover off gives back every https grant, the https server's too (Chrome removes what `https://*\/*` covers). */
function hoverOffNote(): string {
  if (!status?.server.startsWith("https://")) return "";
  return ` Turning it off also removes Saver's access to ${serverHost(status.server)}: Saver will ask for it again.`;
}

/**
 * Paired with an https server, but Chrome no longer lets the Saver reach it (turning hover off takes every https
 * grant, or it was removed in Chrome settings): ask for it again in the click, like the access row above.
 */
function serverAccessRow(server: string): Node {
  return el("div", { className: "row", style: "margin-top:8px" }, el("button", { className: "access", disabled: busy, dataset: { origin: server }, onclick: () => {
    const asked = chrome.permissions.request({ origins: [serverPattern(server)!] });
    void run(async () => {
      if (!(await asked)) throw new Error(`Chrome did not allow Saver to reach ${serverHost(server)}.`);
      await refresh();
    });
  } }, `Allow Saver to reach ${serverHost(server)}`));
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
  if (!recent.length) list.append(el("li", { className: "muted" }, "Nothing stashed from this browser yet."));
  return el("section", {}, el("h2", {}, "Recent stashes"), list);
}

function render() {
  const kids: Node[] = [el("div", { className: "row", style: "justify-content:space-between" }, el("h1", {}, "Stash House Saver"), status?.paired ? el("button", { onclick: () => run(async () => {
    const server = status?.server ?? "";
    const out = await ask<{ revoked: boolean; released?: string }>({ type: "unpair" });
    if (out.revoked) message = "Unpaired. The token is revoked.";
    else error = `Unpaired here, but Stash House did not answer: the token stays valid until you revoke it on ${server || "your server"}/connect-extension.`;
    if (out.released === "failed") error = `${error} ${releaseFailed(server)}`.trim();
    boards = [];
    recent = [];
    life.end();
    scan = null;
    boardId = null;
    pairingGen++;
    pageNote = null;
    await refresh();
  }) }, "Unpair") : "")];
  if (message) kids.push(el("p", { className: "muted", role: "status" }, message));
  if (error) kids.push(el("p", { className: "error", role: "alert" }, error));
  if (!status) kids.push(el("p", { className: "muted" }, "Loading…"));
  else if (!status.paired) kids.push(pairView(status));
  else if (status.noAccess) kids.push(serverAccessRow(status.server));
  else if (status.offline) kids.push(el("p", { className: "error" }, `Stash House at ${status.server} is not answering.`));
  else kids.push(boardsView(), pageView(), hoverView(), recentView(status.server));
  app.replaceChildren(...kids);
}

render();
void refresh();
