/**
 * Pure parts of the hover Stash button (slice 2F, capture 2): which media qualify, where the button sits, its spring,
 * the messages the content script may send, the best source and source page of an image, the SVG safety check, and
 * whether the registered content script matches the setting. No DOM or chrome.*.
 */

/** Smallest image or video that gets a hover button, on its shorter side (CSS px; capture 2: was 160). */
export const HOVER_MIN = 48;
/**
 * Under this on a side, the button is the compact one (mockup round 2, row C5 "compact, for small tiles"): the same
 * icon and word paths, scaled; HOVER_COMPACT px high, 8 px + 11 px icon + 4 px + word × COMPACT_WORD_SCALE + 9 px wide.
 */
export const HOVER_COMPACT_UNDER = 160;
export const HOVER_COMPACT = 24;
export const COMPACT_WORD_SCALE = 0.82;
/** The compact button's width for a word drawn `wordWidth` px wide at full size. */
export const compactWidth = (wordWidth: number) => Math.ceil(8 + 11 + 4 + wordWidth * COMPACT_WORD_SCALE + 9);
/** Hover intent: the pointer must rest this long before the button shows. */
export const HOVER_INTENT_MS = 120;
/**
 * The origins the hover button runs on (an optional host permission, asked when the person turns it on). https only
 * (live-test fix 1): turning hover off removes this pattern, and Chrome's remove call also takes every held host
 * the pattern covers, the manifest's required http://127.0.0.1/* and http://localhost/* included. With http://*\/* here,
 * hover off cut the Saver off from its paired app. No http page gets the hover button.
 */
export const HOVER_ORIGINS = ["https://*/*"];
export const HOVER_SCRIPT_ID = "stash-hover";
/** The button reads one destination. A trusted caret action also reads every board ID and title. Null means library. */
export type HoverDestination = { id: string; title: string } | null;
/** Inset of the button from the media's top-left corner, and its size. */
export const HOVER_INSET = 10;
export const HOVER_BTN = { w: 72, h: 32 };

type Rect = { left: number; top: number; width: number; height: number };

/** True when a media element is big enough and at least partly on screen. */
export function eligible(r: Rect, vw: number, vh: number): boolean {
  return r.width >= HOVER_MIN && r.height >= HOVER_MIN && r.left < vw && r.top < vh && r.left + r.width > 0 && r.top + r.height > 0;
}

/** The button's top-left (viewport px): inside the media's top-left corner, kept on screen. `w`: the button's width. */
export function placeButton(r: Rect, vw: number, vh: number, w: number = HOVER_BTN.w): { x: number; y: number } {
  const x = Math.min(Math.max(r.left, 0) + HOVER_INSET, vw - w - 4);
  const y = Math.min(Math.max(r.top, 0) + HOVER_INSET, vh - HOVER_BTN.h - 4);
  return { x: Math.round(Math.max(4, x)), y: Math.round(Math.max(4, y)) };
}

/** Media under 160 px on a side gets the compact button. */
export const isCompact = (r: Rect) => Math.min(r.width, r.height) < HOVER_COMPACT_UNDER;
/** How much of the media a button at (x, y) of size `w` × `h` covers (px²). */
function covered(r: Rect, x: number, y: number, w: number, h: number): number {
  const ix = Math.max(0, Math.min(x + w, r.left + r.width) - Math.max(x, r.left));
  const iy = Math.max(0, Math.min(y + h, r.top + r.height) - Math.max(y, r.top));
  return ix * iy;
}
/**
 * The compact button's top-left (viewport px). Inside the top-left corner (6 px in) when it covers at most a third of
 * the media; else just outside a corner (top-left first), 6 px overlapping so it reads as the media's. Kept on screen.
 * `W`: the button's widest width (compactWidth of "Stashing…", review W7), so no later state covers more.
 * Null when no place covers at most a third and stays on screen, or the button does not fit the viewport: then no
 * button shows.
 */
