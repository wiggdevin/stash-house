/**
 * Pure parts of the hover Save button (slice 2F): which media qualify, where the button sits, its spring, the message
 * the content script may send, and whether the registered content script matches the setting. No DOM or chrome.*.
 */

/** Smallest image or video that gets a hover button (CSS px). */
export const HOVER_MIN = 160;
/** Hover intent: the pointer must rest this long before the button shows. */
export const HOVER_INTENT_MS = 120;
/**
 * The origins the hover button runs on (optional host permissions, asked when the person turns it on). https only
 * (real-Chrome D1): when Chrome removes the all-http-sites pattern it also takes away every granted origin that
 * pattern covers, the required 127.0.0.1 and localhost hosts included, so turning Hover off cut the Saver
 * off from its own server until Chrome restarted. No match pattern can say "every http site but loopback", so plain-http
 * pages get no hover button; the panel (scan, capture, menu) still saves from them.
 */
export const HOVER_ORIGINS = ["https://*/*"];
export const HOVER_SCRIPT_ID = "stash-hover";
/** Inset of the button from the media's top-left corner, and its size. */
export const HOVER_INSET = 10;
export const HOVER_BTN = { w: 72, h: 32 };

type Rect = { left: number; top: number; width: number; height: number };

/** True when a media element is big enough and at least partly on screen. */
export function eligible(r: Rect, vw: number, vh: number): boolean {
  return r.width >= HOVER_MIN && r.height >= HOVER_MIN && r.left < vw && r.top < vh && r.left + r.width > 0 && r.top + r.height > 0;
}

/** The button's top-left (viewport px): inside the media's top-left corner, kept on screen. */
export function placeButton(r: Rect, vw: number, vh: number, w: number = HOVER_BTN.w): { x: number; y: number } {
  const x = Math.min(Math.max(r.left, 0) + HOVER_INSET, vw - w - 4);
  const y = Math.min(Math.max(r.top, 0) + HOVER_INSET, vh - HOVER_BTN.h - 4);
  return { x: Math.round(Math.max(4, x)), y: Math.round(Math.max(4, y)) };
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

/** The one message a content script may send to save: media address and size, nothing about the page (the worker
 * takes the page address and title from the sender tab, not from the page). */
export interface HoverSave {
  type: "hover-save";
  url: string;
  kind: "image";
  alt: string;
  w: number;
  h: number;
}
export function asHoverSave(m: unknown): HoverSave | null {
  if (typeof m !== "object" || m === null) return null;
  const o = m as Record<string, unknown>;
  if (o.type !== "hover-save" || typeof o.url !== "string" || o.url.length > 2048 || !/^https?:\/\//.test(o.url)) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : 0);
  return { type: "hover-save", url: o.url, kind: "image", alt: typeof o.alt === "string" ? o.alt.slice(0, 500) : "", w: n(o.w), h: n(o.h) };
}

/** What to do so the registered content script matches the setting. */
export function reconcile(want: boolean, registered: boolean): "register" | "unregister" | "none" {
  return want === registered ? "none" : want ? "register" : "unregister";
}

/**
 * Turn the hover button on or off (review 2z W4). Off also gives back the broad optional host permission (every https
 * page): with hover off nothing needs it, and keeping it would leave the extension able to read every page.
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
  const reason = typeof e === "string" && e.trim() ? e.trim().slice(0, 160) : "The save did not reach Stash House.";
  return { label: "Failed · Try the side panel", reason, aria: `Save failed: ${reason.replace(/\.$/, "")}. Try the side panel.` };
}
