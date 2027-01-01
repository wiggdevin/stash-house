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
interface Status { paired: boolean; server: string; defaultBoardId: string | null; pairing: { userCode: string; expiresAt: string } | null; offline?: boolean; noAccess?: boolean; note?: string; hover?: boolean }
let accessRefresh = false;
async function ask<T>(msg: unknown): Promise<T> {
  const r = await chrome.runtime.sendMessage<Reply<T>>(msg);
  if (!r.ok) { if (r.noServerAccess && !accessRefresh) { accessRefresh = true; void refresh().finally(() => (accessRefresh = false)); } throw new Error(r.error); }
  return r.data;
}

const app = document.getElementById("app")!;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag), { dataset, ...rest } = props as { dataset?: Record<string, string> };
  Object.assign(n, rest); if (dataset) Object.assign(n.dataset, dataset); n.append(...kids); return n;
}
const row = (...kids: (Node | string)[]) => el("div", { className: "row", style: "margin-top:8px" }, ...kids);
const sec = (heading: string, ...kids: (Node | string)[]) => el("section", {}, el("h2", {}, heading), ...kids);
const p = (text: string, className = "muted", props: Record<string, unknown> = {}) => el("p", { className, ...props }, text);
const btn = (label: string | Node, props: Record<string, unknown>) => el("button", { disabled: busy, ...props }, label);
const blockedCell = (url: string, title: string, text = title) => el("button", { className: "cell blocked", disabled: true, title, dataset: { url, blocked: "1" } }, el("span", {}, text));

let status: Status | null = null, boards: BoardRef[] = [], boardId: string | null = null;
let boardChoiceGen = 0, pairingGen = 0, scanSeq = 0, scanGen = 0, recentGen = 0, shown = 60;
let scan: (ScanResult & { documentId: string; tabId: number; windowId: number; scanId: number; gen: number }) | null = null;
let lastDrop: { gen: number; why: ScanDrop } | null = null, recent: SavedItem[] = [], message = "", error = "", busy = false;
let pageNote: { text: string; bad: boolean } | null = null, draftServer: string | null = null, pollTimer: ReturnType<typeof setInterval> | null = null;
let more: { stop: boolean } | null = null, blockedBy: { origin: string; items: Candidate[] }[] = [];
const life = new ScanLife(chrome.tabs, (gen, why) => { lastDrop = { gen, why }; if (scan?.gen === gen) dropScan(dropLine(why)); });
const PANEL_ID = crypto.randomUUID(), rowKey = (c: Candidate) => `${c.kind} ${c.url}`, CAP = 300, PAGE_SIZE = 60, STASH_MAX = 20;
const picked = new Set<string>(), refusedSvg = new Set<string>(), thumbs = new Map<string, string>(), recentThumbs = new Map<string, string>();

const boardOf = (id: string | null) => boards.find((b) => b.id === id);
const ownFile = (url: string) => !!status && onPairedServer(url, status.server);
const host = (origin: string) => origin.replace(/^https?:\/\//, "").replace(/\/\*$/, "");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const setNote = (text: string, bad = false) => { pageNote = { text, bad }; };
const refreshRecent = async () => { recent = await ask<SavedItem[]>({ type: "recent" }); void loadRecentThumbs(recent); };
const selectBoard = (id: string | null) => { boardChoiceGen++; boardId = id; if (status) status.defaultBoardId = id; };
const run = async (fn: () => Promise<void>) => { busy = true; error = ""; message = ""; render(); try { await fn(); } catch (e) { error = errText(e); } finally { busy = false; render(); } };
const currentTab = async () => { const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); if (tab?.id === undefined) throw new Error("No tab to scan"); return { tabId: tab.id, windowId: tab.windowId }; };

chrome.runtime.onMessage?.addListener((msg, sender) => { if (!sender.tab && (msg as { type?: string })?.type === "stash-board-picked") { boardChoiceGen++; void refresh(); } });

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
    if (status.pairing && !status.noAccess) startPolling(); else stopPolling();
  } catch (e) { error = errText(e); }
  render();
}

const stopPolling = () => { if (pollTimer) clearInterval(pollTimer); pollTimer = null; };
function startPolling() {
  if (pollTimer) return;
  const timer = setInterval(async () => {
    try {
      const r = await ask<{ state: string }>({ type: "pollPair" });
      if (pollTimer !== timer || r.state === "pending") return;
      stopPolling(); message = r.state === "paired" ? "Paired." : "";
      if (r.state === "closed") error = "Pairing was denied or timed out. Try again.";
      await refresh();
    } catch (e) { if (pollTimer === timer) { error = errText(e); render(); } }
  }, 2000);
  pollTimer = timer;
}

