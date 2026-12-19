export const HOVER_MIN = 48;
const HOVER_COMPACT_UNDER = 160;
export const HOVER_COMPACT = 24;
export const COMPACT_WORD_SCALE = 0.82;
export const compactWidth = (wordWidth: number) => Math.ceil(8 + 11 + 4 + wordWidth * COMPACT_WORD_SCALE + 9);
export const HOVER_INTENT_MS = 120;
export const HOVER_ORIGINS = ["https://*/*"];
export const HOVER_SCRIPT_ID = "stash-hover";
export type HoverDestination = { id: string; title: string } | null;
const HOVER_INSET = 10;
export const HOVER_BTN = { w: 72, h: 32 };

type Rect = { left: number; top: number; width: number; height: number };

export const eligible = (r: Rect, vw: number, vh: number) =>
  r.width >= HOVER_MIN && r.height >= HOVER_MIN && r.left < vw && r.top < vh && r.left + r.width > 0 && r.top + r.height > 0;

export function placeButton(r: Rect, vw: number, vh: number, w: number = HOVER_BTN.w): { x: number; y: number } {
  return {
    x: Math.round(Math.max(4, Math.min(Math.max(r.left, 0) + HOVER_INSET, vw - w - 4))),
    y: Math.round(Math.max(4, Math.min(Math.max(r.top, 0) + HOVER_INSET, vh - HOVER_BTN.h - 4))),
  };
}

export const isCompact = (r: Rect) => Math.min(r.width, r.height) < HOVER_COMPACT_UNDER;
const covered = (r: Rect, x: number, y: number, w: number, h: number) =>
  Math.max(0, Math.min(x + w, r.left + r.width) - Math.max(x, r.left)) * Math.max(0, Math.min(y + h, r.top + r.height) - Math.max(y, r.top));

export function placeCompact(r: Rect, vw: number, vh: number, W: number = HOVER_COMPACT): { x: number; y: number; outside: boolean } | null {
  const S = HOVER_COMPACT, IN = 6;
  if (vw < W + 8 || vh < S + 8) return null;
  const clampX = (x: number) => Math.round(Math.max(4, Math.min(x, vw - W - 4)));
  const clampY = (y: number) => Math.round(Math.max(4, Math.min(y, vh - S - 4)));
  const third = (r.width * r.height) / 3;
  const ix = clampX(Math.max(r.left, 0) + IN), iy = clampY(Math.max(r.top, 0) + IN);
  if (covered(r, ix, iy, W, S) <= third) return { x: ix, y: iy, outside: false };
  const right = r.left + r.width - IN, below = r.top + r.height - IN;
  for (const [x, y] of [[r.left - W + IN, r.top - S + IN], [right, r.top - S + IN], [r.left - W + IN, below], [right, below]] as const) {
    const cx = clampX(x), cy = clampY(y);
    if (cx === Math.round(x) && cy === Math.round(y) && covered(r, cx, cy, W, S) <= third) return { x: cx, y: cy, outside: true };
  }
  return null;
}

export function springEasing(stiffness = 900, damping = 46, mass = 1, points = 40): { easing: string; duration: number } {
  const w0 = Math.sqrt(stiffness / mass), zeta = damping / (2 * Math.sqrt(stiffness * mass));
  const at = (t: number) => {
    if (zeta >= 1) return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
  };
  let settle = 0.05;
  for (let t = 0.05; t < 3; t += 0.005) {
    let still = true;
    for (let u = t; u < t + 0.3; u += 0.01) if (Math.abs(at(u) - 1) > 0.001) { still = false; break; }
    if (still) { settle = t; break; }
  }
  const v = Array.from({ length: points + 1 }, (_, i) => (i === points ? 1 : Math.round(at((settle * i) / points) * 1000) / 1000));
  return { easing: `linear(${v.join(", ")})`, duration: Math.round(settle * 1000) };
}

