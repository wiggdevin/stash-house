/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * The one player for Motion Studio. The preview, the capture page and both exports run this source: it is embedded as
 * text by `scripts/embed-motion-runtime.ts` (a test guards drift), so it may import nothing but `cubicBezier`, which
 * the embed copies in. What is on screen is a pure function of the playhead: every render starts from the rest state.
 */
import { cubicBezier } from "@stash/schema";

export type MotionValue = number | string;
export type MotionEaseValue = string | readonly number[] | { readonly spring: { readonly bounce: number } };
export interface MotionDocKey { t: number; v: MotionValue; ease?: MotionEaseValue }
export interface MotionDocTrack { part?: string; group?: string; except?: readonly string[]; prop: string; keys: readonly MotionDocKey[]; eachMs?: number; from?: string }
export interface MotionDocCrop { x: number; y: number; width: number; height: number }
/** `clock` is set for one that owns parts: it moves them on a time of their own, `doc.clocks[clock]`. */
export interface MotionDocInteraction { trigger: string; part?: string; from: number; to: number; returns: boolean; clock?: number }
export interface MotionDocClock { rest: number; owns: readonly string[] }
/** What the player needs from a spec, with tokens resolved. Made by `compileMotion`. */
export interface MotionDoc {
  scope: string; width: number; height: number; durationMs: number; stillMs: number;
  tracks: readonly MotionDocTrack[];
  /** Members of each `data-group`, in document order. Split parts are groups too, counted when the player starts. */
  groups: Readonly<Record<string, readonly string[]>>; splits: Readonly<Record<string, string>>;
  rest: Readonly<Record<string, Readonly<Record<string, number>>>>;
  fit: Readonly<Record<string, { readonly mode: string; readonly slant?: number }>>;
  scenes: readonly { startMs: number; endMs: number; parts: readonly string[] }[];
  crops: Readonly<Record<string, { readonly fit: string; readonly crop: MotionDocCrop }>>;
  videos: Readonly<Record<string, { readonly startMs: number; readonly inMs: number; readonly outMs?: number; readonly rate: number; readonly loop: boolean }>>;
  audio?: { startMs: number; inMs: number; volume: number };
  /** By slot, the parts that can already be seen in its picture. They are not shown. */
  covered?: Readonly<Record<string, readonly string[]>>;
  interactions: readonly MotionDocInteraction[];
  clocks?: readonly MotionDocClock[];
}
export interface MotionOptions {
  /** Run the interactions (load, hover, scroll, …). Off, the piece waits at 0 for `seek` or `play`. Default off. */
  interactive?: boolean;
  /** `auto` follows the visitor's setting: it shows a still, and `play` does nothing. `ignore` is for capture. Default `auto`. */
  reducedMotion?: "auto" | "always" | "ignore";
  /** Scale the stage down to the width of its container. Default off. */
  scaleToFit?: boolean;
  onTime?: (ms: number) => void;
  /** The browser refused sound because the visitor has not acted yet. The piece stays muted. */
  onSoundBlocked?: () => void;
}
export interface MotionHandle {
  readonly durationMs: number;
  /** Fonts, pictures and the first video frames are in. Rejects, naming the slot, when one cannot load. */
  ready(): Promise<void>;
  /**
   * Shows the piece at a time and stops there. The page is updated before it returns. The promise resolves once every video
   * shows its own frame of that time, and rejects when one cannot, when a later move replaced this one, or after `destroy`.
   * With `of`, the place of an interaction in the list, it shows the piece at rest with that one at the time, kept between its ends.
   */
  seek(ms: number, of?: number): Promise<void>;
  play(range?: { fromMs?: number; toMs?: number; loop?: boolean }): void;
  pause(): void;
  currentMs(): number;
  playing(): boolean;
  setSpeed(speed: number): void;
  /** Sound starts muted. Call with `false` from a click or key press; browsers refuse it otherwise. */
  setMuted(muted: boolean): void;
  /** Shows only these parts, with everything inside them. `null` shows the whole piece. */
  only(parts: readonly string[] | null): void;
  /** How far each shrink or wrap text is scaled down right now: 1 is full size. */
  fitScales(): Record<string, number>;
  /** Reads the page again after its copy or media changed. */
  refresh(): void;
  destroy(): void;
}

// Values over time

const EASE_CURVES: Record<string, readonly number[]> = { ease: [0.25, 0.1, 0.25, 1], "ease-in": [0.42, 0, 1, 1], "ease-out": [0, 0, 0.58, 1], "ease-in-out": [0.42, 0, 0.58, 1] };
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** A mass on a spring let go at 0, at rest on 1. Its frequency is chosen so that it has settled to 0.1% at p = 1. */
export function springAt(bounce: number, p: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const zeta = 1 - clamp(bounce, 0, 0.9), critical = 9.2334;
  if (zeta > 0.9999) return 1 - (1 + critical * p) * Math.exp(-critical * p);
  const damped = Math.sqrt(1 - zeta * zeta), omega = Math.min(-Math.log(0.001 * damped) / zeta, critical / zeta), w = omega * damped;
  return 1 - Math.exp(-zeta * omega * p) * (Math.cos(w * p) + (zeta / damped) * Math.sin(w * p));
}

export function easeAt(ease: MotionEaseValue | undefined, p: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  if (ease === undefined || ease === "linear") return p;
  if (ease === "hold") return 0;
  if (typeof ease === "object" && "spring" in ease) return springAt(ease.spring.bounce, p);
  const c = typeof ease === "string" ? EASE_CURVES[ease] : ease;
  return c ? cubicBezier(c[0] ?? 0, c[1] ?? 0, c[2] ?? 1, c[3] ?? 1, p) : p;
}

/** [red, green, blue, alpha], 0 to 255 and 0 to 1. */
export function parseColor(value: string): [number, number, number, number] {
  const hex = /^#([0-9a-f]+)$/i.exec(value);
  if (hex) {
    let h = hex[1] ?? "";
    if (h.length < 6) h = h.replace(/./g, "$&$&");
    const at = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return [at(0), at(2), at(4), h.length > 6 ? at(6) / 255 : 1];
  }
  const n = (value.match(/-?\d*\.?\d+/g) ?? []).map(Number);
  return n.length >= 3 ? [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n[3] ?? 1] : [0, 0, 0, 0];
}

/** Mixes as CSS does: with premultiplied alpha, so a fade to transparent keeps its hue. */
export function mixColor(from: string, to: string, p: number): string {
  const a = parseColor(from), b = parseColor(to), alpha = clamp(a[3] + (b[3] - a[3]) * p, 0, 1);
  const channel = (i: 0 | 1 | 2) => (alpha === 0 ? 0 : Math.round(clamp((a[i] * a[3] + (b[i] * b[3] - a[i] * a[3]) * p) / alpha, 0, 255)));
  return `rgba(${channel(0)}, ${channel(1)}, ${channel(2)}, ${Math.round(alpha * 1000) / 1000})`;
}

const COLOR_PROPS = ["color", "background", "borderColor"];

export function valueAt(keys: readonly MotionDocKey[], prop: string, ms: number): MotionValue {
  const color = COLOR_PROPS.includes(prop), show = (v: MotionValue) => (color ? mixColor(String(v), String(v), 0) : v);
  let lo = 0, hi = keys.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if ((keys[mid]?.t ?? 0) <= ms) lo = mid + 1; else hi = mid; }
  const a = keys[lo - 1], b = keys[lo];
  if (!a) return b ? show(b.v) : 0;
  if (!b || prop === "text" || prop === "order") return show(a.v);
  const p = easeAt(b.ease, (ms - a.t) / (b.t - a.t));
  if (color) return mixColor(String(a.v), String(b.v), p);
  return Number(a.v) + (Number(b.v) - Number(a.v)) * p;
}

/** When the member at `index` of `count` starts, after the first one to move. */
export function staggerDelay(index: number, count: number, eachMs: number, from: string | undefined): number {
  if (from === "last") return (count - 1 - index) * eachMs;
  if (from === "center") return (Math.abs(index - (count - 1) / 2) - (count % 2 ? 0 : 0.5)) * eachMs;
  return index * eachMs;
}

export type MotionPlan = Record<string, Record<string, { keys: readonly MotionDocKey[]; delay: number; start: number }[]>>;
export const membersOf = (doc: Pick<MotionDoc, "groups" | "splits">, counts: Readonly<Record<string, number>>, group: string): readonly string[] =>
  Object.hasOwn(doc.splits, group) ? Array.from({ length: counts[group] ?? 0 }, (_, i) => `${group}.${i}`) : Object.hasOwn(doc.groups, group) ? (doc.groups[group] ?? []) : [];