const grantBtn = (label: string, origin: string, origins: string[], denied: string, after: () => Promise<void>, title?: string) =>
  btn(label, { className: "access", ...(title ? { title } : {}), dataset: { origin }, onclick: () => {
    const asked = chrome.permissions.request({ origins });
    void run(async () => { if (!(await asked)) throw new Error(denied); await after(); });
  } });

function pairView(s: Status): Node {
  const server = el("input", { type: "url", value: draftServer ?? s.server, placeholder: SERVER_FORMS, title: SERVER_FORMS, ariaLabel: "Stash House address", id: "server" });
  server.oninput = () => (draftServer = server.value);
  if (s.pairing) return sec("Pair with Stash House",
    p("Check that the Stash House page shows this code, then Approve there."),
    p(s.pairing.userCode, "code", { dataset: { testid: "user-code" } }),
    s.noAccess ? serverAccessRow(s.server) : p("Waiting for approval…"),
    row(btn("Cancel", { id: "cancel-pair", onclick: () => run(async () => {
      stopPolling(); const r = await ask<{ released?: string }>({ type: "cancelPair" }); await refresh();
      if (r.released === "failed") throw new Error(releaseFailed(s.server));
    }) })),
  );
  return sec("Pair with Stash House",
    p("Saver sends the image or video you choose, its address, the page address and title to your Stash House server. Nothing else, nowhere else."),
    server, p("An https server: Chrome asks you to let Saver reach it. Chrome's permission covers the whole host, on every port.", "muted note"),
    row(btn("Pair", { className: "primary", id: "pair", onclick: () => {
      const asked = pairClick(server.value, { request: (origins) => chrome.permissions.request({ origins }), pair: (to) => ask({ type: "pair", server: to }) });
      draftServer = server.value; void run(async () => { await asked; draftServer = null; await refresh(); });
    } })),
  );
}

function boardsView(): Node {
  const search = el("input", { type: "search", placeholder: "Search boards", ariaLabel: "Search boards" });
  const list = el("div", { className: "boards", role: "listbox", ariaLabel: "Boards" });
  const draw = () => list.replaceChildren(...boards.filter((b) => b.title.toLowerCase().includes(search.value.trim().toLowerCase())).map((b) =>
    el("button", { className: "board", ariaPressed: String(b.id === boardId), dataset: { boardId: b.id }, onclick: () => {
      selectBoard(b.id); void ask({ type: "setDefaultBoard", boardId: b.id, boardTitle: b.title }).catch((e) => { error = errText(e); render(); }); render();
    } }, el("span", {}, b.title), el("span", { className: "muted" }, String(b.count))),
  ));
  search.oninput = draw; draw();
  const title = el("input", { type: "text", placeholder: "New board", ariaLabel: "New board title", maxLength: 200 });
  const add = btn("Add", { onclick: () => run(async () => {
    const t = title.value.trim(); if (!t) return;
    const pGen = pairingGen, b = await ask<BoardRef>({ type: "createBoard", title: t });
    if (pGen === pairingGen && status?.paired) { boards = [b, ...boards]; selectBoard(b.id); }
  }) });
  return sec("Board", search, list, row(title, add));
}

type CaptureOut = { item: SavedItem; width: number; height: number; frames: number; cut: boolean } | null;
function captureRow(): Node {
  const go = (kind: "visible" | "full" | "region") => () => run(async () => {
    const chosen = boardId, board = boardOf(chosen);
    if (kind === "region") { setNote("Drag on the page to pick a region. Esc cancels."); render(); }
    let out: CaptureOut;
    try { out = await ask<CaptureOut>({ type: "capture", tabId: (await currentTab()).tabId, kind, boardId: chosen ?? undefined, boardTitle: board?.title }); }
    catch (e) { if (kind === "region") pageNote = null; throw e; }
    if (!out) return setNote("Capture cancelled.");
    const what = kind === "full" ? "Full page" : kind === "region" ? "Region" : "Visible area";
    setNote(`${what} stashed to ${board?.title ?? "your library"} (${out.width} × ${out.height})${out.cut ? ", cut at the canvas limit" : ""}.`);
    await refreshRecent();
  });
  return el("div", { className: "row capture", role: "group", ariaLabel: "Capture this tab" },
    ...([["visible", "Visible"], ["full", "Full page"], ["region", "Region"]] as const).map(([k, l]) => btn(l, { id: `capture-${k}`, onclick: go(k) })),
  );
}