export function enterAnimation(reduced: boolean): { keyframes: Keyframe[]; options: KeyframeAnimationOptions } {
  if (reduced) return { keyframes: [{ opacity: 0 }, { opacity: 1 }], options: { duration: 120, easing: "linear", fill: "backwards" } };
  const s = springEasing();
  return { keyframes: [{ opacity: 0, transform: "translateY(4px) scale(0.9)" }, { opacity: 1, transform: "translateY(0) scale(1)" }], options: { duration: s.duration, easing: s.easing, fill: "backwards" } };
}
export function exitAnimation(reduced: boolean): { keyframes: Keyframe[]; options: KeyframeAnimationOptions } {
  if (reduced) return { keyframes: [{ opacity: 1 }, { opacity: 0 }], options: { duration: 100, easing: "linear", fill: "forwards" } };
  return { keyframes: [{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(0.96)" }], options: { duration: 120, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" } };
}

interface HoverSave { type: "hover-save"; url: string; kind: "image" | "video"; alt: string; w: number; h: number; best?: string; link?: string; clientSaveId?: string; }
interface HoverSvg { type: "hover-save-svg"; index: number; hash: number; w: number; h: number; link?: string; clientSaveId?: string; }
const httpUrl = (v: unknown): v is string => typeof v === "string" && v.length <= 2048 && /^https?:\/\//i.test(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : 0);

export function asHoverSave(m: unknown): HoverSave | null {
  if (typeof m !== "object" || m === null) return null;
  const o = m as Record<string, unknown>;
  if (o.type !== "hover-save" || typeof o.url !== "string" || o.url.length > 2048 || !/^https?:\/\//.test(o.url)) return null;
  if (o.kind !== undefined && o.kind !== "image" && o.kind !== "video") return null;
  return {
    type: "hover-save", url: o.url, kind: o.kind === "video" ? "video" : "image",
    alt: typeof o.alt === "string" ? o.alt.slice(0, 500) : "", w: count(o.w), h: count(o.h),
    ...(httpUrl(o.best) ? { best: o.best } : {}), ...(httpUrl(o.link) ? { link: o.link } : {}), ...(uuid(o.clientSaveId) ? { clientSaveId: o.clientSaveId } : {}),
  };
}

export function asHoverSvg(m: unknown): HoverSvg | null {
  if (typeof m !== "object" || m === null) return null;
  const o = m as Record<string, unknown>;
  const int = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
  if (o.type !== "hover-save-svg" || !int(o.index) || !int(o.hash)) return null;
  return {
    type: "hover-save-svg", index: o.index as number, hash: o.hash as number, w: count(o.w), h: count(o.h),
    ...(httpUrl(o.link) ? { link: o.link } : {}), ...(uuid(o.clientSaveId) ? { clientSaveId: o.clientSaveId } : {}),
  };
}

export function validPickMessage(msg: unknown, save: HoverSave | HoverSvg | null): boolean {
  if (!save) return false;
  const raw = msg as Record<string, unknown>, pick = raw.pick as HoverDestination;
  if (pick !== null && (typeof pick?.id !== "string" || !pick.id || typeof pick.title !== "string" || !pick.title)) return false;
  if (raw.clientSaveId !== save.clientSaveId || raw.link !== save.link) return false;
  if ((raw.w !== undefined && raw.w !== save.w) || (raw.h !== undefined && raw.h !== save.h)) return false;
  if (save.type === "hover-save") {
    if (!URL.canParse(save.url) || raw.best !== save.best || (raw.alt !== undefined && typeof raw.alt !== "string")) return false;
    if (save.best && !URL.canParse(save.best)) return false;
  }
  return !save.link || URL.canParse(save.link);
}

export function sourcePage(link: string | undefined | null, docUrl: string): string {
  if (!httpUrl(link)) return docUrl;
  try {
    const a = new URL(link), b = new URL(docUrl), host = (h: string) => h.replace(/^www\./, "");
    const ok = /^https?:$/.test(a.protocol) && a.protocol === b.protocol && a.port === b.port && !a.username && !a.password && !b.username && !b.password && host(a.hostname) === host(b.hostname);
    return ok ? a.href : docUrl;
  } catch { return docUrl; }
}

export function largestSrc(srcsets: string[], base: string, shownWidth: number): string | null {
  let best: string | null = null, score = -1;
  for (const set of srcsets) {
    for (let i = 0; i < set.length; ) {
      while (i < set.length && /[\s,]/.test(set[i]!)) i++;
      if (i >= set.length) break;
      let j = i;
      while (j < set.length && !/\s/.test(set[j]!)) j++;
      let url = set.slice(i, j), desc = "";
      if (url.endsWith(",")) url = url.replace(/,+$/, "");
      else {
        let k = j, depth = 0;
        while (k < set.length && (depth > 0 || set[k] !== ",")) {
          if (set[k] === "(") depth++;
          if (set[k] === ")") depth = Math.max(0, depth - 1);
          k++;
        }
        desc = set.slice(j, k).trim();
        j = k + 1;
      }
      i = j;
      const w = /^(\d+)w$/i.exec(desc), x = /^(\d+(?:\.\d+)?)x$/i.exec(desc);
      const s = w ? Number(w[1]) : x ? Number(x[1]) * shownWidth : shownWidth;
      let abs: string;
      try { abs = new URL(url, base).href; } catch { continue; }
      if (/^https?:/i.test(abs) && s > score) { score = s; best = abs; }
    }
  }
  return best;
}

export function unwrapNext(url: string, allowed: (u: string) => boolean): string {
  try {
    const u = new URL(url), inner = u.pathname.endsWith("/_next/image") ? u.searchParams.get("url") : null;
    if (!inner) return url;
    const abs = new URL(inner, u).href;
    return /^https?:/i.test(abs) && abs.length <= 2048 && allowed(abs) ? abs : url;
  } catch { return url; }
}

export function bgUrl(css: string | null | undefined): string | null {
  if (!css || css === "none") return null;
  for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/g)) {
    const u = m[1] ?? m[2] ?? m[3] ?? "";
    if (/^https?:\/\//i.test(u)) return u;
  }
  return null;
}

export const SVG_REFUSED = "This SVG cannot be stashed";
export function svgRefusal(text: string): string | null {
  const NO = "This SVG has a script or an outside link, so it is not stashed";
  if (/<(script|foreignObject)[\s>/]/i.test(text) || /\son[a-z]+\s*=/i.test(text) || /@import/i.test(text) || /<!(DOCTYPE|ENTITY)/i.test(text)) return NO;
  const inside = (v: string) => v.startsWith("#") || /^data:image\/(png|jpe?g|gif|webp)[;,]/i.test(v);
  for (const m of text.matchAll(/\s(?:xlink:)?(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) if (!inside((m[1] ?? m[2] ?? "").trim())) return NO;
  for (const m of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) if (!inside((m[1] ?? m[2] ?? m[3] ?? "").trim())) return NO;
  return null;
}

interface Countable { tagName?: string; nodeType?: number; data?: string; attributes?: ArrayLike<{ name: string; value: string }>; childNodes?: ArrayLike<Countable>; children?: ArrayLike<Countable>; }
export function svgOverBudget(root: Countable): boolean {
  let n = 0, chars = 0;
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

export function rasterSize(w: number, h: number): { w: number; h: number } {
  const scale = Math.min(4, 2048 / Math.max(w, h, 1));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

interface Boxish { tagName: string; getBoundingClientRect(): Rect; querySelectorAll?(sel: string): ArrayLike<Boxish>; parentElement?: Boxish | null; }
export const isShown = (cs: { display: string; visibility: string; opacity: string }, box: { width: number; height: number }) =>
  cs.display !== "none" && cs.visibility !== "hidden" && cs.visibility !== "collapse" && Number(cs.opacity) > 0 && box.width > 0 && box.height > 0;

const STACK_DEPTH = 12;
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
    if (t === "IMG" || t === "SVG" || bgUrl(d.bg)) return e;
    const svgs = Array.from(e.querySelectorAll?.("svg") ?? []);
    const inside = Array.from(e.querySelectorAll?.("img, svg") ?? []).filter((m) => at(m) && shown(m) && !(tag(m) === "SVG" && svgs.some((o) => o !== m && Array.from(o.querySelectorAll?.("svg") ?? []).includes(m))));
    if (inside.length) {
      const top = Math.min(...inside.map((m) => depth(m, e)));
      const first = inside.filter((m) => depth(m, e) === top);
      return first.length === 1 ? (first[0] as T) : null;
    }
    if (d.opaque) return null;
  }
  return null;
}

export const STREAMED_VIDEO = "Streamed video: cannot be stashed yet";
export const PROTECTED_VIDEO = "Protected video: cannot be stashed";
interface VideoFacts { currentSrc: string; src: string; sources: { src: string; type: string }[]; drm: boolean; stream: boolean; }

export function videoSource(f: VideoFacts): { url: string } | { blocked: string } | null {
  if (f.drm) return { blocked: PROTECTED_VIDEO };
  if (f.stream) return { blocked: STREAMED_VIDEO };
  const manifest = /\.(m3u8|mpd)(?:$|[?#])/i, manifestType = /mpegurl|dash\+xml/i, file = /\.(mp4|m4v|webm|mov)(?:$|[?#])/i;
  for (const u of [f.currentSrc, f.src]) {
    if (!u) continue;
    if (/^(blob|mediasource):/i.test(u)) return { blocked: STREAMED_VIDEO };
    const typed = f.sources.some((s) => s.src === u && manifestType.test(s.type));
    if (/^https?:\/\//i.test(u)) return manifest.test(u) || typed ? { blocked: STREAMED_VIDEO } : { url: u };
  }
  let streamed = false;
  for (const s of f.sources) {
    if (/^(blob|mediasource):/i.test(s.src)) streamed = true;
    if (!/^https?:\/\//i.test(s.src)) continue;
    const t = s.type.toLowerCase();
    if (manifest.test(s.src) || manifestType.test(t)) streamed = true;
    else if (/^video\/(mp4|webm|quicktime)\b/.test(t) || (!t && file.test(s.src))) return { url: s.src };
  }
  return streamed ? { blocked: STREAMED_VIDEO } : null;
}

interface Elementish { tagName: string; parentElement: Elementish | null; parentNode?: unknown; shadowRoot?: { querySelectorAll(sel: string): ArrayLike<Elementish> } | null; querySelectorAll?(sel: string): ArrayLike<Elementish>; }
const PLAYER_DEPTH = 8;
export function videoUnder<T extends Elementish>(target: T | null, ok: (v: T) => boolean): T | null {
  let n: Elementish | null = target;
  for (let depth = 0; n && depth < PLAYER_DEPTH; depth++) {
    if (n.tagName === "VIDEO") return ok(n as T) ? (n as T) : null;
    if (n.tagName === "BODY" || n.tagName === "HTML") return null;
    const vs = [...Array.from(n.querySelectorAll?.("video") ?? []), ...Array.from(n.shadowRoot?.querySelectorAll("video") ?? [])];
    if (vs.length > 1) return null;
    if (vs.length === 1) return ok(vs[0] as T) ? (vs[0] as T) : null;
    n = n.parentElement ?? (n.parentNode as { host?: Elementish } | null | undefined)?.host ?? null;
  }
  return null;
}

export const reconcile = (want: boolean, registered: boolean): "register" | "unregister" | "none" =>
  want === registered ? "none" : want ? "register" : "unregister";

export const HOVER_RELEASE_FAILED = "Hover is off, but Chrome kept Saver's access to every page. Remove it under Details > Site access on the Saver card in chrome://extensions.";

export async function setHover(
  on: boolean,
  deps: { save(on: boolean): Promise<void>; reconcile(): Promise<{ on: boolean }>; release(): Promise<boolean> },
): Promise<{ on: boolean; released?: boolean }> {
  await deps.save(on);
  if (on) return deps.reconcile();
  let released = false, out: { on: boolean };
  try { out = await deps.reconcile(); } finally { released = await deps.release().catch(() => false); }
  return { ...out, released };
}

export function hoverFailure(r: unknown): { label: string; reason: string; aria: string } {
  const e = (r as { error?: unknown } | null | undefined)?.error;
  const reason = typeof e === "string" && e.trim() ? e.trim().slice(0, 160) : "The stash did not reach Stash House.";
  return { label: "Failed · Try the side panel", reason, aria: `Stash failed: ${reason.replace(/\.$/, "")}. Try the side panel.` };
}