/** Which tracks drive which property of which part. `counts` is the number of letters or words of each split part. */
export function planMotion(doc: Pick<MotionDoc, "groups" | "splits" | "tracks">, counts: Readonly<Record<string, number>>): MotionPlan {
  const plan: MotionPlan = {};
  for (const track of doc.tracks) {
    const members = track.group === undefined ? [track.part ?? ""] : membersOf(doc, counts, track.group);
    members.forEach((part, i) => {
      if (track.except?.includes(part)) return;
      const delay = track.eachMs ? staggerDelay(i, members.length, track.eachMs, track.from) : 0;
      ((plan[part] ??= {})[track.prop] ??= []).push({ keys: track.keys, delay, start: delay + (track.keys[0]?.t ?? 0) });
    });
  }
  for (const props of Object.values(plan)) for (const list of Object.values(props)) list.sort((a, b) => a.start - b.start);
  return plan;
}

/** The one that plays at a time, of the tracks on one property of one part, sorted by start: the last to have started. */
export function playingAt<T extends { start: number }>(list: readonly T[], ms: number): T | undefined {
  let playing = list[0];
  for (const next of list) if (next.start <= ms) playing = next;
  return playing;
}

export type MotionState = Record<string, Record<string, MotionValue>>;
/**
 * Every driven value of every part at a time. A part that a clock owns, by its name or as a letter or word of it, is shown
 * at that clock's time in `heads`, and at rest without one. Nothing here depends on an earlier call.
 */
export function motionAt(doc: Pick<MotionDoc, "rest" | "clocks">, plan: MotionPlan, ms: number, heads?: readonly number[]): MotionState {
  const out: MotionState = {};
  for (const part of Object.keys(doc.rest)) out[part] = { ...doc.rest[part] };
  for (const [part, props] of Object.entries(plan)) {
    const values = (out[part] ??= {}), clock = doc.clocks?.findIndex((c) => c.owns.includes(part) || c.owns.includes(part.replace(/\.\d+$/, ""))) ?? -1;
    const time = clock < 0 ? ms : (heads?.[clock] ?? doc.clocks![clock]!.rest);
    for (const [prop, list] of Object.entries(props)) {
      const track = playingAt(list, time);
      if (track) values[prop] = valueAt(track.keys, prop, time - track.delay);
    }
  }
  return out;
}

export const sceneShows = (scene: { startMs: number; endMs: number }, ms: number, durationMs: number): boolean => ms >= scene.startMs && (ms < scene.endMs || (scene.endMs >= durationMs && ms >= durationMs));

// Values to CSS

const fixed = (n: number): string => String(Math.round(n * 1e4) / 1e4);
const TRANSFORMS = ["transformPerspective", "x", "y", "z", "rotateX", "rotateY", "rotate", "skewX", "skewY", "scale", "scaleX", "scaleY"];
const CLIPS = ["clipTop", "clipRight", "clipBottom", "clipLeft"];

export function motionStyle(values: Readonly<Record<string, MotionValue>>): Record<string, string> {
  const css: Record<string, string> = {}, num = (key: string, fallback = 0) => { const v = values[key]; return typeof v === "number" ? v : fallback; };
  if (TRANSFORMS.some((p) => p in values)) {
    const list: string[] = [], scale = num("scale", 1);
    if (num("transformPerspective") > 0) list.push(`perspective(${fixed(num("transformPerspective"))}px)`);
    list.push("z" in values ? `translate3d(${fixed(num("x"))}px, ${fixed(num("y"))}px, ${fixed(num("z"))}px)` : `translate(${fixed(num("x"))}px, ${fixed(num("y"))}px)`);
    for (const p of ["rotateX", "rotateY", "rotate", "skewX", "skewY"]) if (p in values) list.push(`${p}(${fixed(num(p))}deg)`);
    if ("scale" in values || "scaleX" in values || "scaleY" in values) list.push(`scale(${fixed(scale * num("scaleX", 1))}, ${fixed(scale * num("scaleY", 1))})`);
    css.transform = list.join(" ");
  }
  if ("opacity" in values) css.opacity = fixed(clamp(num("opacity"), 0, 1));
  if ("blur" in values) css.filter = num("blur") > 0 ? `blur(${fixed(num("blur"))}px)` : "none";
  if ("perspective" in values) css.perspective = num("perspective") > 0 ? `${fixed(num("perspective"))}px` : "none";
  if (CLIPS.some((p) => p in values)) {
    const t = clamp(num("clipTop"), 0, 100), r = clamp(num("clipRight"), 0, 100), b = clamp(num("clipBottom"), 0, 100), l = clamp(num("clipLeft"), 0, 100);
    css["clip-path"] = t || r || b || l ? `inset(${fixed(t)}% ${fixed(r)}% ${fixed(b)}% ${fixed(l)}%)` : "none";
  }
  if ("width" in values) css.width = `${fixed(Math.max(0, num("width")))}px`;
  if ("height" in values) css.height = `${fixed(Math.max(0, num("height")))}px`;
  if ("radius" in values) css["border-radius"] = `${fixed(Math.max(0, num("radius")))}px`;
  if ("order" in values) css["z-index"] = String(Math.round(num("order")));
  if ("color" in values) css.color = String(values.color);
  if ("background" in values) css["background-color"] = String(values.background);
  if ("borderColor" in values) css["border-color"] = String(values.borderColor);
  return css;
}

/** Where the playhead waits before anything happens. */
export function startMs(doc: Pick<MotionDoc, "interactions">): number {
  for (const trigger of ["load", "loop", "inview", "scroll"]) { const i = doc.interactions.find((x) => x.trigger === trigger); if (i) return i.from; }
  return (doc.interactions.find((x) => x.clock === undefined) ?? doc.interactions[0])?.from ?? 0;
}
/** Where it stands once what plays by itself is over. */
const restMs = (doc: MotionDoc): number => ["load", "inview", "scroll"].flatMap((t) => doc.interactions.find((x) => x.trigger === t) ?? [])[0]?.to ?? startMs(doc);

const coveredParts = (doc: Pick<MotionDoc, "covered">): string[] => Object.values(doc.covered ?? {}).flat();

/** The first picture as CSS, for pages that show before the player runs, and the still for reduced motion. */
export function firstFrameCss(doc: MotionDoc, counts: Readonly<Record<string, number>>): string {
  // Twice the class, so that the plain rules of another copy further down the page cannot win.
  const plan = planMotion(doc, counts), scope = doc.scope + doc.scope;
  const start = motionAt(doc, plan, startMs(doc)), startMasked = new Set<string>();
  for (const [part, values] of Object.entries(start)) if (CLIPS.some((c) => clamp(Number(values[c] ?? 0), 0, 100) > 0)) startMasked.add(part);
  const rules = (ms: number, state: MotionState, forceUnmasked?: ReadonlySet<string>) => {
    const out: string[] = [];
    for (const [part, values] of Object.entries(state)) {
      const style = doc.fit[part]?.mode === "stretch" ? {} : motionStyle(values);
      if (style["clip-path"] === "none" && !CLIPS.some((c) => Number(doc.rest[part]?.[c] ?? 0) > 0) && !forceUnmasked?.has(part)) delete style["clip-path"];
      const css = Object.entries(style).map(([k, v]) => `${k}:${v}`).join(";");
      if (css) out.push(`${scope} [data-part="${part}"]{${css}}`);
    }
    for (const scene of doc.scenes) for (const part of scene.parts) out.push(`${scope} [data-part="${part}"]{visibility:${sceneShows(scene, ms, doc.durationMs) ? "inherit" : "hidden"}}`);
    for (const part of [...Object.keys(doc.fit).filter((p) => doc.fit[p]?.mode === "stretch"), ...coveredParts(doc)]) out.push(`${scope} [data-part="${part}"]{visibility:hidden}`);
    return out.join("");
  };
  return `${rules(startMs(doc), start)}@media (prefers-reduced-motion:reduce){${rules(doc.stillMs, motionAt(doc, plan, doc.stillMs), startMasked)}}`;
}

/** Text for a box that holds one line. */
export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The one way letters are told apart, on the server and in the browser, so that both number them alike. */
const SEGMENTER = new Intl.Segmenter("en");
/** Lines of words of members. Spaces separate words and are not members. */
export function splitText(text: string, by: string): string[][][] {
  const letters = (word: string) => Array.from(SEGMENTER.segment(word), (s) => s.segment);
  return text.split("\n").map((line) => line.split(/\s+/).filter(Boolean).map((word) => (by === "characters" ? letters(word) : [word])));
}
export const countMembers = (text: string, by: string): number => splitText(text, by).flat(2).length;
/** A piece of split copy, ready to print: a line break, a space, or a word with its numbered members. */
export type MotionWord = "\n" | " " | [text: string, index: number][];
export function splitCopy(text: string, by: string): MotionWord[] {
  let i = 0;
  return splitText(text, by).flatMap((words, line): MotionWord[] => [...(line ? ["\n" as const] : []), ...words.flatMap((word, w): MotionWord[] => [...(w ? [" " as const] : []), word.map((unit): [string, number] => [unit, i++])])]);
}

// Text that fills a box

/** Ink of each pixel row of a text: [row, left, right] from its origin and baseline, in font sizes. */
type Ink = [number, number, number][];
/** The baseline of a stretched text sits this many font sizes below the top of its element (a strut in the stylesheet). */
const STRUT = 2;