function pageView(): Node {
  const s = sec("On this page", captureRow(), btn(scan || pageNote?.text === SCAN_STALE || pageNote?.text === SCAN_NO_ACCESS ? "Scan again" : "Scan this page", { id: "scan", onclick: () => run(async () => {
    const { tabId, windowId } = await currentTab(), scanId = ++scanSeq;
    dropScan(null); void ask({ type: "cancelThumbs", panel: PANEL_ID, scanId }).catch(() => undefined);
    const gen = (scanGen = life.begin(tabId, windowId));
    let r: ScanResult | { needsClick: true };
    try { r = await ask<ScanResult | { needsClick: true }>({ type: "scan", tabId, cap: CAP }); } catch (e) { dropScan(null); throw e; }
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
    thumbQueue.reset(); thumbs.clear(); void loadThumbs(scan);
    if (!r.items.length) setNote(`No images or videos of at least ${HOVER_MIN} px found on this page. A lazy page may show more after Scan more.`);
  }) }));
  if (scan) {
    s.append(scanMoreRow(), el("div", { className: "grid" }, ...scan.items.slice(0, shown).map((c) => {
      const key = rowKey(c), why = c.blocked ?? (refusedSvg.has(key) ? SVG_REFUSED : undefined);
      if (why) return blockedCell(c.url, why);
      if (!c.svg && (!mediaUrlAllowed(c.url) || ownFile(c.url))) return blockedCell(c.url, ownFile(c.url) ? "Your own Stash House: not stashed" : "Local or private address: not stashed", "Blocked");
      return el("button", { className: "cell", ariaPressed: String(picked.has(key)), title: c.alt || c.url, dataset: { url: c.url, key }, onclick: () => {
        if (picked.has(key)) picked.delete(key);
        else if (picked.size >= STASH_MAX) setNote(`One stash takes at most ${STASH_MAX} items. Stash these first, then pick more.`);
        else picked.add(key);
        render();
      } }, ...cellView(c));
    })));
    const left = scan.items.length - shown, board = boardOf(boardId), n = picked.size;
    if (left > 0) s.append(el("button", { id: "show-more", style: "margin-top:8px", onclick: () => { shown += PAGE_SIZE; render(); void loadThumbs(scan!); } }, `Show ${Math.min(left, PAGE_SIZE)} more of ${scan.items.length}`));
    s.append(row(btn(n ? `Stash ${n} to ${board?.title ?? "library"}` : "Pick items to stash", { className: "primary stash", id: "save", disabled: busy || n === 0, onclick: () => run(async () => {
      const items = scan!.items.filter((c) => picked.has(rowKey(c))); picked.clear(); await stashItems(items);
    }) })), ...blockedBy.map(accessRow));
  }
  if (scan || pageNote) s.append(p(pageNote?.text ?? "", pageNote?.bad ? "note error" : "note muted", { role: "status", id: "page-note" }));
  return s;
}

type StashOut = (StashResult & { item?: SavedItem })[];
async function stashItems(items: Candidate[], retried?: string) {
  const chosen = boardId;
  const board = boardOf(chosen), s = scan;
  if (!s || (await life.verify(s.gen)) !== "ok" || scan !== s) return;
  let out: StashOut;
  try { out = await ask<StashOut>({ type: "save", tabId: s.tabId, windowId: s.windowId, documentId: s.documentId, items, pageUrl: s.pageUrl, pageTitle: s.pageTitle, boardId: chosen ?? undefined, boardTitle: board?.title }); }
  catch (e) { if (e instanceof Error && (e.message === SCAN_STALE || e.message === SCAN_NO_ACCESS)) return void (scan === s && dropScan(e.message)); throw e; }
  const bad = out.filter((o) => o.error), done = `Stashed ${out.length - bad.length} to ${board?.title ?? "your library"}.`;
  if (scan !== s) message = done;
  else { blockedBy = retried === undefined ? blockedRows(items, out) : retryRows(blockedBy, retried, items, out); setNote(bad.length ? `${done} ${bad.map((b) => b.error).join("; ")}` : done, bad.length > 0); }
  await refreshRecent(); boards = await ask<BoardRef[]>({ type: "boards" });
}

function dropScan(line: string | null) {
  life.end();
  if (scan) void ask({ type: "cancelThumbs", panel: PANEL_ID, scanId: scan.scanId + 1 }).catch(() => undefined);
  scan = null; picked.clear(); refusedSvg.clear(); blockedBy = []; shown = PAGE_SIZE; thumbQueue.reset(); thumbs.clear();
  if (more) more.stop = true;
  pageNote = line ? { text: line, bad: false } : null; render();
}

