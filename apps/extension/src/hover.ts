import {
  bgUrl, eligible, enterAnimation, exitAnimation, COMPACT_WORD_SCALE, compactWidth, HOVER_BTN, HOVER_COMPACT, HOVER_INTENT_MS,
  type HoverDestination, hoverFailure, isCompact, isShown, largestSrc, mediaUnder, placeButton, placeCompact, svgOverBudget, videoSource, videoUnder,
} from "./hover-logic.ts";
import { openPicker, pickerStyle } from "./hover-picker.ts";
import { WORD_HEIGHT, WORDS } from "./stash-word.ts";

declare global { interface Window { __stashHover?: () => void; } }

type Word = keyof typeof WORDS;
const PILL_EXTRA = 11 + 14 + 6 + 13;
const STASHED_MS = 2500;

function newSaveId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const hex = (n: number) => Math.floor(Math.random() * 16 ** n).toString(16).padStart(n, "0");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${hex(3)}-${hex(6)}${hex(6)}`;
}

(function start() {
  if (window.top !== window || window.__stashHover) return;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const host = document.createElement("stash-house-hover");
  host.style.cssText = "all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; contain: layout style !important; display: block !important;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    :host { all: initial; }
    button { all: initial; box-sizing: border-box; position: fixed; top: 0; left: 0; width: max-content; direction: ltr; display: none; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 13px 0 11px; border-radius: 999px; background: #0a0a0a; color: #fafafa; font: 600 13px/1 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 1px 0 rgba(255,255,255,.12) inset, 0 6px 20px rgba(0,0,0,.28); cursor: pointer; pointer-events: auto; will-change: transform, opacity; transform-origin: 20% 50%; white-space: nowrap; }
    button:hover { background: #1c1c1c; }
    button:focus-visible { outline: 2px solid #fafafa; outline-offset: 2px; }
    button[data-state="stashed"] { background: #1d9e55; }
    button[data-state="error"] { background: #e5484d; width: auto; padding: 0 12px; white-space: nowrap; }
    .icon { width: 14px; height: 14px; flex: none; }
    .word { display: block; flex: none; height: ${WORD_HEIGHT}px; }
    .destination, .err { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .destination { margin-left: -2px; }
    .err, button[data-word-only] .destination, button[data-state]:not([data-state=""]) .destination { display: none; }
    button[data-state="error"] .word { display: none; }
    button[data-state="error"] .err { display: inline; }
    button[data-compact] { height: ${HOVER_COMPACT}px; padding: 0 9px 0 8px; gap: 4px; }
    button[data-compact] .icon { width: 11px; height: 11px; }
    button[data-compact] .word { height: ${(WORD_HEIGHT * COMPACT_WORD_SCALE).toFixed(2)}px; }
    button[data-compact] .destination { margin-left: -1px; font-size: 11px; }
    button[data-compact] .err { display: none; }
    ${pickerStyle}
  </style><button type="button"><svg class="icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 2.5h8v11l-4-2.6-4 2.6z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg><svg class="word" aria-hidden="true"><path fill="currentColor"/></svg><span class="destination"></span><span class="err">Failed</span></button>
    <button type="button" class="caret" aria-label="Choose a board to stash to" title="Choose board" aria-haspopup="dialog" aria-expanded="false"></button>`;
  const caret = root.querySelector<HTMLButtonElement>(".caret")!;
  const picking = () => caret.getAttribute("aria-expanded") === "true";
  let closePicker: ((restore?: boolean) => void) | undefined;
  const btn = root.querySelector("button")!;
  const word = root.querySelector<SVGSVGElement>("svg.word")!;
  const wordPath = word.querySelector("path")!;
  const suffix = root.querySelector<HTMLSpanElement>(".destination")!;
  const label = root.querySelector<HTMLSpanElement>(".err")!;
  document.documentElement.append(host);
  let destination: HoverDestination | undefined, reading = false, revision = 0;

  function say(w: Word) {
    if (w !== "stash") caret.style.display = "none";
    const g = WORDS[w], k = btn.hasAttribute("data-compact") ? COMPACT_WORD_SCALE : 1;
    word.setAttribute("viewBox", `0 0 ${g.width} ${WORD_HEIGHT}`);
    word.setAttribute("width", (g.width * k).toFixed(2));
    word.setAttribute("height", (WORD_HEIGHT * k).toFixed(2));
    wordPath.setAttribute("d", g.d);
    btn.removeAttribute("title");
    if (w === "stash") {
      suffix.textContent = destination === undefined ? (reading ? "…" : "· Check panel") : `to ${destination?.title ?? "library"}`;
      btn.title = `Stash ${suffix.textContent}`;
    }
    btn.setAttribute("aria-label", w === "stash" ? btn.title : g.text);
  }

  type Media = HTMLImageElement | HTMLVideoElement | SVGSVGElement | HTMLElement;
  type MediaSave = { state: "stashing"; clientSaveId: string } | { state: "stashed"; clientSaveId: string; until: number };
  let target: Media | null = null, resolved: Media | null = null, shownUrl: string | null = null, shownKey: string | null = null;
  let intent: ReturnType<typeof setTimeout> | undefined, exitTimer: ReturnType<typeof setTimeout> | undefined, confirmTimer: ReturnType<typeof setTimeout> | undefined;
  let shown = false, anim: Animation | null = null;
  const saves = new Map<string, MediaSave>();
  const saveKey = (m: Media, url: string) => `${m instanceof HTMLVideoElement ? "video" : "image"} ${url}`;
  const saveStateOf = (key: string): MediaSave | null => {
    const entry = saves.get(key);
    if (!entry || entry.state === "stashing") return entry ?? null;
    if (entry.until <= Date.now()) { saves.delete(key); return null; }
    return entry;
  };
  const pruneSaves = () => {
    if (saves.size <= 50) return;
    const t = Date.now();
    for (const [k, v] of saves) if (v.state === "stashed" && v.until <= t) saves.delete(k);
  };

  function place(r: DOMRect, nextWord: Word) {
    const regular = Math.ceil(WORDS.stashing.width + PILL_EXTRA);
    const compact = isCompact(r) || innerWidth < regular + 8 || innerHeight < HOVER_BTN.h + 8;
    btn.toggleAttribute("data-compact", compact);
    btn.removeAttribute("data-word-only");
    btn.dataset.state = nextWord === "stash" ? "" : nextWord;
    say(nextWord);
    btn.style.display = "flex";
    btn.style.minWidth = "";
    const limit = Math.min(innerWidth - 8, compact ? Math.min(192, r.width - 12) : Math.min(264, r.width - 20 - HOVER_BTN.h - 4));
    btn.style.maxWidth = `${limit}px`;
    const minimum = compact ? compactWidth(WORDS.stashing.width) : regular;
    let width = Math.max(minimum, Math.min(limit, btn.offsetWidth + 1));
    let p = compact ? placeCompact(r, innerWidth, innerHeight, width) : null;
    if (compact && (!p || p.outside || width === minimum || p.x < r.left || p.x + width > r.right || p.y < r.top || p.y + HOVER_COMPACT > r.bottom)) {
      btn.setAttribute("data-word-only", "");
      width = minimum;
      p = placeCompact(r, innerWidth, innerHeight, width);
      const x = Math.round(r.left + (r.width - width) / 2);
      if (p?.outside && x >= 4 && x + width <= innerWidth - 4) p.x = x;
    }
    const position = compact ? p : placeButton(r, innerWidth, innerHeight, width);
    if (!position) { if (shown) hide(true); else btn.style.display = "none"; return null; }
    btn.style.maxWidth = `${width}px`;
    if (!btn.hasAttribute("data-word-only")) btn.style.minWidth = btn.style.maxWidth;
    if (shown && anim?.playState === "running") anim.finish();
    btn.style.transform = `translate(${position.x}px, ${position.y}px)`;
    if (nextWord === "stash" && destination !== undefined) {
      const size = compact ? HOVER_COMPACT : HOVER_BTN.h;
      caret.toggleAttribute("data-compact", compact);
      const right = position.x + btn.offsetWidth + 4, left = position.x - size - 4;
      const x = right + size <= innerWidth - 4 ? right : left >= 4 ? left : position.x;
      const y = x !== position.x ? position.y : position.y + size * 2 + 8 <= innerHeight ? position.y + size + 4 : position.y - size - 4;
      caret.style.transform = `translate(${x}px, ${y}px)`;
      caret.style.display = "flex";
    } else caret.style.display = "none";
    return position;
  }

  async function refreshDestination() {
    closePicker?.(true);
    const request = ++revision;
    reading = true; destination = undefined;
    if (shown && !btn.dataset.state) say("stash");
    const reply = await chrome.runtime.sendMessage<{ ok: boolean; data: HoverDestination }>({ type: "hover-destination" }).catch(() => undefined);
    if (request !== revision) return;
    reading = false;
    destination = reply?.ok ? reply.data : undefined;
    if (shown && target && !btn.dataset.state) place(target.getBoundingClientRect(), "stash");
  }

  function show(m: Media) {
    const r = m.getBoundingClientRect();
    if (!eligible(r, innerWidth, innerHeight)) return;
    const url = addressOf(m);
    if (!url) return;
    const key = saveKey(m, url), cur = saveStateOf(key), p = place(r, cur?.state ?? "stash");
    if (!p) return;
    clearTimeout(exitTimer); clearTimeout(confirmTimer);
    target = m; shownUrl = url; shownKey = key;
    const left = cur?.state === "stashed" ? Math.max(1, cur.until - Date.now()) : 0;
    if (left > 0) confirmTimer = setTimeout(() => hide(true), left);
    if (shown) return;
    shown = true;
    anim?.cancel();
    const e = enterAnimation(reduced.matches);
    anim = btn.animate(e.keyframes.map((k) => ({ ...k, transform: `translate(${p.x}px, ${p.y}px) ${k.transform ?? ""}`.trim() })), e.options);
  }

  function hide(now = false) {
    clearTimeout(intent); clearTimeout(exitTimer);
    if (!shown) return;
    const go = () => {
      clearTimeout(exitTimer); clearTimeout(confirmTimer);
      closePicker?.();
      caret.style.display = "none";
      shown = false; target = shownUrl = shownKey = resolved = null;
      anim?.cancel();
      const base = btn.style.transform, x = exitAnimation(reduced.matches);
      const a = (anim = btn.animate(x.keyframes.map((k) => ({ ...k, transform: `${base} ${k.transform ?? ""}`.trim() })), x.options));
      a.onfinish = () => { if (!shown) btn.style.display = "none"; };
    };
    if (now) { clearTimeout(confirmTimer); go(); }
    else exitTimer = setTimeout(go, 180);
  }

  const isImg = (n: unknown): n is HTMLImageElement => n instanceof HTMLImageElement;
  const isSvg = (n: unknown): n is SVGSVGElement => n instanceof SVGSVGElement;
  const shownEl = (el: Element): boolean => isShown(getComputedStyle(el), el.getBoundingClientRect());
  const mediaOf = (n: EventTarget | null): HTMLImageElement | null => (isImg(n) && n.currentSrc && shownEl(n) ? n : null);
  const sourceOf = (v: HTMLVideoElement) =>
    videoSource({ currentSrc: v.currentSrc, src: v.src, sources: Array.from(v.querySelectorAll("source"), (s) => ({ src: s.src, type: s.type })), drm: !!v.mediaKeys, stream: !!v.srcObject });
  const videoUrl = (v: HTMLVideoElement) => { const g = sourceOf(v); return g && "url" in g ? g.url : null; };
  const videoWhy = (v: HTMLVideoElement) => { const g = sourceOf(v); return g && "blocked" in g ? g.blocked : null; };
  const svgKey = (s: SVGSVGElement): { index: number; hash: number } | null => {
    const index = Array.prototype.indexOf.call(document.querySelectorAll("svg"), s);
    if (index < 0 || svgOverBudget(s)) return null;
    const text = s.outerHTML;
    let hash = 5381;
    for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    return { index, hash };
  };
  const addressOf = (m: Media): string | null => {
    if (m instanceof HTMLVideoElement) return videoUrl(m);
    if (isImg(m)) return m.currentSrc || null;
    if (isSvg(m)) { const k = svgKey(m); return k ? `inline-svg:${k.index}:${k.hash}` : null; }
    return bgUrl(getComputedStyle(m).backgroundImage);
  };
  const outerSvg = (s: SVGSVGElement): SVGSVGElement => {
    let top = s;
    for (let up = s.parentElement?.closest("svg"); up; up = up.parentElement?.closest("svg")) top = up;
    return top;
  };
  const videoAt = (e: { composedPath(): EventTarget[]; target: EventTarget | null; clientX: number; clientY: number }): HTMLVideoElement | null => {
    const first = e.composedPath()[0], start = first instanceof Element ? first : e.target instanceof Element ? e.target : null;
    const under = (v: Element) => { const r = v.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; };
    return videoUnder<Element>(start, (v) => v instanceof HTMLVideoElement && under(v) && shownEl(v) && videoUrl(v) !== null) as HTMLVideoElement | null;
  };
  const stackAt = (x: number, y: number): Media | null => {
    const stack = document.elementsFromPoint(x, y).filter((el) => el !== host && el !== document.documentElement);
    const got = mediaUnder(stack, { x, y }, (el) => {
      const cs = getComputedStyle(el);
      const solid = /^rgb\(/.test(cs.backgroundColor) || /^rgba\(.*,\s*1\)$/.test(cs.backgroundColor);
      return { opaque: solid && cs.opacity === "1", bg: cs.backgroundImage, shown: shownEl(el) };
    });
    if (!got) return null;
    if (isSvg(got)) return outerSvg(got);
    if (isImg(got)) return got.currentSrc ? got : null;
    return got instanceof HTMLElement && bgUrl(getComputedStyle(got).backgroundImage) ? got : null;
  };
  const mediaAt = (e: PointerEvent | MouseEvent): Media | null => mediaOf(e.target) ?? videoAt(e) ?? stackAt(e.clientX, e.clientY);

  const linkOf = (m: Element): string | undefined => {
    const a = m.closest("a[href]") as HTMLAnchorElement | null;
    return a && /^https?:/i.test(a.href) && a.href.length <= 2048 ? a.href : undefined;
  };
  const bestOf = (img: HTMLImageElement): string | undefined => {
    const shownW = img.getBoundingClientRect().width;
    const pic = img.parentElement?.tagName === "PICTURE" ? img.parentElement : null;
    let sets = [img.getAttribute("srcset") ?? ""];
    if (pic) {
      for (const s of Array.from(pic.children)) {
        if (s.tagName !== "SOURCE") continue;
        const media = s.getAttribute("media");
        if (media && !matchMedia(media).matches) continue;
        const type = (s.getAttribute("type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (type && !/^image\/(jpe?g|pjpeg|a?png|webp|gif|avif|svg\+xml)$/.test(type)) continue;
        if (s.getAttribute("srcset")) { sets = [s.getAttribute("srcset")!]; break; }
      }
    }
    const got = largestSrc(sets.filter(Boolean), document.baseURI, shownW);
    return got && got.length <= 2048 && got !== img.currentSrc ? got : undefined;
  };
  const messageFor = (m: Media, url: string, clientSaveId: string): object => {
    const link = linkOf(m), at = { ...(link ? { link } : {}), clientSaveId, destination };
    if (m instanceof HTMLVideoElement) return { type: "hover-save", url, kind: "video", alt: "", w: m.videoWidth, h: m.videoHeight, ...at };
    if (isImg(m)) { const best = bestOf(m); return { type: "hover-save", url, kind: "image", alt: m.alt, w: m.naturalWidth, h: m.naturalHeight, ...(best ? { best } : {}), ...at }; }
    const r = m.getBoundingClientRect();
    if (isSvg(m)) { const k = svgKey(m)!; return { type: "hover-save-svg", index: k.index, hash: k.hash, w: Math.round(r.width), h: Math.round(r.height), ...at }; }
    return { type: "hover-save", url, kind: "image", alt: "", w: 0, h: 0, ...at };
  };

  const onOver = (e: PointerEvent) => {
    if (!e.isTrusted || picking()) return;
    if (e.composedPath()[0] === btn || e.target === host) { clearTimeout(intent); resolved = target; clearTimeout(exitTimer); return; }
    const m = mediaAt(e);
    resolved = m; clearTimeout(intent);
    if (!m) { if (shown) hide(); return; }
    if (m === target && shown) { clearTimeout(exitTimer); return; }
    intent = setTimeout(() => show(m), HOVER_INTENT_MS);
  };
  let moveFrame = 0, lastMove: PointerEvent | null = null;
  const onMove = (e: PointerEvent) => {
    if (!e.isTrusted) return;
    const path = e.composedPath();
    lastMove = { isTrusted: true, target: e.target, clientX: e.clientX, clientY: e.clientY, composedPath: () => path } as unknown as PointerEvent;
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      const ev = lastMove; lastMove = null;
      if (!ev || ev.composedPath()[0] === btn || ev.target === host) return;
      if (mediaAt(ev) !== resolved) onOver(ev);
    });
  };
  const onOut = (e: PointerEvent) => { if (!e.relatedTarget && !picking()) hide(); };
  const onScroll = () => hide(true);
  let pressed: HoverDestination | undefined;
  btn.addEventListener("pointerdown", () => { pressed = destination; });
  const onClick = (e: MouseEvent | KeyboardEvent, pick?: HoverDestination) => {
    e.preventDefault(); e.stopPropagation();
    if (!e.isTrusted || !target || btn.dataset.state === "stashing" || btn.dataset.state === "stashed") return;
    closePicker?.();
    if (reading || (pick === undefined && e.detail > 0 && pressed !== destination)) return;
    if (destination === undefined || btn.dataset.state === "error") { clearTimeout(confirmTimer); btn.dataset.state = ""; void refreshDestination(); return; }
    const m = target;
    const now = m.isConnected && eligible(m.getBoundingClientRect(), innerWidth, innerHeight) ? addressOf(m) : null;
    if (!now || now !== shownUrl) {
      fail({ error: (m instanceof HTMLVideoElement && m.isConnected ? videoWhy(m) : null) ?? "Hover again: the video or image changed" });
      return;
    }
    const key = saveKey(m, now), existing = saveStateOf(key);
    if (existing) { btn.dataset.state = existing.state; say(existing.state); return; }
    const clientSaveId = newSaveId();
    pruneSaves();
    saves.set(key, { state: "stashing", clientSaveId });
    clearTimeout(confirmTimer);
    btn.dataset.state = "stashing";
    say("stashing");
    const isStillShowing = () => shown && shownKey === key;
    chrome.runtime
      .sendMessage({ ...messageFor(m, now, clientSaveId), ...(pick !== undefined ? { pick } : {}) })
      .then((r) => {
        const res = r as { ok?: boolean; destinationChanged?: boolean } | undefined;
        if (res?.ok !== true) {
          if (saves.get(key)?.clientSaveId === clientSaveId) saves.delete(key);
          if (res?.destinationChanged) { if (isStillShowing()) btn.dataset.state = ""; void refreshDestination(); return; }
          if (isStillShowing()) fail(r, false);
          return;
        }
        saves.set(key, { state: "stashed", clientSaveId, until: Date.now() + STASHED_MS });
        if (isStillShowing()) { btn.dataset.state = "stashed"; say("stashed"); }
      })
      .catch((err: unknown) => {
        if (saves.get(key)?.clientSaveId === clientSaveId) saves.delete(key);
        if (isStillShowing()) fail({ error: err instanceof Error ? err.message : undefined }, false);
      })
      .finally(() => {
        if (!isStillShowing() || !btn.dataset.state) return;
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => hide(true), btn.dataset.state === "error" ? 3200 : STASHED_MS);
      });
  };
  function fail(r: unknown, hideSoon = true) {
    caret.style.display = "none";
    const f = hoverFailure(r);
    btn.dataset.state = "error";
    label.textContent = f.label;
    btn.title = f.reason;
    btn.setAttribute("aria-label", f.aria);
    btn.style.minWidth = btn.style.maxWidth = "";
    if (target && !btn.hasAttribute("data-compact")) {
      btn.style.maxWidth = `${innerWidth - 8}px`;
      const p = placeButton(target.getBoundingClientRect(), innerWidth, innerHeight, btn.offsetWidth);
      btn.style.transform = `translate(${p.x}px, ${p.y}px)`;
    }
    if (hideSoon) { clearTimeout(confirmTimer); confirmTimer = setTimeout(() => hide(true), 2400); }
  }
  const opts = { capture: true, passive: true } as const;
  document.addEventListener("pointerover", onOver, opts);
  document.addEventListener("pointerout", onOut, opts);
  document.addEventListener("pointermove", onMove, opts);
  addEventListener("scroll", onScroll, opts);
  addEventListener("resize", onScroll, opts);
  btn.addEventListener("click", onClick);
  function togglePicker(e: MouseEvent | KeyboardEvent) {
    e.preventDefault(); e.stopPropagation();
    if (!e.isTrusted || !target || reading || destination === undefined || btn.dataset.state) return;
    if (picking()) return closePicker?.(true);
    clearTimeout(intent); clearTimeout(exitTimer); anim?.finish();
    closePicker = openPicker(caret, btn, target, destination, onClick, refreshDestination, () => hide(true));
  }
  caret.addEventListener("click", togglePicker);
  caret.addEventListener("keydown", (e) => {
    if (!e.isTrusted) return;
    if (e.key === "Tab" && picking()) closePicker?.();
    if (e.key === "ArrowDown" || e.key === "Enter") togglePicker(e);
    if (e.key === "Escape") closePicker?.(true);
  });

  function teardown() {
    closePicker?.(); revision++;
    clearTimeout(intent); clearTimeout(exitTimer); clearTimeout(confirmTimer);
    document.removeEventListener("pointerover", onOver, opts);
    document.removeEventListener("pointerout", onOut, opts);
    document.removeEventListener("pointermove", onMove, opts);
    cancelAnimationFrame(moveFrame);
    removeEventListener("scroll", onScroll, opts);
    removeEventListener("resize", onScroll, opts);
    chrome.runtime.onMessage.removeListener(onMessage);
    host.remove();
    delete window.__stashHover;
  }
  const onMessage = (m: unknown) => {
    const type = (m as { type?: string } | null)?.type;
    if (type === "stash-hover-teardown") teardown();
    if (type === "stash-hover-destination-changed") void refreshDestination();
  };
  chrome.runtime.onMessage.addListener(onMessage);
  void refreshDestination();
  window.__stashHover = teardown;
})();