function inkOf(el: HTMLElement, text: string): Ink {
  const page = el.ownerDocument, style = getComputedStyle(el), canvas = page.createElement("canvas"), x = canvas.getContext("2d", { willReadFrequently: true });
  if (!x || !text) return [];
  const fontSize = parseFloat(style.fontSize) || 16, spacing = parseFloat(style.letterSpacing) || 0;
  let em = 200, pad = 0;
  const setFont = () => { x.font = `${style.fontStyle} ${style.fontWeight} ${em}px ${style.fontFamily}`; if ("letterSpacing" in x) x.letterSpacing = `${(spacing * em) / fontSize}px`; };
  setFont();
  let m = x.measureText(text);
  const wide = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
  if (wide > 8000) { em = Math.max(8, Math.floor((em * 8000) / wide)); setFont(); m = x.measureText(text); }
  pad = Math.ceil(em / 10) + 2;
  const left = Math.ceil(m.actualBoundingBoxLeft) + pad, top = Math.ceil(m.actualBoundingBoxAscent) + pad;
  const width = left + Math.ceil(m.actualBoundingBoxRight) + pad, height = top + Math.ceil(m.actualBoundingBoxDescent) + pad;
  if (!(width > 0 && height > 0)) return [];
  canvas.width = width; canvas.height = height;
  setFont();
  x.fillText(text, left, top);
  const data = x.getImageData(0, 0, width, height).data, rows: Ink = [];
  for (let row = 0; row < height; row++) {
    let lo = -1, hi = -1;
    for (let i = 0; i < width; i++) if ((data[(row * width + i) * 4 + 3] ?? 0) > 100) { if (lo < 0) lo = i; hi = i; }
    if (lo >= 0) rows.push([(row - top) / em, (lo - left) / em, (hi + 1 - left) / em]);
  }
  rows.push(...rows.slice(-1).map(([r, a, b]): [number, number, number] => [r + 1 / em, a, b]));
  return rows;
}

/** The matrix that makes the ink fill the box: stretch first, then the slant, so the slant angle stays true. */
export function stretchMatrix(ink: Ink, fontSize: number, box: { x: number; y: number; width: number; height: number }, slant: number): string {
  const first = ink[0], last = ink[ink.length - 1];
  if (!first || !last || box.width <= 0 || box.height <= 0) return "scale(0)";
  const lean = Math.tan((slant * Math.PI) / 180), up = box.height / ((last[0] - first[0]) * fontSize);
  const edges = (across: number): [number, number] => {
    let lo = Infinity, hi = -Infinity;
    for (const [row, a, b] of ink) { const shift = -lean * up * row * fontSize; lo = Math.min(lo, a * fontSize * across + shift); hi = Math.max(hi, b * fontSize * across + shift); }
    return [lo, hi];
  };
  let lo = 1e-4, hi = 1;
  while (hi < 1e5 && edges(hi)[1] - edges(hi)[0] < box.width) hi *= 2;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2, [a, b] = edges(mid); if (b - a < box.width) lo = mid; else hi = mid; }
  const e = box.x - edges(lo)[0] + lean * up * STRUT * fontSize, f = box.y - (first[0] + STRUT) * fontSize * up;
  return `matrix(${[lo, 0, -lean * up, up, e, f].map((n) => String(Math.round(n * 1e6) / 1e6)).join(", ")})`;
}

const cased = (text: string, transform: string): string =>
  transform === "uppercase" ? text.toUpperCase() : transform === "lowercase" ? text.toLowerCase() : transform === "capitalize" ? text.replace(/(^|\s)(\S)/g, (_, a: string, b: string) => a + b.toUpperCase()) : text;

// The player