function accessRow(b: { origin: string; items: Candidate[] }): Node {
  const name = host(b.origin), standing = "Allowed until you turn hover off or remove it in Chrome settings.";
  return el("div", {}, row(grantBtn(`Always allow Saver to read ${name}`, b.origin, [b.origin], `Chrome did not allow reading ${name}. Nothing was stashed from it.`, () => stashItems(b.items, b.origin), standing)), p(standing, "muted note"));
}

function scanMoreRow(): Node {
  if (more) {
    const run0 = more;
    return row(el("span", { className: "muted" }, run0.stop ? "Stopping…" : `Scanning more… ${scan?.items.length ?? 0} found`), el("button", { id: "scan-stop", disabled: run0.stop, onclick: () => { run0.stop = true; render(); } }, "Stop"));
  }
  return row(btn("Scan more", { id: "scan-more", disabled: busy || (scan?.items.length ?? 0) >= CAP, onclick: () => run(async () => {
    const s = scan!, at = { tabId: s.tabId, documentId: s.documentId }, ctl = { stop: false };
    const step = (op: "begin" | "step" | "restore", y = 0) => ask<number>({ type: "scrollStep", ...at, step: op, y });
    more = ctl; render();
    try {
      const end = await scanMore({
        begin: () => step("begin"), step: () => step("step"), wait: () => new Promise<void>((r) => setTimeout(r, 700)),
        collect: async (isLive) => {
          const r = await ask<ScanResult | { needsClick: true }>({ type: "scan", tabId: s.tabId, cap: CAP });
          if ("needsClick" in r || r.documentId !== s.documentId || r.pageUrl !== s.pageUrl) throw new Error("The page changed or closed");
          if (scan !== s) throw new Error("A new scan replaced this one");
          if (!isLive()) return 0;
          const have = new Set(s.items.map(rowKey)), fresh = r.items.filter((c) => !have.has(rowKey(c))).slice(0, Math.max(0, CAP - s.items.length));
          s.items.push(...fresh); render(); void loadThumbs(s);
          if (s.items.length >= CAP) ctl.stop = true;
          return fresh.length;
        },
        restore: (y) => step("restore", y), stopped: () => ctl.stop,
      });
      if (scan === s) setNote(scanMoreNote(end, s.items.length, CAP), end.reason === "failed" || !end.back);
    } finally { more = null; }
  }) }));
}

const thumbView = (c: Candidate) => { const thumb = thumbs.get(rowKey(c)); return thumb ? el("img", { src: thumb, alt: c.alt, onload: noUpscale }) : el("span", { className: "muted" }, thumb === "" ? (c.kind === "video" ? "No poster" : "No preview") : "…"); };
function cellView(c: Candidate): Node[] {
  if (c.kind !== "video") return [thumbView(c)];
  const d = c.duration;
  const t = Math.round(d ?? 0);
  return [thumbView(c), el("span", { className: "mark" }, "Video", d ? ` ${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}` : "")];
}
function noUpscale(e: Event) { const img = e.currentTarget as HTMLImageElement; if (img.naturalWidth < img.clientWidth || img.naturalHeight < img.clientHeight) img.classList.add("small"); }
const liveCell = (key: string) => [...app.querySelectorAll<HTMLElement>(".grid .cell")].find((n) => n.dataset.key === key && !n.dataset.blocked);
function refuseSvg(c: Candidate) { const key = rowKey(c); refusedSvg.add(key); if (picked.delete(key)) return render(); liveCell(key)?.replaceWith(blockedCell(c.url, SVG_REFUSED)); }
const showThumb = (c: Candidate) => liveCell(rowKey(c))?.replaceChildren(...cellView(c));

