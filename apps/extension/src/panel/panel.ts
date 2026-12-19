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
  if (!r.ok) { if (r.noServerAccess) accessLost(); throw new Error(r.error); }
  return r.data;
}
let accessRefresh = false;
function accessLost() {
  if (accessRefresh) return;
  accessRefresh = true;
  void refresh().finally(() => (accessRefresh = false));
}

interface Status {
  paired: boolean; server: string; defaultBoardId: string | null;
  pairing: { userCode: string; expiresAt: string } | null;
  offline?: boolean; noAccess?: boolean; note?: string; hover?: boolean;
}

const app = document.getElementById("app")!;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag), { dataset, ...rest } = props as { dataset?: Record<string, string> };
  Object.assign(n, rest);
  if (dataset) Object.assign(n.dataset, dataset);
  n.append(...kids);
  return n;
}
const row = (...kids: (Node | string)[]) => el("div", { className: "row", style: "margin-top:8px" }, ...kids);
const blockedCell = (url: string, title: string, text = title) => el("button", { className: "cell blocked", disabled: true, title, dataset: { url, blocked: "1" } }, el("span", {}, text));

let status: Status | null = null, boards: BoardRef[] = [], boardId: string | null = null;
let boardChoiceGen = 0, pairingGen = 0, scanSeq = 0, scanGen = 0, recentGen = 0;
let scan: (ScanResult & { documentId: string; tabId: number; windowId: number; scanId: number; gen: number }) | null = null;
const life = new ScanLife(chrome.tabs, markStale);
const PANEL_ID = crypto.randomUUID();
let lastDrop: { gen: number; why: ScanDrop } | null = null;
const rowKey = (c: Candidate) => `${c.kind} ${c.url}`;
const picked = new Set<string>(), refusedSvg = new Set<string>();
const thumbs = new Map<string, string>(), recentThumbs = new Map<string, string>();
let recent: SavedItem[] = [], message = "", error = "", busy = false;
let pageNote: { text: string; bad: boolean } | null = null;
let draftServer: string | null = null, pollTimer: ReturnType<typeof setInterval> | null = null;

const CAP = 300, PAGE_SIZE = 60, STASH_MAX = 20;
let shown = PAGE_SIZE, more: { stop: boolean } | null = null;
let blockedBy: { origin: string; items: Candidate[] }[] = [];
const ownFile = (url: string) => !!status && onPairedServer(url, status.server);
const host = (origin: string) => origin.replace(/^https?:\/\//, "").replace(/\/\*$/, "");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const refreshRecent = async () => { recent = await ask<SavedItem[]>({ type: "recent" }); void loadRecentThumbs(recent); };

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
    if (status.paired && !status.offline && !status.noAccess) {
      boards = await ask<BoardRef[]>({ type: "boards" });
      const got = await ask<string | null>({ type: "defaultBoard" }).catch(() => undefined);
      const workerDefault = got === null || typeof got === "string" ? got : status.defaultBoardId;
      status.defaultBoardId = workerDefault;
      if (boardChoiceGen === choiceGen) boardId = got === null ? null : workerDefault && boards.some((b) => b.id === workerDefault) ? workerDefault : (boards[0]?.id ?? null);
      await refreshRecent();
    }
    if (status.pairing && !status.noAccess) startPolling();
    else stopPolling();
  } catch (e) { error = errText(e); }
  render();
}

function stopPolling() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }

function startPolling() {
  if (pollTimer) return;
  const timer = setInterval(async () => {
    try {
      const r = await ask<{ state: string }>({ type: "pollPair" });
      if (pollTimer !== timer || r.state === "pending") return;
      stopPolling();
      message = r.state === "paired" ? "Paired." : "";
      if (r.state === "closed") error = "Pairing was denied or timed out. Try again.";
      await refresh();
    } catch (e) {
      if (pollTimer !== timer) return;
      error = errText(e); render();
    }
  }, 2000);
  pollTimer = timer;
}