export function mountMotion(root: HTMLElement, doc: MotionDoc, options: MotionOptions = {}): MotionHandle {
  const page = root.ownerDocument, view = page.defaultView ?? window;
  const stage = root.querySelector<HTMLElement>(".sm-stage") ?? root;
  /** The inline styles that were there before the player changed them, and whether there was a style attribute. */
  const saved = new Map<HTMLElement, { bare: boolean; props: Record<string, [string, string]> }>(), written = new Map<HTMLElement, Record<string, string>>(), originalText = new Map<HTMLElement, string>();
  const inkCache = new Map<string, Ink>(), fitCache = new Map<string, { key: string; scale: number }>();
  const waits = new Set<(why?: Error) => void>(), loads = new Set<(why?: Error) => void>(), settled = new Map<HTMLVideoElement, { at: number; time: number }>();
  /** The videos whose last frame is on the page and that have been on show since, with the time that was last known. */
  const drawn = new Map<HTMLVideoElement, number>();
  const replaced = new Error("a later move replaced this one"), removed = new Error("the player was removed");
  let parts = new Map<string, HTMLElement>(), holders = new Map<HTMLElement, HTMLElement[]>(), covered: HTMLElement[] = [], plan: MotionPlan = {}, media: { slot: string; el: HTMLElement }[] = [];
  let head = 0, goal: number | null = null, loop: { from: number; to: number } | null = null, speed = 1, frame = 0, last = 0, moving = false;
  let chosen: Set<string> | null = null, muted = true, dead = false, reduced = false;
  // The clocks of the interactions that own parts. Nothing but their own interactions moves them.
  // `on`: the held interaction that a clock shows or plays back, and nothing once something else moved it. `base`: where it goes when none is left.
  // `path`: where it rests, and the times that clicks brought it to from there. A click back goes back along it.
  type Stand = { on?: MotionDocInteraction | undefined; base: number; path: number[] };
  let clocks: ({ head: number; goal: number | null } & Stand)[] = [], main: Stand = { base: 0, path: [] };
  /** What a click has used since the start. */
  const clicked = new Set<MotionDocInteraction>();
  const resetClocks = () => { clocks = (doc.clocks ?? []).map((c) => ({ head: c.rest, goal: null, base: c.rest, path: [c.rest] })); main = { base: 0, path: [restMs(doc)] }; clicked.clear(); };
  const cleanups: (() => void)[] = [];

  const put = (el: HTMLElement, prop: string, value: string) => {
    let own = written.get(el);
    if (!own) { written.set(el, (own = {})); saved.set(el, { bare: !el.hasAttribute("style"), props: {} }); }
    if (own[prop] === value) return;
    if (!(prop in own)) saved.get(el)!.props[prop] = [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)];
    own[prop] = value;
    el.style.setProperty(prop, value);
  };
  const inner = (el: HTMLElement): HTMLElement => { const first = el.firstElementChild; return first instanceof view.HTMLElement && first.classList.contains("sm-fit") ? first : el; };
  const videos = () => media.filter((m): m is { slot: string; el: HTMLVideoElement } => m.el instanceof view.HTMLVideoElement && !!m.el.getAttribute("src") && Object.hasOwn(doc.videos, m.slot));
  const audio = () => media.find((m): m is { slot: string; el: HTMLAudioElement } => m.el instanceof view.HTMLAudioElement && !!m.el.getAttribute("src"))?.el;

  function read() {
    parts = new Map(); media = []; holders = new Map();
    const counts: Record<string, number> = {};
    root.querySelectorAll<HTMLElement>("[data-part]").forEach((el) => {
      const id = el.dataset.part ?? "", dot = id.indexOf(".");
      parts.set(id, el);
      if (dot > 0) counts[id.slice(0, dot)] = (counts[id.slice(0, dot)] ?? 0) + 1;
    });
    root.querySelectorAll<HTMLElement>("[data-media]").forEach((el) => {
      if (el instanceof view.HTMLVideoElement) el.muted = true;
      media.push({ slot: el.dataset.media ?? "", el });
    });
    covered = coveredParts(doc).flatMap((p) => parts.get(p) ?? []);
    const switched = [...new Set([...doc.scenes.flatMap((s) => s.parts.flatMap((p) => parts.get(p) ?? [])), ...covered])];
    for (const el of parts.values()) { const above = switched.filter((s) => s.contains(el)); if (above.length) holders.set(el, above); }
    plan = planMotion(doc, counts);
  }

  /** Scales shrink and wrap text into its box. Runs after every part has its text and size, as text may hold parts of its own. */
  function fitText(part: string, el: HTMLElement, mode: string) {
    const target = inner(el), n = (v: string) => parseFloat(v) || 0, box = getComputedStyle(el);
    const w = n(box.width) - n(box.paddingLeft) - n(box.paddingRight) - n(box.borderLeftWidth) - n(box.borderRightWidth), h = n(box.height) - n(box.paddingTop) - n(box.paddingBottom) - n(box.borderTopWidth) - n(box.borderBottomWidth);
    let key = "", scale = 0;
    if (w > 0 && h > 0 && mode === "shrink") { const natural = getComputedStyle(target); scale = Math.min(1, w / Math.max(n(natural.width), 0.01), h / Math.max(n(natural.height), 0.01)); }
    else if (w > 0 && h > 0) {
      const units = [...target.querySelectorAll<HTMLElement>("[data-part]")], known = fitCache.get(part);
      key = [target.textContent, w, h, ...units.map((u) => { const size = getComputedStyle(u); return `${size.width} ${size.height}`; })].join("|");
      if (known?.key === key) scale = known.scale;
      else {
        // What is moved aside still counts as overflow, so it is measured with everything in place.
        const turns = units.map((u) => written.get(u)?.transform);
        units.forEach((u, i) => { if (turns[i] !== undefined) put(u, "transform", "none"); });
        const holds = (k: number) => { put(target, "width", `${w / k}px`); return n(getComputedStyle(target).height) * k <= h + 0.5 && target.scrollWidth <= Math.ceil(w / k) + 1; };
        scale = 1;
        if (!holds(1)) { let lo = 0.02, hi = 1; for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (holds(mid)) lo = mid; else hi = mid; } scale = lo; put(target, "width", `${w / lo}px`); }
        units.forEach((u, i) => { const turn = turns[i]; if (turn !== undefined) put(u, "transform", turn); });
      }
    }
    fitCache.set(part, { key, scale });
    put(target, "transform", scale === 1 ? "none" : `scale(${fixed(scale)})`);
  }

  function stretch(el: HTMLElement, values: Readonly<Record<string, MotionValue>>, slant: number): string {
    const style = getComputedStyle(el), text = cased(el.textContent ?? "", style.textTransform), key = [style.fontStyle, style.fontWeight, style.fontSize, style.letterSpacing, style.fontFamily, text].join("|");
    let ink = inkCache.get(key);
    if (!ink) inkCache.set(key, (ink = inkOf(el, text)));
    const n = (p: string) => Number(values[p] ?? 0);
    return stretchMatrix(ink, parseFloat(style.fontSize) || 16, { x: n("x"), y: n("y"), width: n("width"), height: n("height") }, slant);
  }

  /** Places a cropped picture so that its region, and nothing else, covers or fits the part. */
  function crop(slot: string, el: HTMLElement) {
    const rule = Object.hasOwn(doc.crops, slot) ? doc.crops[slot] : undefined, frameEl = el.parentElement, box = frameEl?.parentElement;
    if (!rule || !frameEl || !box) return;
    const nw = el instanceof view.HTMLVideoElement ? el.videoWidth : el instanceof view.HTMLImageElement ? el.naturalWidth : 0, nh = el instanceof view.HTMLVideoElement ? el.videoHeight : el instanceof view.HTMLImageElement ? el.naturalHeight : 0;
    const w = box.clientWidth, h = box.clientHeight;
    if (!nw || !nh || !w || !h) return;
    const cw = nw * rule.crop.width, ch = nh * rule.crop.height, k = rule.fit === "contain" ? Math.min(w / cw, h / ch) : Math.max(w / cw, h / ch);
    const kx = rule.fit === "fill" ? w / cw : k, ky = rule.fit === "fill" ? h / ch : k;
    const set = (target: HTMLElement, left: number, top: number, width: number, height: number) => { put(target, "left", `${fixed(left)}px`); put(target, "top", `${fixed(top)}px`); put(target, "width", `${fixed(width)}px`); put(target, "height", `${fixed(height)}px`); };
    set(frameEl, (w - cw * kx) / 2, (h - ch * ky) / 2, cw * kx, ch * ky);
    set(el, -rule.crop.x * nw * kx, -rule.crop.y * nh * ky, nw * kx, nh * ky);
    put(el, "visibility", "inherit");
  }

  function render(ms: number) {
    head = clamp(ms, 0, doc.durationMs);
    const state = motionAt(doc, plan, head, clocks.map((c) => c.head)), active = new Set<HTMLElement>();
    for (const scene of doc.scenes) if (sceneShows(scene, head, doc.durationMs)) for (const p of scene.parts) { const el = parts.get(p); if (el) active.add(el); }
    for (const el of covered) active.delete(el);
    for (const [part, el] of parts) {
      const values = state[part] ?? {}, fit = Object.hasOwn(doc.fit, part) ? doc.fit[part] : undefined;
      if (typeof values.text === "string") {
        const target = inner(el);
        if (!originalText.has(target)) originalText.set(target, target.textContent ?? "");
        if (target.textContent !== values.text) target.textContent = values.text;
      }
      const css = motionStyle(values);
      if (fit?.mode === "stretch") { delete css.width; delete css.height; css.transform = stretch(el, values, fit.slant ?? 0); }
      for (const [prop, value] of Object.entries(css)) put(el, prop, value);
      const above = holders.get(el), shown = !above || above.every((s) => active.has(s));
      if (chosen?.has(part)) put(el, "visibility", shown ? "visible" : "hidden");
      else if (above?.includes(el) || fit?.mode === "stretch" || written.get(el)?.visibility) put(el, "visibility", above?.includes(el) && !active.has(el) ? "hidden" : "inherit");
    }
    for (const [part, el] of parts) { const mode = Object.hasOwn(doc.fit, part) ? doc.fit[part]?.mode : undefined; if (mode && mode !== "stretch") fitText(part, el, mode); }
    for (const m of media) crop(m.slot, m.el);
    for (const el of drawn.keys()) if (!onShow(el)) drawn.delete(el);
    tell();
    options.onTime?.(head);
  }

  // Footage and sound

  const mediaTime = (slot: string, el: HTMLVideoElement): { seconds: number; runs: boolean } => {
    const v = doc.videos[slot], total = Number.isFinite(el.duration) ? el.duration * 1000 : Infinity;
    if (!v) return { seconds: 0, runs: false };
    const end = Math.min(v.outMs ?? Infinity, total), span = end - v.inMs, local = (head - v.startMs) * v.rate;
    if (local < 0 || span <= 0) return { seconds: v.inMs / 1000, runs: false };
    if (v.loop && Number.isFinite(span)) return { seconds: (v.inMs + (local % span)) / 1000, runs: true };
    return { seconds: Math.min(v.inMs + local, end - 1) / 1000, runs: local < span - 1 };
  };
  const visible = (el: HTMLElement) => getComputedStyle(el).visibility !== "hidden";
  const clipClosed = (cp: string): boolean => {
    const m = /^inset\(([^)]+)\)/.exec(cp);
    if (!m) return false;
    const rawParts = m[1]!.split(/\s+round\b/i)[0]!.trim().split(/\s+/).filter(Boolean);
    if (!rawParts.length || rawParts.length > 4) return false;
    const raw = [rawParts[0]!, rawParts[1] ?? rawParts[0]!, rawParts[2] ?? rawParts[0]!, rawParts[3] ?? rawParts[1] ?? rawParts[0]!];
    const pct = raw.map((tok) => (tok === "0" ? 0 : tok.endsWith("%") ? parseFloat(tok) : NaN));
    if (pct.some((n) => !Number.isFinite(n))) return false;
    const [t, r, b, l] = pct.map((n) => clamp(n, 0, 100)) as [number, number, number, number];
    return t + b >= 100 || l + r >= 100;
  };
  const insetBox = (node: HTMLElement): [number, number, number, number] | null => {
    const cp = getComputedStyle(node).clipPath, m = cp && cp !== "none" ? /^inset\(([^)]+)\)/.exec(cp) : null;
    if (!m) return null;
    const rawParts = m[1]!.split(/\s+round\b/i)[0]!.trim().split(/\s+/).filter(Boolean);
    if (!rawParts.length || rawParts.length > 4) return null;
    const raw = [rawParts[0]!, rawParts[1] ?? rawParts[0]!, rawParts[2] ?? rawParts[0]!, rawParts[3] ?? rawParts[1] ?? rawParts[0]!];
    let anyT = false;
    for (let p: HTMLElement | null = node; p; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if ((ps.transform && ps.transform !== "none") || (ps.translate && ps.translate !== "none") || (ps.rotate && ps.rotate !== "none") || (ps.scale && ps.scale !== "none")) { anyT = true; break; }
    }
    if (!anyT) {
      const ar = node.getBoundingClientRect(), dims = [ar.height, ar.width, ar.height, ar.width], vals: number[] = [];
      for (let j = 0; j < 4; j++) { const tok = raw[j]!, n = parseFloat(tok); if (!Number.isFinite(n) || !(tok.endsWith("%") || tok === "0" || tok.endsWith("px"))) return null; vals.push(tok.endsWith("%") ? (n / 100) * dims[j]! : n); }
      return [ar.left + vals[3]!, ar.top + vals[0]!, ar.right - vals[1]!, ar.bottom - vals[2]!];
    }
    const lw = node.offsetWidth, lh = node.offsetHeight, dims = [lh, lw, lh, lw], vals: number[] = [];
    for (let j = 0; j < 4; j++) { const tok = raw[j]!, n = parseFloat(tok); if (!Number.isFinite(n) || !(tok.endsWith("%") || tok === "0" || tok.endsWith("px"))) return null; vals.push(tok.endsWith("%") ? (n / 100) * dims[j]! : n); }
    const x0 = vals[3]!, y0 = vals[0]!, x1 = lw - vals[1]!, y1 = lh - vals[2]!;
    if (x1 <= x0 || y1 <= y0) return [0, 0, 0, 0];
    const angleDeg = (tok: string) => { const n = parseFloat(tok); return tok.endsWith("rad") ? (n * 180) / Math.PI : tok.endsWith("turn") ? n * 360 : tok.endsWith("grad") ? n * 0.9 : n; };
    const lenPx = (tok: string, size: number) => { const n = parseFloat(tok); return tok.endsWith("%") ? (n / 100) * size : n; };
    let mat = new view.DOMMatrixReadOnly(), cur: HTMLElement | null = node;
    while (cur) {
      const cs = getComputedStyle(cur), op: HTMLElement | null = cur.offsetParent instanceof view.HTMLElement ? cur.offsetParent : null;
      const [ox = cur.offsetWidth / 2, oy = cur.offsetHeight / 2] = cs.transformOrigin.split(" ").map(parseFloat);
      let step = new view.DOMMatrixReadOnly();
      const hasLocal = (cs.translate && cs.translate !== "none") || (cs.rotate && cs.rotate !== "none") || (cs.scale && cs.scale !== "none") || (cs.transform && cs.transform !== "none");
      if (hasLocal) {
        step = step.translate(ox, oy);
        if (cs.translate && cs.translate !== "none") { const t = cs.translate.split(/\s+/); step = step.translate(lenPx(t[0] ?? "0", cur.offsetWidth), lenPx(t[1] ?? "0", cur.offsetHeight), t[2] ? parseFloat(t[2]) : 0); }
        if (cs.rotate && cs.rotate !== "none") { const t = cs.rotate.split(/\s+/); step = t.length === 4 ? step.rotateAxisAngle(Number(t[0]), Number(t[1]), Number(t[2]), angleDeg(t[3]!)) : step.rotate(angleDeg(t[0]!)); }
        if (cs.scale && cs.scale !== "none") { const t = cs.scale.split(/\s+/), sx = Number(t[0] ?? 1); step = step.scale(sx, t.length > 1 ? Number(t[1]) : sx, t.length > 2 ? Number(t[2]) : 1); }
        if (cs.transform && cs.transform !== "none") step = step.multiply(new view.DOMMatrixReadOnly(cs.transform));
        step = step.translate(-ox, -oy);
      }
      let dx = cur.offsetLeft + (op ? op.clientLeft : 0), dy = cur.offsetTop + (op ? op.clientTop : 0);
      if (!op && cs.position !== "fixed") { dx -= view.scrollX; dy -= view.scrollY; }
      for (let sp: HTMLElement | null = cur.parentElement; sp && sp !== op && sp !== cur.ownerDocument.documentElement; sp = sp.parentElement) { dx -= sp.scrollLeft; dy -= sp.scrollTop; }
      mat = new view.DOMMatrixReadOnly().translate(dx, dy).multiply(step).multiply(mat);
      const pe = cur.parentElement, ps = pe ? getComputedStyle(pe) : null, persp = ps?.perspective && ps.perspective !== "none" ? parseFloat(ps.perspective) : 0;
      if (pe && persp > 0) {
        const [pox = pe.offsetWidth / 2, poy = pe.offsetHeight / 2] = ps!.perspectiveOrigin.split(" ").map(parseFloat);
        const px = (pe === op ? 0 : pe.offsetLeft + (op ? op.clientLeft : 0)) + pox, py = (pe === op ? 0 : pe.offsetTop + (op ? op.clientTop : 0)) + poy;
        const pm = new view.DOMMatrix(); pm.m34 = -1 / persp;
        mat = new view.DOMMatrixReadOnly().translate(px, py).multiply(pm).translate(-px, -py).multiply(mat);
      }
      cur = op;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [lx, ly] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] as const) {
      const pt = new view.DOMPointReadOnly(lx, ly, 0, 1).matrixTransform(mat);
      if (pt.w <= 1e-6) return null;
      const sx = pt.x / pt.w, sy = pt.y / pt.w;
      minX = Math.min(minX, sx); minY = Math.min(minY, sy); maxX = Math.max(maxX, sx); maxY = Math.max(maxY, sy);
    }
    return [minX, minY, maxX, maxY];
  };
  /** Whether the browser draws any of it: not hidden, not fully see-through, and inside the window, the piece and what cuts it off there. */
  function onShow(el: HTMLElement): boolean {
    if (!visible(el) || el.checkVisibility?.({ opacityProperty: true }) === false) return false;
    let { left, top, right, bottom } = el.getBoundingClientRect(), up: HTMLElement | null = el;
    const within = (l: number, t: number, r: number, b: number) => { left = Math.max(left, l); top = Math.max(top, t); right = Math.min(right, r); bottom = Math.min(bottom, b); };
    within(0, 0, view.innerWidth, view.innerHeight);
    const selfInset = insetBox(el);
    if (selfInset) within(selfInset[0], selfInset[1], selfInset[2], selfInset[3]);
    const cuts = (p: HTMLElement) => { const { overflow, display } = getComputedStyle(p); return overflow !== "visible" && display !== "inline" && display !== "contents"; };
    while (up !== root && (up = up.parentElement)) {
      if (up === root || cuts(up)) { const b = up.getBoundingClientRect(); within(b.left, b.top, b.right, b.bottom); }
      const clip = insetBox(up);
      if (clip) within(clip[0], clip[1], clip[2], clip[3]);
    }
    return right > left && bottom > top;
  }

  /** Waits for something a video tells. Whoever holds `group` can end the wait early; either way it lets go of all it used. */
  function waitOn(el: HTMLVideoElement, group: Set<(why?: Error) => void>, start: (done: (why?: Error) => void, on: (type: string, fn: () => void) => void, cleanUp: (fn: () => void) => void) => void): Promise<void> {
    if (dead) return group === loads ? Promise.resolve() : Promise.reject(removed);
    return new Promise((resolve, reject) => {
      const offs: (() => void)[] = [];
      const done = (why?: Error) => { if (!group.delete(done)) return; for (const off of offs) off(); if (why) reject(why); else resolve(); };
      group.add(done);
      start(done, (type, fn) => { el.addEventListener(type, fn); offs.push(() => el.removeEventListener(type, fn)); }, (fn) => { offs.push(fn); });
    });
  }
  const dropWaits = (why: Error) => { for (const stop of [...waits]) stop(why); };

  async function settle(slot: string, el: HTMLVideoElement): Promise<void> {
    el.pause();
    const known = settled.get(el), ms = () => Math.round(mediaTime(slot, el).seconds * 1000), aimed = () => mediaTime(slot, el).seconds + 0.0001;
    // The right frame can still be missing from the page when the video comes into view with it.
    if (known && known.at === aimed() && known.time === el.currentTime && !el.seeking && el.readyState >= 2 && (drawn.has(el) || !onShow(el))) return;
    settled.delete(el);
    let again = false;
    await waitOn(el, waits, (done, on, cleanUp) => {
      // Once the frame has come, sending it again cannot make the wait fail.
      const timer = setTimeout(() => done(resent && Math.abs(el.currentTime - at) <= 0.02 ? undefined : new Error(`the video in slot "${slot}" did not show its frame at ${ms()} ms`)), 10_000), bad = () => done(new Error(`the video in slot "${slot}" cannot be played`));
      cleanUp(() => clearTimeout(timer));
      const frames = "requestVideoFrameCallback" in el;
      let at = -1, call = 0, paint = 0, early = false, ending = false, resent = false;
      // A server that cannot send part of a file puts the video back at its start and still says "seeked".
      const good = () => { if (Math.abs(el.currentTime - at) > 0.02) done(new Error(`the video in slot "${slot}" cannot be moved to ${ms()} ms; its server must answer byte range requests, or pass the video as a data: or blob: address`)); else { settled.set(el, { at, time: el.currentTime }); if (onShow(el)) drawn.set(el, performance.now()); done(); } };
      // "seeked" says that the frame is ready, and this callback that it is on the page. Chrome can still go on showing the
      // frame before it on a page that stands still, until something makes it draw the video again.
      const drawAgain = () => put(el, "will-change", el.style.willChange === "transform" ? "auto" : "transform");
      const watch = () => { call = el.requestVideoFrameCallback(() => { if (el.seeking) { early = true; watch(); } else end(2); }); };
      // Chrome also drops the frame of a video that stands still when it has yet to draw the one before, such as when the
      // video has just come into view, and never sends it again. There is no telling, so then a tiny move sends it again.
      // It lets go of a video that was out of sight for half a second, and this player cannot see all that hides one.
      const since = drawn.get(el), sure = !frames || (since !== undefined && el.readyState > 0 && performance.now() - since < 400);
      drawn.delete(el);
      const end = (n: number) => {
        if (ending) return;
        ending = true; drawAgain();
        if (sure || !onShow(el)) paints(n, good); else paints(3, () => { resent = true; el.currentTime = Math.abs(el.currentTime - at) < 0.00001 ? at + 0.00002 : at; });
      };
      const paints = (n: number, then: () => void) => { paint = view.requestAnimationFrame(() => { if (n > 1) paints(n - 1, then); else then(); }); };
      const move = () => {
        at = aimed();
        // Already there, so no new frame will come: it is on the page after the next paints.
        if (Math.abs(el.currentTime - at) < 0.00005 && el.readyState >= 2) { end(3); return; }
        if (frames) watch();
        // The last move is the one to the exact time, so that the frame never depends on whether there were two.
        el.currentTime = sure ? at : at + 0.00002;
      };
      cleanUp(() => { if (call) el.cancelVideoFrameCallback(call); view.cancelAnimationFrame(paint); });
      on("error", bad);
      // One move at a time, and the frame of the last one shown first: Chrome can otherwise lose the end of a seek, or report
      // the old frame as the new one.
      on("seeked", () => { if (el.seeking) return; if (at < 0) paints(2, move); else if (resent) { drawAgain(); paints(3, good); } else if (!frames || Math.abs(el.currentTime - at) > 0.02) good(); else if (early) end(3); });
      // The first file, or a new one: that one ends a move without a word.
      on("loadedmetadata", () => { again = true; done(); });
      if (el.error) bad(); else if (el.readyState > 0 && !el.seeking) move();
    });
    if (again) await settle(slot, el);
  }
  /** Stops every video on the exact frame of the playhead and waits until it can be seen. Nobody has to catch a failure. */
  function settleVideos(): Promise<void> {
    dropWaits(replaced);
    const all = Promise.all(videos().map(({ slot, el }) => settle(slot, el))).then(() => undefined);
    all.catch(() => undefined);
    return all;
  }

  /** While playing forward the browser plays the footage; it is put right when it drifts. Backwards it is stepped. */
  function followVideos() {
    const forward = moving && goal !== null && goal > head;
    for (const { slot, el } of videos()) {
      const { seconds, runs } = mediaTime(slot, el), drift = Math.abs(el.currentTime - seconds);
      if (forward && runs && visible(el)) {
        drawn.delete(el);
        el.playbackRate = clamp((doc.videos[slot]?.rate ?? 1) * speed, 0.0625, 16);
        if (el.paused) { el.currentTime = seconds; void el.play().catch(() => undefined); } else if (drift > 0.1 && !el.seeking) el.currentTime = seconds;
      } else {
        if (!el.paused) { drawn.delete(el); el.pause(); }
        if (drift > 0.02 && !el.seeking) { drawn.delete(el); el.currentTime = seconds; }
      }
    }
    const sound = audio(), rule = doc.audio;
    if (!sound || !rule) return;
    const at = (rule.inMs + head - rule.startMs) / 1000, runs = forward && !muted && head >= rule.startMs && !(at >= sound.duration);
    if (!runs) { if (!sound.paused) sound.pause(); return; }
    sound.muted = false; sound.volume = rule.volume; sound.playbackRate = clamp(speed, 0.0625, 16);
    if (sound.paused) { sound.currentTime = at; void sound.play().catch(() => { if (!dead && !muted) { muted = true; options.onSoundBlocked?.(); } }); } else if (Math.abs(sound.currentTime - at) > 0.12) sound.currentTime = at;
  }

  // The playhead

  const busy = () => goal !== null || clocks.some((c) => c.goal !== null);
  const schedule = () => { if (!frame) { last = view.performance.now(); frame = view.requestAnimationFrame(tick); } };
  /** Stops the playhead. The one frame loop goes on while a clock of an interaction has somewhere to go. */
  const halt = () => { moving = false; goal = null; if (frame && !busy()) { view.cancelAnimationFrame(frame); frame = 0; } dropWaits(replaced); };
  function tick(now: number) {
    frame = 0;
    if (dead) return;
    // A slow page keeps time down to four frames a second. A tab that was asleep picks up where it left off instead of jumping.
    let step = clamp(now - last, 0, 250) * speed, arrived = false, own = false;
    last = now;
    for (const [k, c] of clocks.entries()) {
      if (c.goal === null) continue;
      own = true;
      if (step >= Math.abs(c.goal - c.head)) { c.head = c.goal; c.goal = null; turn(k); } else c.head += Math.sign(c.goal - c.head) * step;
    }
    if (goal === null) { if (own) render(head); if (busy() && !frame) frame = view.requestAnimationFrame(tick); return; }
    const left = Math.abs(goal - head);
    if (step >= left) { step -= left; head = goal; arrived = true; } else head += Math.sign(goal - head) * step;
    if (arrived && loop && goal === loop.to) { head = loop.from + Math.sign(loop.to - loop.from) * (step % Math.max(Math.abs(loop.to - loop.from), 1)); arrived = false; }
    if (arrived) { halt(); render(head); followVideos(); rest(); if (!moving) void settleVideos(); }
    else { render(head); followVideos(); }
    if (busy() && !frame) frame = view.requestAnimationFrame(tick);
  }
  function go(to: number) {
    goal = clamp(to, 0, doc.durationMs);
    moving = true; dropWaits(replaced);
    schedule();
  }
  /** Coming to rest where the loop starts sets the loop going (again). */
  function rest() {
    turn(undefined);
    if (moving) return;
    const i = options.interactive && !reduced && !manual ? doc.interactions.find((x) => x.trigger === "loop") : undefined;
    if (i && i.from === head) { loop = { from: i.from, to: i.to }; go(i.to); }
  }

  // Interactions: each one only gives a playhead a new goal, so any of them can interrupt or reverse another on it. That is
  // the playhead of the piece, or the clock of one that owns parts.

  let manual = false;
  const clockOf = (i: MotionDocInteraction) => (i.clock === undefined ? undefined : clocks[i.clock]);
  const at = (i: MotionDocInteraction) => clockOf(i)?.head ?? head;
  const aim = (i: MotionDocInteraction) => { const c = clockOf(i); return c ? (c.goal ?? c.head) : (goal ?? head); };
  const within = (i: MotionDocInteraction) => at(i) >= Math.min(i.from, i.to) && at(i) <= Math.max(i.from, i.to);
  const stand = (clock: number | undefined): Stand => (clock === undefined ? main : clocks[clock]!);
  function run(i: MotionDocInteraction, forward: boolean) {
    const to = forward ? i.to : i.from, jump = aim(i) !== i.from && aim(i) !== i.to && !within(i), c = clockOf(i);
    const s = stand(i.clock); s.on = undefined;
    if (i.trigger === "click") {
      const past = forward || !s.path.includes(i.to) ? s.path : s.path.slice(0, s.path.indexOf(i.to));
      s.path = past.includes(to) ? past.slice(0, past.indexOf(to) + 1) : [...past, to]; clicked.add(i);
    } else if (!i.returns) s.path = [to];
    if (c) {
      if (jump) c.head = i.from;
      if (reduced) { c.head = to; c.goal = null; render(head); } else { c.goal = to; schedule(); tell(); }
      return;
    }
    manual = false; loop = null;
    if (reduced) { halt(); render(to); void settleVideos(); return; }
    if (jump) head = i.from;
    go(to); tell();
  }

  // For a screen reader: which toggles are on, and what a click has yet to bring in. `given` keeps what was there before.
  const given = new Map<HTMLElement, Record<string, string | null>>();
  let toggles: { el: HTMLElement; name: string; mine: MotionDocInteraction[]; /** What its author said, for before anything is clicked. */ was: string | null }[] = [], opened: { el: HTMLElement; letters: HTMLElement[]; from: MotionDocInteraction[] }[] = [];
  function attr(el: HTMLElement, name: string, value: string | null) {
    const was = given.get(el) ?? {}; given.set(el, was); if (!(name in was)) was[name] = el.getAttribute(name);
    if (el.getAttribute(name) !== value) { if (value === null) el.removeAttribute(name); else el.setAttribute(name, value); }
  }
  const authored = (el: HTMLElement, name: string) => { const was = given.get(el); return was && name in was ? was[name]! : el.getAttribute(name); };
  function tell() {
    for (const { el, name, mine, was } of toggles) {
      const on = mine.some((i) => aim(i) === i.to && stand(i.clock).path.indexOf(i.to) > 0);
      attr(el, name, on || mine.some((i) => clicked.has(i)) ? String(on !== (was === "true")) : (was ?? "false"));
    }
    // What is closed can be neither reached nor read, unless the click that opens it is inside.
    for (const { el, letters, from } of opened) {
      const shut = (clipClosed(el.style.clipPath) || (letters.length ? letters : [el]).every((x) => x.style.opacity === "0" || clipClosed(x.style.clipPath))) && !from.some((i) => el.contains(partOf(i) ?? null) && (i.from === aim(i) || (i.returns && i.to === aim(i))));
      attr(el, "inert", shut ? "" : null);
      const focus = (root.getRootNode() as Document).activeElement; if (shut && focus instanceof view.HTMLElement && el.contains(focus)) focus.blur();
    }
  }

  // What is held, oldest first: which pointer is over a part or pressed it, which key did, whether the focus is in it, whether it is in view.
  // `soon`: a finger began it, and only what comes next tells whether that was a swipe.
  let facts: { i: MotionDocInteraction; by: string; soon?: number }[] = [];
  const partOf = (i: MotionDocInteraction) => (i.part === undefined ? root : parts.get(i.part)), inside = (i: MotionDocInteraction, el: unknown) => el instanceof view.Node && !!partOf(i)?.contains(el);
  const heldOn = (clock: number | undefined) => facts.flatMap(({ i }) => (i.returns && i.clock === clock ? [i] : []));
  function take(i: MotionDocInteraction, by: string, touch = false) {
    if (facts.some((f) => f.i === i && f.by === by)) return;
    // One that is held already keeps its place, and a hover goes under a press on the same part or inside it.
    const known = facts.findIndex((f) => f.i === i), press = i.trigger === "hover" ? facts.findIndex((f) => f.i.trigger === "press" && f.i.clock === i.clock && inside(i, partOf(f.i))) : -1;
    facts.splice(known >= 0 ? known : press >= 0 ? press : facts.length, 0, { i, by });
    if (known >= 0) return;
    if (!i.returns && touch) { const f = facts.find((f) => f.i === i)!; f.soon = view.setTimeout(() => { if (facts.includes(f)) sure(f); }, STAYS); return; }
    if (!i.returns) return run(i, true);
    const s = stand(i.clock), mine = heldOn(i.clock), top = mine.at(-1)!;
    if (i.clock === undefined) { if (!s.on || mine.length === 1) s.base = mine[0]!.from; } else if (!s.on) s.base = aim(i);
    if (s.on === top) turn(i.clock); else { run(top, true); s.on = top; }
  }
  /** It was no swipe, so a press that stays on is switched on. */
  function sure(f: (typeof facts)[number]) { if (!f.soon) return; clearTimeout(f.soon); f.soon = 0; run(f.i, true); }
  /** The one way that anything stops being held. */
  function drop(gone: (f: (typeof facts)[number]) => boolean) {
    const dropped = facts.filter(gone);
    for (const f of dropped) if (f.soon !== undefined) clearTimeout(f.soon);
    const ended = dropped.map((f) => f.i);
    facts = facts.filter((f) => !gone(f));
    for (const clock of new Set(ended.map((i) => i.clock))) {
      // After a click or a time that was set, one that ends is played back only from its own end.
      stand(clock).on ??= ended.filter((i) => i.clock === clock && i.returns && !heldOn(clock).includes(i) && aim(i) === i.to).at(-1);
      turn(clock);
    }
  }
  /** Brings a clock to the newest that is held. One that ended is played back first; when none is left the clock goes to its base. */
  function turn(clock: number | undefined) {
    const s = stand(clock), c = clock === undefined ? undefined : clocks[clock];
    for (let i = s.on; i && !dead; i = s.on) {
      const forward = heldOn(clock).includes(i);
      if (aim(i) !== (forward ? i.to : i.from)) { run(i, forward); s.on = i; }
      if (forward || at(i) !== i.from) return;
      if ((s.on = heldOn(clock).at(-1))) continue;
      if (c) { c.head = s.base; c.goal = null; render(head); } else { halt(); render(s.base); rest(); if (!moving) void settleVideos(); }
    }
  }

  function listen(target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions) { target.addEventListener(type, fn, opts); interactionCleanups.push(() => target.removeEventListener(type, fn, opts)); }
  let interactionCleanups: (() => void)[] = [];
  const stopListening = () => { for (const fn of interactionCleanups) fn(); interactionCleanups = []; };

  const isKey = (e: Event): e is KeyboardEvent => e instanceof view.KeyboardEvent && (e.key === " " || e.key === "Enter");
  const idOf = (e: Event) => (e instanceof view.PointerEvent ? e.pointerId : 0), keyOf = (e: KeyboardEvent) => `key ${e.code || e.key}`, byFocus = (f: { by: string }) => f.by === "focus" || f.by.startsWith("key");

  /** How long a finger rests on a part before it holds it, in milliseconds, and since when each one does. */
  const STAYS = 200, fingers = new Map<number, number>();

  function listenAll() {
    stopListening();
    // What ends is heard here first, wherever on the page it happens and whoever stops it later.
    const first = { capture: true };
    for (const type of ["pointerup", "pointercancel"]) listen(view, type, (e) => {
      const by = `pointer ${idOf(e)}`; if (type === "pointerup") for (const f of facts) if (f.by === by) sure(f);
      drop((f) => f.by === by || (type === "pointercancel" && f.by === `over ${idOf(e)}`));
    }, first);
    listen(view, "pointerover", (e) => { const path = e.composedPath(); drop((f) => f.by === `over ${idOf(e)}` && !path.includes(partOf(f.i)!)); }, first);
    // While the Command key is down a Mac tells of no other key that comes up.
    listen(view, "keyup", (e) => { if (e instanceof view.KeyboardEvent) drop((f) => f.by === keyOf(e) || (e.key === "Meta" && f.by.startsWith("key"))); }, first);
    listen(root, "blur", (e) => { drop((f) => byFocus(f) && !inside(f.i, (e as FocusEvent).relatedTarget)); }, first);
    listen(view, "blur", (e) => { if (e.target === view) drop((f) => byFocus(f) || f.by.startsWith("pointer")); });
    // Of parts in each other the outer one hears what begins first, so the inner one is newer and on top.
    const clicks = new Map<HTMLElement, MotionDocInteraction[]>(), used = new Set<EventTarget>();
    for (const i of doc.interactions) {
      const el = partOf(i);
      if (!el) continue;
      if (["hover", "press", "click"].includes(i.trigger) && !el.matches("button")) {
        // They stay until the end: an element that loses its tabindex for a moment loses the focus.
        const give = (name: string, value: string) => { if (!el.hasAttribute(name)) attr(el, name, value); };
        give("tabindex", "0"); if (el !== root && i.trigger !== "hover") give("role", "button");
      }
      if (i.trigger === "press" || i.trigger === "click") used.add(el);
      if (i.trigger === "hover") {
        listen(el, "pointerenter", (e) => take(i, `over ${idOf(e)}`)); listen(el, "pointerleave", (e) => drop((f) => f.i === i && f.by === `over ${idOf(e)}`));
        listen(el, "focusin", (e) => { if (e.target instanceof view.Element && e.target.matches(":focus-visible")) take(i, "focus"); else drop((f) => f.i === i && f.by === "focus"); }, first);
      } else if (i.trigger === "press") {
        // A finger that rests here holds the part: no text is selected and no menu opens. One that moves on at once scrolls the page, one that has stayed does not.
        for (const [prop, value] of [["touch-action", "manipulation"], ["user-select", "none"], ["-webkit-user-select", "none"], ["-webkit-touch-callout", "none"]] as const) put(el, prop, value);
        listen(el, "touchstart", (e) => { const t = e as TouchEvent; if (t.touches.length === t.changedTouches.length) fingers.clear(); for (const f of t.changedTouches) fingers.set(f.identifier, e.timeStamp); }, { passive: true });
        listen(el, "touchmove", (e) => { if (e.cancelable && [...(e as TouchEvent).changedTouches].some((f) => e.timeStamp - (fingers.get(f.identifier) ?? Infinity) > STAYS)) e.preventDefault(); }, { passive: false });
        // Another button, or Control on a Mac, opens a menu that keeps the release to itself.
        listen(el, "pointerdown", (e) => { const p = e as PointerEvent; if (!p.button && !p.ctrlKey) take(i, `pointer ${idOf(e)}`, p.pointerType === "touch"); }, first);
        listen(el, "keydown", (e) => { if (isKey(e) && !e.repeat) take(i, keyOf(e)); }, first);
      } else if (i.trigger === "click") clicks.set(el, [...(clicks.get(el) ?? []), i]);
      else if (i.trigger === "inview" && !reduced) {
        const seen = new view.IntersectionObserver((entries) => { for (const e of entries) if (e.isIntersecting) take(i, "view"); else drop((f) => f.i === i); }, { rootMargin: "-15% 0px" });
        seen.observe(el); interactionCleanups.push(() => seen.disconnect());
      } else if (i.trigger === "scroll" && !reduced) {
        let still = 0;
        interactionCleanups.push(() => clearTimeout(still));
        const follow = () => {
          const box = root.getBoundingClientRect(), height = view.innerHeight;
          manual = false; loop = null; main.on = undefined; main.path = [i.from]; halt(); render(i.from + (i.to - i.from) * clamp((height - box.top) / (height + box.height), 0, 1)); followVideos();
          // Footage that was still seeking on the last scroll event is put right once scrolling stops.
          clearTimeout(still); still = view.setTimeout(() => { if (!moving) void settleVideos(); }, 120);
        };
        listen(view, "scroll", follow, { capture: true, passive: true }); listen(view, "resize", follow); if (!main.on) follow();
      }
    }
    toggles = [...clicks].flatMap(([el, all]) => {
      const mine = all.filter((i) => i.returns), role = el.getAttribute("role") ?? (el.matches("button") ? "button" : ""), name = authored(el, "aria-expanded") !== null ? "aria-expanded" : /^(switch|checkbox)$/.test(role) ? "aria-checked" : role === "button" ? "aria-pressed" : "";
      return mine.length && name ? [{ el, name, mine, was: authored(el, name) }] : [];
    });
    const all = [...clicks.values()].flat().filter((i) => i.clock !== undefined);
    opened = [...new Set(all.flatMap((i) => doc.clocks![i.clock!]!.owns))].flatMap((id) => {
      const el = parts.get(id), letters = [...parts].flatMap(([p, x]) => (p.startsWith(`${id}.`) ? [x] : []));
      return el && authored(el, "inert") === null ? [{ el, letters, from: all.filter((i) => doc.clocks![i.clock!]!.owns.includes(id)) }] : [];
    });
    tell();
    const click = (from: EventTarget | null) => {
      for (let el = from instanceof view.Element ? from : null; el; el = el === root ? null : el.parentElement) {
        const list = el instanceof view.HTMLElement ? clicks.get(el) : undefined;
        if (!list) continue;
        // One on each playhead that this element drives.
        for (const clock of new Set(list.map((i) => i.clock))) {
          const mine = list.filter((i) => i.clock === clock), next = mine.find((i) => i.from === aim(i)), back = mine.find((i) => i.returns && i.to === aim(i));
          if (next) run(next, true); else if (back) run(back, false); else run(mine.find(within) ?? mine[0]!, true);
        }
        return;
      }
    };
    listen(root, "click", (e) => click(e.target));
    listen(root, "keydown", (e) => {
      if (!isKey(e) || !(e.target instanceof view.HTMLElement) || !e.composedPath().some((el) => used.has(el))) return;
      // A button clicks by itself, and goes on doing so while Enter is kept down. Elsewhere Space would scroll the page.
      const button = e.target.matches("button"), mine = clicks.has(e.target);
      if (button ? e.repeat && e.key === "Enter" : mine || e.key === " ") e.preventDefault();
      if (mine && !button && !e.repeat) click(e.target);
    });
  }

  function begin() {
    resetClocks(); halt(); loop = null; manual = false;
    const kept = facts.filter((f) => f.by !== "view"); facts = [];
    const quiet = view.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    reduced = options.reducedMotion === "always" || (options.reducedMotion !== "ignore" && quiet);
    if (!options.interactive) { render(reduced ? doc.stillMs : 0); return; }
    render(reduced ? doc.stillMs : startMs(doc));
    listenAll();
    const load = reduced ? undefined : doc.interactions.find((i) => i.trigger === "load");
    if (load) go(load.to); else rest();
    // What a visitor still holds shows here too, as when they changed how much motion they want.
    for (const f of kept) take(f.i, f.by, !!f.soon);
    if (!moving) { followSound(); void settleVideos(); }
  }

  read();
  begin();
  const query = view.matchMedia?.("(prefers-reduced-motion: reduce)");
  if (query && options.interactive && (options.reducedMotion ?? "auto") === "auto") { query.addEventListener("change", begin); cleanups.push(() => query.removeEventListener("change", begin)); }
  const redraw = () => { if (dead) return; inkCache.clear(); fitCache.clear(); render(head); };
  page.fonts?.addEventListener("loadingdone", redraw); cleanups.push(() => page.fonts?.removeEventListener("loadingdone", redraw));
  const loaded = (e: Event) => {
    if (dead || !(e.target instanceof view.HTMLElement) || e.target.dataset.media === undefined) return;
    render(head);
    if (e.target instanceof view.HTMLVideoElement) { settled.delete(e.target); drawn.delete(e.target); if (options.interactive && !moving && !waits.size) void settleVideos(); }
  };
  for (const type of ["load", "loadedmetadata"]) { root.addEventListener(type, loaded, true); cleanups.push(() => root.removeEventListener(type, loaded, true)); }
  if (options.scaleToFit && stage !== root) {
    // A height that ends inside a pixel would let the colour under the piece show along its lower edge, so the height goes up to the whole pixel.
    const resize = () => { const k = Math.min(1, root.clientWidth / doc.width), down = Math.min(1, Math.ceil(k * doc.height - 0.01) / doc.height); if (k > 0) put(stage, "transform", k === 1 ? "none" : `scale(${k}, ${down})`); };
    const watch = new view.ResizeObserver(resize);
    resize(); watch.observe(root); cleanups.push(() => watch.disconnect());
  }

  return {
    durationMs: doc.durationMs,
    async ready() {
      // A family can have a file for each script, so the browser has to know the words; those a track puts in later too.
      const later = doc.tracks.flatMap((t) => (t.prop === "text" ? t.keys.map((k) => String(k.v)) : [])).join("");
      const fonts = new Map<string, string>(), faces = page.fonts as FontFaceSet | undefined;
      for (const el of parts.values()) if (el.textContent) { const s = getComputedStyle(el), font = `${s.fontStyle} ${s.fontWeight} 16px ${s.fontFamily}`; fonts.set(font, (fonts.get(font) ?? ` ${later}`) + cased(el.textContent, s.textTransform)); }
      await Promise.all([...fonts].map(([font, text]) => faces?.load(font, text).catch(() => { throw new Error(`a font file for ${font} cannot be loaded`); })));
      await faces?.ready;
      if (dead) return;
      await Promise.all(media.map(({ slot, el }) => {
        if (dead) return undefined;
        if (el instanceof view.HTMLImageElement && el.getAttribute("src")) return el.decode().catch(() => { throw new Error(`the picture in slot "${slot}" cannot be loaded`); });
        if (!(el instanceof view.HTMLVideoElement) || !el.getAttribute("src") || el.readyState >= 2) return undefined;
        const bad = () => new Error(`the video in slot "${slot}" cannot be loaded`);
        return waitOn(el, loads, (done, on) => {
          // A video that is being moved has no frame for a while, and "loadeddata" comes only once.
          for (const type of ["loadeddata", "seeked", "canplay"]) on(type, () => { if (el.readyState >= 2) done(); });
          on("error", () => done(bad()));
          if (el.error) done(bad()); else if (el.preload !== "auto") { el.preload = "auto"; el.load(); }
        });
      }));
      if (dead) return;
      redraw();
      if (!moving) await settleVideos().catch((why: unknown) => { if (why !== replaced && why !== removed) throw why; });
    },
    seek(ms, of) {
      if (dead) return Promise.reject(removed);
      manual = true; loop = null; facts = []; resetClocks(); halt();
      const i = of === undefined ? undefined : doc.interactions[of], c = i && clockOf(i), at = i ? clamp(ms, Math.min(i.from, i.to), Math.max(i.from, i.to)) : ms;
      if (c) c.head = at;
      render(c ? restMs(doc) : at); followSound();
      return settleVideos();
    },
    play(range = {}) {
      if (dead || reduced) return;
      manual = true; main.on = undefined; main.path = [restMs(doc)];
      const to = clamp(range.toMs ?? doc.durationMs, 0, doc.durationMs), from = clamp(range.fromMs ?? (head >= to ? 0 : head), 0, doc.durationMs);
      loop = range.loop ? { from: clamp(range.fromMs ?? 0, 0, doc.durationMs), to } : null;
      if (from !== head) render(from);
      go(to);
    },
    pause() { manual = true; loop = null; main.on = undefined; halt(); followSound(); void settleVideos(); },
    currentMs: () => head,
    playing: () => moving,
    setSpeed(next) { speed = clamp(next, 0.05, 16); },
    setMuted(next) { muted = next; followSound(); },
    only(ids) {
      chosen = ids ? new Set(ids) : null;
      put(stage, "visibility", chosen ? "hidden" : "inherit");
      render(head);
    },
    fitScales: () => Object.fromEntries([...fitCache].map(([part, f]) => [part, f.scale])),
    refresh() {
      const had = parts; read(); fitCache.clear();
      if (options.interactive) listenAll();
      // A part that is gone, or another in its place, is held no more. Whether the other one is in view is told anew.
      drop((f) => !partOf(f.i) || (f.by !== "view" && f.i.part !== undefined && had.get(f.i.part) !== partOf(f.i)) || (byFocus(f) && !inside(f.i, (root.getRootNode() as Document).activeElement)));
      render(head); if (!moving) void settleVideos();
    },
    destroy() {
      dead = true; drop(() => true); dropWaits(removed); for (const stop of [...loads]) stop(); clocks = []; halt(); stopListening();
      for (const fn of cleanups) fn();
      toggles = opened = []; for (const [el, was] of given) for (const [name, value] of Object.entries(was)) if (value === null) el.removeAttribute(name); else el.setAttribute(name, value);
      for (const m of media) if (m.el instanceof view.HTMLMediaElement) m.el.pause();
      for (const [el, text] of originalText) if (el.isConnected && el.textContent !== text) el.textContent = text;
      // The last one first, as two names can stand for one property.
      for (const [el, { bare, props }] of saved) { for (const [prop, was] of Object.entries(props).reverse()) el.style.setProperty(prop, ...was); if (bare && !el.style.length) el.removeAttribute("style"); }
    },
  };

  function followSound() { const sound = audio(); if (sound && (muted || !moving) && !sound.paused) sound.pause(); if (sound && !muted && moving) followVideos(); }
}