type ScanRef = ScanResult & { tabId: number; scanId: number };
const thumbQueue = new ThumbQueue<{ c: Candidate; s: ScanRef }>({
  key: (t) => rowKey(t.c), cache: thumbs,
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
  const hasPoster = (c: Candidate) => !!c.poster && mediaUrlAllowed(c.poster) && !ownFile(c.poster), rows = s.items.slice(0, shown);
  for (const c of rows) if (c.kind === "video" && !c.blocked && !hasPoster(c)) thumbs.set(rowKey(c), "");
  thumbQueue.add(rows.filter((c) => !c.blocked && (c.svg || (mediaUrlAllowed(c.url) && !ownFile(c.url))) && (c.kind !== "video" || hasPoster(c))).map((c) => ({ c, s })));
}

async function loadRecentThumbs(items: SavedItem[]) {
  const gen = ++recentGen; keepOnly(recentThumbs, items.map((r) => r.id));
  await fillCache({
    items: items.filter((r) => r.cover), key: (r) => r.id, cache: recentThumbs, isCurrent: () => gen === recentGen, workers: 2,
    get: (r) => ask<string>({ type: "recentThumb", itemId: r.id }),
    show: (r) => [...app.querySelectorAll<HTMLElement>(".recent .thumb")].find((n) => n.dataset.itemId === r.id)?.replaceChildren(recentThumbView(r)),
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
  const t = Date.parse(iso); if (Number.isNaN(t)) return "";
  const s = Math.round((t - now) / 1000); if (Math.abs(s) < 45) return "just now";
  const pick = ([["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]] as const).find(([, u]) => Math.abs(s) >= u) ?? (["minute", 60] as const);
  return ago.format(Math.round(s / pick[1]), pick[0]);
}

function hoverView(): Node {
  const on = status?.hover === true;
  const toggle = btn(el("span", { className: "knob" }), { id: "hover-toggle", role: "switch", ariaChecked: String(on), className: on ? "switch on" : "switch", onclick: () => {
    const asked = on ? null : chrome.permissions.request({ origins: HOVER_ORIGINS });
    void run(async () => {
      if (asked && !(await asked)) throw new Error("The hover button needs access to web pages. Chrome did not allow it.");
      const r = await ask<{ released?: boolean }>({ type: "setHover", on: !on }); await refresh();
      if (r.released === false) throw new Error(HOVER_RELEASE_FAILED);
    });
  } });
  const offNote = status?.server.startsWith("https://") ? ` Turning it off also removes Saver's access to ${serverHost(status.server)}: Saver will ask for it again.` : "";
  return sec("Hover button",
    el("div", { className: "row", style: "justify-content:space-between" }, el("span", {}, "Show Stash on images and videos on https pages"), toggle),
    p(on ? `On. Hover an image or video of at least ${HOVER_MIN} px and click Stash.${offNote}` : "Off. No script runs on the pages you visit.", "muted note"),
  );
}

const serverAccessRow = (server: string): Node =>
  row(grantBtn(`Allow Saver to reach ${serverHost(server)}`, server, [serverPattern(server)!], `Chrome did not allow Saver to reach ${serverHost(server)}.`, refresh));

const recentView = (server: string): Node => sec("Recent stashes", el("ul", { className: "recent", id: "recent" }, ...(recent.length
  ? recent.map((r) => el("li", {},
      el("span", { className: "thumb", dataset: { itemId: r.id } }, recentThumbView(r)),
      el("span", { className: "meta" }, el("span", { className: "title", title: r.title }, r.title), el("time", { className: "muted", dateTime: r.createdAt }, savedWhen(r.createdAt))),
      el("a", { href: `${server}/i/${encodeURIComponent(r.id)}`, target: "_blank", rel: "noreferrer", ariaLabel: `Open ${r.title} in Stash House` }, "Open"),
    ))
  : [el("li", { className: "muted" }, "Nothing stashed from this browser yet.")])));

function render() {
  const kids: Node[] = [el("div", { className: "row", style: "justify-content:space-between" }, el("h1", {}, "Stash House Saver"), status?.paired ? el("button", { onclick: () => run(async () => {
    const server = status?.server ?? "", out = await ask<{ revoked: boolean; released?: string }>({ type: "unpair" });
    if (out.revoked) message = "Unpaired. The token is revoked.";
    else error = `Unpaired here, but Stash House did not answer: the token stays valid until you revoke it on ${server || "your server"}/connect-extension.`;
    if (out.released === "failed") error = `${error} ${releaseFailed(server)}`.trim();
    boards = []; recent = []; life.end(); scan = null; boardId = null; pairingGen++; pageNote = null;
    await refresh();
  }) }, "Unpair") : "")];
  if (message) kids.push(p(message, "muted", { role: "status" }));
  if (error) kids.push(p(error, "error", { role: "alert" }));
  if (!status) kids.push(p("Loading…"));
  else if (!status.paired) kids.push(pairView(status));
  else if (status.noAccess) kids.push(serverAccessRow(status.server));
  else if (status.offline) kids.push(p(`Stash House at ${status.server} is not answering.`, "error"));
  else kids.push(boardsView(), pageView(), hoverView(), recentView(status.server));
  app.replaceChildren(...kids);
}

render(); void refresh();