export function placeCompact(r: Rect, vw: number, vh: number, W: number = HOVER_COMPACT): { x: number; y: number; outside: boolean } | null {
  const S = HOVER_COMPACT;
  const IN = 6;
  if (vw < W + 8 || vh < S + 8) return null; // the widest button does not fit the viewport (verify WARN 6)
  const clampX = (x: number) => Math.round(Math.max(4, Math.min(x, vw - W - 4)));
  const clampY = (y: number) => Math.round(Math.max(4, Math.min(y, vh - S - 4)));
  const third = (r.width * r.height) / 3;
  const ix = clampX(Math.max(r.left, 0) + IN);
  const iy = clampY(Math.max(r.top, 0) + IN);
  if (covered(r, ix, iy, W, S) <= third) return { x: ix, y: iy, outside: false };
  const right = r.left + r.width - IN;
  const below = r.top + r.height - IN;
  const corners: [number, number][] = [
    [r.left - W + IN, r.top - S + IN],
    [right, r.top - S + IN],
    [r.left - W + IN, below],
    [right, below],
  ];
  for (const [x, y] of corners) {
    const cx = clampX(x);
    const cy = clampY(y);
    if (cx === Math.round(x) && cy === Math.round(y) && covered(r, cx, cy, W, S) <= third) return { x: cx, y: cy, outside: true };
  }
  return null;
}

/**
 * A damped spring sampled into a CSS `linear()` easing (WAAPI has no spring; `linear()` is Chrome 113+).
 * Returns the easing and the time the spring takes to settle within 0.1% (ms).
 */
export function springEasing(stiffness = 900, damping = 46, mass = 1, points = 40): { easing: string; duration: number } {
  const w0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  const at = (t: number) => {
    if (zeta < 1) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
    }
    return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
  };
  let settle = 0.05;
  for (let t = 0.05; t < 3; t += 0.005) {
    let still = true;
    for (let u = t; u < t + 0.3; u += 0.01) if (Math.abs(at(u) - 1) > 0.001) still = false;
    if (still) {
      settle = t;
      break;
    }
  }
  const v = Array.from({ length: points + 1 }, (_, i) => (i === points ? 1 : Math.round(at((settle * i) / points) * 1000) / 1000));
  return { easing: `linear(${v.join(", ")})`, duration: Math.round(settle * 1000) };
}