async function run(fn: () => Promise<void>) {
  busy = true; error = ""; message = ""; render();
  try { await fn(); } catch (e) { error = errText(e); } finally { busy = false; render(); }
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
      s.noAccess ? serverAccessRow(s.server) : el("p", { className: "muted" }, "Waiting for approval…"),
      row(el("button", { id: "cancel-pair", disabled: busy, onclick: () => run(async () => {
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
      row(el("button", { className: "primary", disabled: busy, id: "pair", onclick: () => {
        const asked = pairClick(server.value, { request: (origins) => chrome.permissions.request({ origins }), pair: (to) => ask({ type: "pair", server: to }) });
        draftServer = server.value;
        void run(async () => { await asked; draftServer = null; await refresh(); });
      } }, "Pair")),
    );
  }
  return sec;
}

function boardsView(): Node {
  const search = el("input", { type: "search", placeholder: "Search boards", ariaLabel: "Search boards" });
  const list = el("div", { className: "boards", role: "listbox", ariaLabel: "Boards" });
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    list.replaceChildren(...boards.filter((b) => b.title.toLowerCase().includes(q)).map((b) =>
      el("button", { className: "board", ariaPressed: String(b.id === boardId), dataset: { boardId: b.id }, onclick: () => {
        boardChoiceGen++; boardId = b.id; if (status) status.defaultBoardId = b.id;
        void ask({ type: "setDefaultBoard", boardId: b.id, boardTitle: b.title }).catch((e) => { error = errText(e); render(); });
        render();
      } }, el("span", {}, b.title), el("span", { className: "muted" }, String(b.count))),
    ));
  };
  search.oninput = draw; draw();
  const title = el("input", { type: "text", placeholder: "New board", ariaLabel: "New board title", maxLength: 200 });
  const add = el("button", { disabled: busy, onclick: () => run(async () => {
    if (!title.value.trim()) return;
    const pGen = pairingGen;
    const b = await ask<BoardRef>({ type: "createBoard", title: title.value.trim() });
    if (pGen !== pairingGen || !status?.paired) return;
    boardChoiceGen++; boards = [b, ...boards]; boardId = b.id; if (status) status.defaultBoardId = b.id;
  }) }, "Add");
  return el("section", {}, el("h2", {}, "Board"), search, list, row(title, add));
}

type CaptureOut = { item: SavedItem; width: number; height: number; frames: number; cut: boolean } | null;
function captureRow(): Node {
  const go = (kind: "visible" | "full" | "region") => () =>
    run(async () => {
      const chosen = boardId, board = boards.find((b) => b.id === chosen);
      if (kind === "region") {
        pageNote = { text: "Drag on the page to pick a region. Esc cancels.", bad: false };
        render();
      }
      let out: CaptureOut;
      try {
        out = await ask<CaptureOut>({ type: "capture", tabId: await currentTabId(), kind, boardId: chosen ?? undefined, boardTitle: board?.title });
      } catch (e) {
        if (kind === "region") pageNote = null;
        throw e;
      }
      if (!out) { pageNote = { text: "Capture cancelled.", bad: false }; return; }
      const what = kind === "full" ? "Full page" : kind === "region" ? "Region" : "Visible area";
      pageNote = { text: `${what} stashed to ${board?.title ?? "your library"} (${out.width} × ${out.height})${out.cut ? ", cut at the canvas limit" : ""}.`, bad: false };
      await refreshRecent();
    });
  return el("div", { className: "row capture", role: "group", ariaLabel: "Capture this tab" },
    el("button", { id: "capture-visible", disabled: busy, onclick: go("visible") }, "Visible"),
    el("button", { id: "capture-full", disabled: busy, onclick: go("full") }, "Full page"),
    el("button", { id: "capture-region", disabled: busy, onclick: go("region") }, "Region"),
  );
}

function pageView(): Node {
  const sec = el("section", {}, el("h2", {}, "On this page"), captureRow());
  sec.append(el("button", { disabled: busy, id: "scan", onclick: () => run(async () => {
    const { tabId, windowId } = await currentTab(), scanId = ++scanSeq;
    dropScan(null);
    void ask({ type: "cancelThumbs", panel: PANEL_ID, scanId }).catch(() => undefined);
    const gen = (scanGen = life.begin(tabId, windowId));
    let r: ScanResult | { needsClick: true };
    try { r = await ask<ScanResult | { needsClick: true }>({ type: "scan", tabId, cap: CAP }); }
    catch (e) { dropScan(null); throw e; }
    if ("needsClick" in r) { dropScan(null); throw new Error("Saver cannot see this tab yet. Click the Saver icon in the toolbar while this tab is open, then Scan again."); }
    const documentId = r.documentId;
    if (typeof documentId !== "string" || !documentId) return dropScan(SCAN_STALE);
    life.ready(gen, () => ask<ScanVerdict>({ type: "alive", tabId, windowId, documentId }));
    const v = await life.verify(gen);
    if (v !== "ok") return dropScan(dropLine(v));
    if (gen !== scanGen) return;
    if (!life.live(gen)) return dropScan(dropLine(lastDrop?.gen === gen ? lastDrop.why : "stale"));
    picked.clear(); refusedSvg.clear(); pageNote = null; blockedBy = []; shown = PAGE_SIZE;
    scan = { ...r, documentId, tabId, windowId, scanId, gen };
    thumbQueue.reset(); thumbs.clear();
    void loadThumbs(scan);
    if (!r.items.length) pageNote = { text: `No images or videos of at least ${HOVER_MIN} px found on this page. A lazy page may show more after Scan more.`, bad: false };
  }) }, scan || pageNote?.text === SCAN_STALE || pageNote?.text === SCAN_NO_ACCESS ? "Scan again" : "Scan this page"));
  if (scan) {
    sec.append(scanMoreRow());
    const grid = el("div", { className: "grid" });
    for (const c of scan.items.slice(0, shown)) {
      const why = c.blocked ?? (refusedSvg.has(rowKey(c)) ? SVG_REFUSED : undefined);
      if (why) { grid.append(blockedCell(c.url, why)); continue; }
      if (!c.svg && (!mediaUrlAllowed(c.url) || ownFile(c.url))) { grid.append(blockedCell(c.url, ownFile(c.url) ? "Your own Stash House: not stashed" : "Local or private address: not stashed", "Blocked")); continue; }
      const key = rowKey(c);
      grid.append(el("button", { className: "cell", ariaPressed: String(picked.has(key)), title: c.alt || c.url, dataset: { url: c.url, key }, onclick: () => {
        if (picked.has(key)) picked.delete(key);
        else if (picked.size >= STASH_MAX) pageNote = { text: `One stash takes at most ${STASH_MAX} items. Stash these first, then pick more.`, bad: false };
        else picked.add(key);
        render();
      } }, ...cellView(c)));
    }
    sec.append(grid);
    const left = scan.items.length - shown;
    if (left > 0) sec.append(el("button", { id: "show-more", style: "margin-top:8px", onclick: () => { shown += PAGE_SIZE; render(); void loadThumbs(scan!); } }, `Show ${Math.min(left, PAGE_SIZE)} more of ${scan.items.length}`));
    const board = boards.find((b) => b.id === boardId), n = picked.size;
    sec.append(row(el("button", { className: "primary stash", id: "save", disabled: busy || n === 0, onclick: () => run(async () => {
      const items: Candidate[] = scan!.items.filter((c) => picked.has(rowKey(c)));
      picked.clear();
      await stashItems(items);
    }) }, n ? `Stash ${n} to ${board?.title ?? "library"}` : "Pick items to stash")));
    for (const b of blockedBy) sec.append(accessRow(b));
  }
  if (scan || pageNote) sec.append(el("p", { className: pageNote?.bad ? "note error" : "note muted", role: "status", id: "page-note" }, pageNote?.text ?? ""));
  return sec;
}

type StashOut = (StashResult & { item?: SavedItem })[];
async function stashItems(items: Candidate[], retried?: string) {
  const chosen = boardId;
  const board = boards.find((b) => b.id === chosen), s = scan;
  if (!s || (await life.verify(s.gen)) !== "ok" || scan !== s) return;
  let out: StashOut;
  try {
    out = await ask<StashOut>({ type: "save", tabId: s.tabId, windowId: s.windowId, documentId: s.documentId, items, pageUrl: s.pageUrl, pageTitle: s.pageTitle, boardId: chosen ?? undefined, boardTitle: board?.title });
  } catch (e) {
    if (e instanceof Error && (e.message === SCAN_STALE || e.message === SCAN_NO_ACCESS)) return void (scan === s && dropScan(e.message));
    throw e;
  }
  const bad = out.filter((o) => o.error);
  const done = `Stashed ${out.length - bad.length} to ${board?.title ?? "your library"}.`;
  if (scan !== s) message = done;
  else {
    blockedBy = retried === undefined ? blockedRows(items, out) : retryRows(blockedBy, retried, items, out);
    pageNote = bad.length ? { text: `${done} ${bad.map((b) => b.error).join("; ")}`, bad: true } : { text: done, bad: false };
  }
  await refreshRecent();
  boards = await ask<BoardRef[]>({ type: "boards" });
}

function markStale(gen: number, why: ScanDrop) {
  lastDrop = { gen, why };
  if (scan?.gen === gen) dropScan(dropLine(why));
}

function dropScan(line: string | null) {
  life.end();
  if (scan) void ask({ type: "cancelThumbs", panel: PANEL_ID, scanId: scan.scanId + 1 }).catch(() => undefined);
  scan = null; picked.clear(); refusedSvg.clear(); blockedBy = []; shown = PAGE_SIZE;
  thumbQueue.reset(); thumbs.clear();
  if (more) more.stop = true;
  pageNote = line ? { text: line, bad: false } : null;
  render();
}

function accessRow(b: { origin: string; items: Candidate[] }): Node {
  const name = host(b.origin), standing = "Allowed until you turn hover off or remove it in Chrome settings.";
  return el("div", {},
    row(el("button", { className: "access", disabled: busy, title: standing, dataset: { origin: b.origin }, onclick: () => {
      const asked = chrome.permissions.request({ origins: [b.origin] });
      void run(async () => {
        if (!(await asked)) throw new Error(`Chrome did not allow reading ${name}. Nothing was stashed from it.`);
        await stashItems(b.items, b.origin);
      });
    } }, `Always allow Saver to read ${name}`)),
    el("p", { className: "muted note" }, standing),
  );
}

function scanMoreRow(): Node {
  if (more) {
    const run0 = more;
    return row(el("span", { className: "muted" }, run0.stop ? "Stopping…" : `Scanning more… ${scan?.items.length ?? 0} found`), el("button", { id: "scan-stop", disabled: run0.stop, onclick: () => { run0.stop = true; render(); } }, "Stop"));
  }
  return row(el("button", { id: "scan-more", disabled: busy || (scan?.items.length ?? 0) >= CAP, onclick: () => run(async () => {
    const s = scan!, at = { tabId: s.tabId, documentId: s.documentId }, ctl = { stop: false };
    more = ctl; render();
    try {
      const end = await scanMore({
        begin: () => ask<number>({ type: "scrollStep", ...at, step: "begin", y: 0 }),
        step: () => ask<number>({ type: "scrollStep", ...at, step: "step", y: 0 }),
        wait: () => sleep(700),
        collect: async (isLive) => {
          const r = await ask<ScanResult | { needsClick: true }>({ type: "scan", tabId: s.tabId, cap: CAP });
          if ("needsClick" in r || r.documentId !== s.documentId) throw new Error("The page changed or closed");
          if (scan !== s) throw new Error("A new scan replaced this one");
          if (!isLive()) return 0;
          const have = new Set(s.items.map(rowKey));
          const fresh = r.items.filter((c) => !have.has(rowKey(c))).slice(0, Math.max(0, CAP - s.items.length));
          s.items.push(...fresh); render(); void loadThumbs(s);
          if (s.items.length >= CAP) ctl.stop = true;
          return fresh.length;
        },
        restore: (y) => ask<number>({ type: "scrollStep", ...at, step: "restore", y }),
        stopped: () => ctl.stop,
      });
      if (scan === s) pageNote = { text: scanMoreNote(end, s.items.length, CAP), bad: end.reason === "failed" || !end.back };
    } finally { more = null; }
  }) }, "Scan more"));
}

function thumbView(c: Candidate): Node {
  const thumb = thumbs.get(rowKey(c));
  return thumb ? el("img", { src: thumb, alt: c.alt, onload: noUpscale }) : el("span", { className: "muted" }, thumb === "" ? (c.kind === "video" ? "No poster" : "No preview") : "…");
}
function cellView(c: Candidate): Node[] {
  if (c.kind !== "video") return [thumbView(c)];
  const d = c.duration;
  const t = Math.round(d ?? 0);
  return [thumbView(c), el("span", { className: "mark" }, "Video", d ? ` ${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}` : "")];
}
function noUpscale(e: Event) {
  const img = e.currentTarget as HTMLImageElement;
  if (img.naturalWidth < img.clientWidth || img.naturalHeight < img.clientHeight) img.classList.add("small");
}
const liveCell = (key: string) => [...app.querySelectorAll<HTMLElement>(".grid .cell")].find((n) => n.dataset.key === key && !n.dataset.blocked);
function refuseSvg(c: Candidate) {
  const key = rowKey(c);
  refusedSvg.add(key);
  if (picked.delete(key)) return render();
  liveCell(key)?.replaceWith(blockedCell(c.url, SVG_REFUSED));
}
const showThumb = (c: Candidate) => liveCell(rowKey(c))?.replaceChildren(...cellView(c));

type ScanRef = ScanResult & { tabId: number; scanId: number };
const thumbQueue = new ThumbQueue<{ c: Candidate; s: ScanRef }>({
  key: (t) => rowKey(t.c),
  cache: thumbs,
  get: ({ c, s }) =>
    scan !== s ? Promise.resolve("")
    : c.svg ? ask<string>({ type: "thumb", tabId: s.tabId, documentId: s.documentId, url: c.url, svg: c.svg, panel: PANEL_ID, scanId: s.scanId }).catch((e: unknown) => {
        if (scan === s && e instanceof Error && e.message === SVG_REFUSED) refuseSvg(c);
        throw e;
      })
    : c.kind === "video" ? ask<string>({ type: "thumb", tabId: s.tabId, url: c.poster, panel: PANEL_ID, scanId: s.scanId })
    : ask<string>({ type: "thumb", tabId: s.tabId, url: c.url, panel: PANEL_ID, scanId: s.scanId }),
  show: ({ c, s }) => void (scan === s && showThumb(c)),
});
function loadThumbs(s: ScanRef) {
  const hasPoster = (c: Candidate) => !!c.poster && mediaUrlAllowed(c.poster) && !ownFile(c.poster);
  const rows = s.items.slice(0, shown);
  for (const c of rows) if (c.kind === "video" && !c.blocked && !hasPoster(c)) thumbs.set(rowKey(c), "");
  thumbQueue.add(rows.filter((c) => !c.blocked && (c.svg || (mediaUrlAllowed(c.url) && !ownFile(c.url))) && (c.kind !== "video" || hasPoster(c))).map((c) => ({ c, s })));
}

async function loadRecentThumbs(items: SavedItem[]) {
  const gen = ++recentGen;
  keepOnly(recentThumbs, items.map((r) => r.id));
  await fillCache({
    items: items.filter((r) => r.cover), key: (r) => r.id, cache: recentThumbs, isCurrent: () => gen === recentGen,
    get: (r) => ask<string>({ type: "recentThumb", itemId: r.id }),
    show: (r) => [...app.querySelectorAll<HTMLElement>(".recent .thumb")].find((n) => n.dataset.itemId === r.id)?.replaceChildren(recentThumbView(r)),
    workers: 2,
  });
}
function recentThumbView(r: SavedItem): Node {
  const thumb = recentThumbs.get(r.id);
  if (thumb) return el("img", { src: thumb, alt: "" });
  const none = !r.cover || thumb === "";
  return el("span", { className: none ? "muted none" : "muted" }, none ? "No preview" : "");
}
const ago = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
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
  const offNote = status?.server.startsWith("https://") ? ` Turning it off also removes Saver's access to ${serverHost(status.server)}: Saver will ask for it again.` : "";
  return el("section", {}, el("h2", {}, "Hover button"),
    el("div", { className: "row", style: "justify-content:space-between" }, el("span", {}, "Show Stash on images and videos on https pages"), toggle),
    el("p", { className: "muted note" }, on ? `On. Hover an image or video of at least ${HOVER_MIN} px and click Stash.${offNote}` : "Off. No script runs on the pages you visit."),
  );
}

function serverAccessRow(server: string): Node {
  return row(el("button", { className: "access", disabled: busy, dataset: { origin: server }, onclick: () => {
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
    list.append(el("li", {},
      el("span", { className: "thumb", dataset: { itemId: r.id } }, recentThumbView(r)),
      el("span", { className: "meta" }, el("span", { className: "title", title: r.title }, r.title), el("time", { className: "muted", dateTime: r.createdAt }, savedWhen(r.createdAt))),
      el("a", { href: `${server}/i/${encodeURIComponent(r.id)}`, target: "_blank", rel: "noreferrer", ariaLabel: `Open ${r.title} in Stash House` }, "Open"),
    ));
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
    boards = []; recent = []; life.end(); scan = null; boardId = null; pairingGen++; pageNote = null;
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