/** Keyframes for the button: a quick spring in (scale and rise) or, with reduced motion, a plain fade. */
export function enterAnimation(reduced: boolean): { keyframes: Keyframe[]; options: KeyframeAnimationOptions } {
  // fill "backwards": once it ends, the button's own placement (inline transform) holds, so a move to another image is
  // not pinned by a finished animation.
  if (reduced) return { keyframes: [{ opacity: 0 }, { opacity: 1 }], options: { duration: 120, easing: "linear", fill: "backwards" } };
  const s = springEasing();
  return {
    keyframes: [
      { opacity: 0, transform: "translateY(4px) scale(0.9)" },
      { opacity: 1, transform: "translateY(0) scale(1)" },
    ],
    options: { duration: s.duration, easing: s.easing, fill: "backwards" },
  };
}
export function exitAnimation(reduced: boolean): { keyframes: Keyframe[]; options: KeyframeAnimationOptions } {
  if (reduced) return { keyframes: [{ opacity: 1 }, { opacity: 0 }], options: { duration: 100, easing: "linear", fill: "forwards" } };
  return { keyframes: [{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(0.96)" }], options: { duration: 120, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" } };
}

/**
 * The message a content script sends to stash a media file: its address and size, and (capture 2) optionally a larger
 * source (`best`) and the nearest link around it (`link`). Nothing else about the page: the worker takes the page
 * address and title from the sender tab, and uses `link` as the page address only when it is on the tab's own site
 * (`sourcePage`). `best` and `link` are present only when they are http(s) addresses of at most 2048 characters.
 */
export interface HoverSave {
  type: "hover-save";
  url: string;
  kind: "image" | "video";
  alt: string;
  w: number;
  h: number;
  best?: string;
  link?: string;
  clientSaveId?: string;
}
const httpUrl = (v: unknown): v is string => typeof v === "string" && v.length <= 2048 && /^https?:\/\//i.test(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : 0);
export function asHoverSave(m: unknown): HoverSave | null {
  if (typeof m !== "object" || m === null) return null;
  const o = m as Record<string, unknown>;
  if (o.type !== "hover-save" || typeof o.url !== "string" || o.url.length > 2048 || !/^https?:\/\//.test(o.url)) return null;
  // No kind is an image (the 2F content script sent none); any kind other than image or video is refused.
  if (o.kind !== undefined && o.kind !== "image" && o.kind !== "video") return null;
  return {
    type: "hover-save",
    url: o.url,
    kind: o.kind === "video" ? "video" : "image",
    alt: typeof o.alt === "string" ? o.alt.slice(0, 500) : "",
    w: count(o.w),
    h: count(o.h),
    ...(httpUrl(o.best) ? { best: o.best } : {}),
    ...(httpUrl(o.link) ? { link: o.link } : {}),
    ...(uuid(o.clientSaveId) ? { clientSaveId: o.clientSaveId } : {}),
  };
}
/**
 * An inline <svg> to stash (capture 2): which one (its place among the document's <svg> elements and a hash of its
 * markup, both checked again in the page), its drawn size and the nearest link. The worker reads the markup itself.
 */
export interface HoverSvg {
  type: "hover-save-svg";
  index: number;
  hash: number;
  w: number;
  h: number;
  link?: string;
  clientSaveId?: string;
}
export function asHoverSvg(m: unknown): HoverSvg | null {
  if (typeof m !== "object" || m === null) return null;
  const o = m as Record<string, unknown>;
  const int = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
  if (o.type !== "hover-save-svg" || !int(o.index) || !int(o.hash)) return null;
  return {
    type: "hover-save-svg",
    index: o.index as number,
    hash: o.hash as number,
    w: count(o.w),
    h: count(o.h),
    ...(httpUrl(o.link) ? { link: o.link } : {}),
    ...(uuid(o.clientSaveId) ? { clientSaveId: o.clientSaveId } : {}),
  };
}
/** Legacy saves tolerate dropped optional fields. A pick also changes storage, so reject malformed fields first. */
export function validPickMessage(msg: unknown, save: HoverSave | HoverSvg | null): boolean {
  if (!save) return false;
  const raw = msg as Record<string, unknown>;
  const pick = raw.pick as HoverDestination;
  if (pick !== null && (typeof pick?.id !== "string" || !pick.id || typeof pick.title !== "string" || !pick.title)) return false;
  if (raw.clientSaveId !== save.clientSaveId || raw.link !== save.link) return false;
  if (raw.w !== undefined && raw.w !== save.w || raw.h !== undefined && raw.h !== save.h) return false;
  if (save.type === "hover-save") {
    if (!URL.canParse(save.url) || raw.best !== save.best || (raw.alt !== undefined && typeof raw.alt !== "string")) return false;
    if (save.best && !URL.canParse(save.best)) return false;
  }
  return !save.link || URL.canParse(save.link);
}

/**
 * The page a stash came from (capture 2, review W2): the nearest enclosing link when it is http(s) with the same scheme
 * and port as `docUrl` (the address of the document the media came from), no userinfo on either, and the same host
 * once one leading "www." is removed from each side; else `docUrl`. Hosts compare as URL parses them (lowercase,
 * punycode), so an IDN and its xn-- form are one host. A page cannot name another site, or a sibling subdomain, this way.
 */
export function sourcePage(link: string | undefined | null, docUrl: string): string {
  if (!httpUrl(link)) return docUrl;
  try {
    const a = new URL(link);
    const b = new URL(docUrl);
    const host = (h: string) => h.replace(/^www\./, "");
    const ok =
      /^https?:$/.test(a.protocol) &&
      a.protocol === b.protocol &&
      a.port === b.port &&
      !a.username && !a.password && !b.username && !b.password &&
      host(a.hostname) === host(b.hostname);
    return ok ? a.href : docUrl;
  } catch {
    return docUrl;
  }
}

/**
 * The largest candidate of the given srcset strings (capture 2): `Nw` scores N, `Nx` scores N × the shown width, none
 * scores 1x. Parsed like the HTML spec (an address runs to whitespace, so commas inside it are kept). http(s) only;
 * null when there is none. scan.ts `scanPage` holds a copy (it cannot import).
 */
export function largestSrc(srcsets: string[], base: string, shownWidth: number): string | null {
  let best: string | null = null;
  let score = -1;
  for (const set of srcsets) {
    let i = 0;
    while (i < set.length) {
      while (i < set.length && /[\s,]/.test(set[i]!)) i++;
      if (i >= set.length) break;
      let j = i;
      while (j < set.length && !/\s/.test(set[j]!)) j++;
      let url = set.slice(i, j);
      let desc = "";
      if (url.endsWith(",")) url = url.replace(/,+$/, "");
      else {
        let k = j;
        let depth = 0;
        while (k < set.length && (depth > 0 || set[k] !== ",")) {
          if (set[k] === "(") depth++;
          if (set[k] === ")") depth = Math.max(0, depth - 1);
          k++;
        }
        desc = set.slice(j, k).trim();
        j = k + 1;
      }
      i = j;
      let s = shownWidth;
      const w = /^(\d+)w$/i.exec(desc);
      const x = /^(\d+(?:\.\d+)?)x$/i.exec(desc);
      if (w) s = Number(w[1]);
      else if (x) s = Number(x[1]) * shownWidth;
      let abs: string;
      try {
        abs = new URL(url, base).href;
      } catch {
        continue;
      }
      if (!/^https?:/i.test(abs)) continue;
      if (s > score) {
        score = s;
        best = abs;
      }
    }
  }
  return best;
}

/**
 * A Next.js image-optimiser address (`/_next/image?url=…`) unwrapped to the original file, only when that address passes
 * the Saver's media policy (`allowed`); else the address as given. No other site-specific rewrite.
 */
export function unwrapNext(url: string, allowed: (u: string) => boolean): string {
  try {
    const u = new URL(url);
    const inner = u.pathname.endsWith("/_next/image") ? u.searchParams.get("url") : null;
    if (!inner) return url;
    const abs = new URL(inner, u).href;
    return /^https?:/i.test(abs) && abs.length <= 2048 && allowed(abs) ? abs : url;
  } catch {
    return url;
  }
}

/** The first http(s) address in a computed `background-image`, or null (gradients and data: are not media). */
export function bgUrl(css: string | null | undefined): string | null {
  if (!css || css === "none") return null;
  for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/g)) {
    const u = m[1] ?? m[2] ?? m[3] ?? "";
    if (/^https?:\/\//i.test(u)) return u;
  }
  return null;
}

/**
 * Why an SVG is not stashed, or null (capture 2). Nothing that runs or reaches out: no <script>, no <foreignObject>,
 * no event-handler attribute, no @import, no DOCTYPE or entity, and every href, src and url() must point inside the
 * document (`#id`) or be a raster data: image.
 */
/** The one refusal an SVG gets (review B1, B2): the panel shows it on the row, the button and menu as the failure. */
export const SVG_REFUSED = "This SVG cannot be stashed";
export function svgRefusal(text: string): string | null {
  const NO = "This SVG has a script or an outside link, so it is not stashed";
  if (/<script[\s>/]/i.test(text) || /<foreignObject[\s>/]/i.test(text)) return NO;
  if (/\son[a-z]+\s*=/i.test(text) || /@import/i.test(text) || /<!(DOCTYPE|ENTITY)/i.test(text)) return NO;
  const inside = (v: string) => v.startsWith("#") || /^data:image\/(png|jpe?g|gif|webp)[;,]/i.test(v);
  for (const m of text.matchAll(/\s(?:xlink:)?(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) if (!inside((m[1] ?? m[2] ?? "").trim())) return NO;
  for (const m of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) if (!inside((m[1] ?? m[2] ?? m[3] ?? "").trim())) return NO;
  return null;
}
/** What the SVG budget walk reads of an element (structural, so it runs under node --test). */
interface Countable {
  tagName?: string;
  nodeType?: number;
  data?: string;
  attributes?: ArrayLike<{ name: string; value: string }>;
  childNodes?: ArrayLike<Countable>;
  children?: ArrayLike<Countable>;
}
/**
 * True when an SVG is over the budget of svg-rebuild.ts (review B1, B2): more than 2,000 elements, 32 levels or
 * 200,000 characters of markup. A bounded walk, done before the markup is serialised; it stops at the first excess.
 */
export function svgOverBudget(root: Countable): boolean {
  let n = 0;
  let chars = 0;
  const stack: [Countable, number][] = [[root, 1]];
  while (stack.length) {
    const [e, depth] = stack.pop()!;
    if (++n > 2000 || depth > 32) return true;
    chars += 2 * String(e.tagName ?? "").length + 5;
    for (const a of Array.from(e.attributes ?? [])) if ((chars += a.name.length + a.value.length + 4) > 200_000) return true;
    for (const k of Array.from(e.childNodes ?? e.children ?? [])) {
      if (k.nodeType === 1 || k.nodeType === undefined) stack.push([k, depth + 1]);
      else chars += 1 + (k.data ?? "").length;
      if (chars > 200_000) return true;
    }
  }
  return false;
}
/** The PNG size an SVG is drawn at: 4× its drawn size, the longer side capped at 2048 px. */
export function rasterSize(w: number, h: number): { w: number; h: number } {
  const scale = Math.min(4, 2048 / Math.max(w, h, 1));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

/** What the stack resolver needs of an element (structural, so it runs under node --test). */
interface Boxish {
  tagName: string;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  querySelectorAll?(sel: string): ArrayLike<Boxish>;
  parentElement?: Boxish | null;
}
/**
 * Whether an element is painted at all (review W3): not `display: none`, not `visibility: hidden` or `collapse`, not
 * opacity 0, and a box with an area. Its own computed style only; an ancestor's opacity or clipping is not looked at.
 */
export function isShown(cs: { display: string; visibility: string; opacity: string }, box: { width: number; height: number }): boolean {
  return cs.display !== "none" && cs.visibility !== "hidden" && cs.visibility !== "collapse" && Number(cs.opacity) > 0 && box.width > 0 && box.height > 0;
}
/** How many elements of the stack at the pointer are looked at. */
export const STACK_DEPTH = 12;
/**
 * The image, inline SVG or background image under the pointer when something sits on top of it (capture 2): a link
 * overlay, a caption, a `pointer-events: none` layer. `stack` is `document.elementsFromPoint`, topmost first. An element
 * `describe` reports as not shown is passed over (review W3). For each other element: itself when it is media; else the
 * shown image or SVG inside it that lies under the point, the shallowest one (two at that depth: none is guessed); else
 * stop at an opaque box (it hides what is below), at <body> and at <html>. `describe` gives opacity, the computed
 * background and whether the element is shown (default: shown).
 */
export function mediaUnder<T extends Boxish>(stack: T[], p: { x: number; y: number }, describe: (e: T) => { opaque: boolean; bg?: string | null; shown?: boolean }): T | null {
  const at = (e: Boxish) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && p.x >= r.left && p.x <= r.left + r.width && p.y >= r.top && p.y <= r.top + r.height;
  };
  const tag = (e: Boxish) => e.tagName.toUpperCase();
  const shown = (e: Boxish) => describe(e as T).shown !== false;
  const depth = (m: Boxish, root: Boxish) => {
    let n = 0;
    for (let up = m.parentElement; up && up !== root; up = up.parentElement) n++;
    return n;
  };
  for (const e of stack.slice(0, STACK_DEPTH)) {
    const t = tag(e);
    if (t === "BODY" || t === "HTML") return null;
    const d = describe(e);
    if (d.shown === false) continue;
    if (t === "IMG" || t === "SVG") return e;
    if (bgUrl(d.bg)) return e;
    const inside = Array.from(e.querySelectorAll?.("img, svg") ?? []).filter((m) => at(m) && shown(m) && !(tag(m) === "SVG" && Array.from(e.querySelectorAll?.("svg") ?? []).some((o) => o !== m && Array.from(o.querySelectorAll?.("svg") ?? []).includes(m))));
    if (inside.length) {
      const top = Math.min(...inside.map((m) => depth(m, e)));
      const first = inside.filter((m) => depth(m, e) === top);
      return first.length === 1 ? (first[0] as T) : null;
    }
    if (d.opaque) return null;
  }
  return null;
}

/** Why a video on the page cannot be saved (the panel shows it on a disabled row; the hover button does not appear). */
export const STREAMED_VIDEO = "Streamed video: cannot be stashed yet";
export const PROTECTED_VIDEO = "Protected video: cannot be stashed";
/** What a <video> says about its file (read from the element and its <source> children). */
export interface VideoFacts {
  currentSrc: string;
  src: string;
  sources: { src: string; type: string }[];
  /** MediaKeys attached (DRM). */
  drm: boolean;
  /** A srcObject (MediaStream or MediaSource) is playing. */
  stream: boolean;
}
/**
 * The address of a directly addressed video file: the playing http(s) source, else the first http(s) <source> of type
 * or extension mp4, webm or mov. `blocked` for blob:/MediaSource, HLS/DASH manifests and DRM; null when the element
 * has nothing the Saver can name. scan.ts `scanPage` holds a copy (it is serialised into the page and cannot import);
 * test/video-saver.test.ts runs both on the same markup.
 */
export function videoSource(f: VideoFacts): { url: string } | { blocked: string } | null {
  if (f.drm) return { blocked: PROTECTED_VIDEO };
  if (f.stream) return { blocked: STREAMED_VIDEO };
  const manifest = /\.(m3u8|mpd)(?:$|[?#])/i;
  const manifestType = /mpegurl|dash\+xml/i;
  const file = /\.(mp4|m4v|webm|mov)(?:$|[?#])/i;
  for (const u of [f.currentSrc, f.src]) {
    if (!u) continue;
    if (/^(blob|mediasource):/i.test(u)) return { blocked: STREAMED_VIDEO };
    // The playing source may be a <source> whose type names a manifest at an address without .m3u8/.mpd (review W1).
    const typed = f.sources.some((s) => s.src === u && manifestType.test(s.type));
    if (/^https?:\/\//i.test(u)) return manifest.test(u) || typed ? { blocked: STREAMED_VIDEO } : { url: u };
  }
  let streamed = false;
  for (const s of f.sources) {
    if (/^(blob|mediasource):/i.test(s.src)) streamed = true;
    if (!/^https?:\/\//i.test(s.src)) continue;
    const t = s.type.toLowerCase();
    if (manifest.test(s.src) || /mpegurl|dash\+xml/.test(t)) streamed = true;
    else if (/^video\/(mp4|webm|quicktime)\b/.test(t) || (!t && file.test(s.src))) return { url: s.src };
  }
  return streamed ? { blocked: STREAMED_VIDEO } : null;
}

/** The DOM a hover resolver needs (structural, so it runs under node --test). */
interface Elementish {
  tagName: string;
  parentElement: Elementish | null;
  /** For an element at the top of a shadow tree: its ShadowRoot, whose `host` is the next step up. */
  parentNode?: unknown;
  shadowRoot?: { querySelectorAll(sel: string): ArrayLike<Elementish> } | null;
  querySelectorAll?(sel: string): ArrayLike<Elementish>;
}
/** How far up from the pointer a player may be (a player's controls sit a few levels from its video). */
export const PLAYER_DEPTH = 8;
/**
 * The video under the pointer when another element sits on top (a player's controls or overlay, e.g. media-chrome).
 * Up from the element at the pointer (the composed path's first element), across open shadow roots to their hosts,
 * to the first container that holds a video in its own tree or its open shadow root: that video only when it is the
 * one there. `<body>` and `<html>` are never a player (review W2: text far from the only video must not offer it), and
 * the walk stops after PLAYER_DEPTH steps. `ok` says the video is saveable and lies under the pointer (hover.ts).
 */
export function videoUnder<T extends Elementish>(target: T | null, ok: (v: T) => boolean): T | null {
  let n: Elementish | null = target;
  for (let depth = 0; n && depth < PLAYER_DEPTH; depth++) {
    if (n.tagName === "VIDEO") return ok(n as T) ? (n as T) : null;
    if (n.tagName === "BODY" || n.tagName === "HTML") return null;
    const vs = [...Array.from(n.querySelectorAll?.("video") ?? []), ...Array.from(n.shadowRoot?.querySelectorAll("video") ?? [])];
    if (vs.length > 1) return null;
    if (vs.length === 1) return ok(vs[0] as T) ? (vs[0] as T) : null;
    const host = (n.parentNode as { host?: Elementish } | null | undefined)?.host;
    n = n.parentElement ?? host ?? null;
  }
  return null;
}

/** What to do so the registered content script matches the setting. */
export function reconcile(want: boolean, registered: boolean): "register" | "unregister" | "none" {
  return want === registered ? "none" : want ? "register" : "unregister";
}

/**
 * Turn the hover button on or off (review 2z W4). Off also gives back the hover's host permission (every https page;
 * live-test fix 1, HOVER_ORIGINS): with hover off nothing needs it, and keeping it would leave the extension able to
 * read every https page.
 * It is released after the content script is gone (tearing open tabs down needs it to find them), and also when that
 * teardown throws (verify round). `released` is false when Chrome did not remove it, so the panel can say so.
 */
export const HOVER_RELEASE_FAILED = "Hover is off, but Chrome kept Saver's access to every page. Remove it under Details > Site access on the Saver card in chrome://extensions.";

export async function setHover(
  on: boolean,
  deps: { save(on: boolean): Promise<void>; reconcile(): Promise<{ on: boolean }>; release(): Promise<boolean> },
): Promise<{ on: boolean; released?: boolean }> {
  await deps.save(on);
  if (on) return deps.reconcile();
  let released = false;
  let out: { on: boolean };
  try {
    out = await deps.reconcile();
  } finally {
    released = await deps.release().catch(() => false);
  }
  return { ...out, released };
}

/**
 * A failed hover save, in words (3z WARN 14): the pill says "Failed · Try the side panel" and its accessible name and
 * tooltip carry the reason the service worker gave, so the next step is never a bare "Failed".
 */
export function hoverFailure(r: unknown): { label: string; reason: string; aria: string } {
  const e = (r as { error?: unknown } | null | undefined)?.error;
  const reason = typeof e === "string" && e.trim() ? e.trim().slice(0, 160) : "The stash did not reach Stash House.";
  return { label: "Failed · Try the side panel", reason, aria: `Stash failed: ${reason.replace(/\.$/, "")}. Try the side panel.` };
}
