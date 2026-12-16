/**
 * Recipe or editing tactic → a plan of clip operations. Only structured fields are read: a step's `tool` name, its
 * `params` keys with number, boolean or enum-like string values, and a tactic's `params[].default`. Titles, bodies and
 * other text are never parsed, so recipe text cannot become an operation. Every value is clamped by RecipeOpSchema.
 */
import { CLIP_LIMITS, CLIP_MIN_SEGMENT_S, RecipeOpSchema, type EditingTacticItem, type RecipeItem, type RecipeOp, type RecipePlan } from "@stash/schema";

type Value = unknown;
type Mapper = (v: Value) => RecipeOp | string;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const asNum = (v: Value): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null);
const asBool = (v: Value): boolean | null => (typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : null);
const word = (v: Value) => (typeof v === "string" ? v.trim().toLowerCase() : "");

const seconds = (op: "set_duration" | "fit_total", hi: number): Mapper => (v) => {
  const n = asNum(v);
  if (n === null || n <= 0) return "needs a positive number of seconds";
  return op === "set_duration" ? { op, seconds: clamp(n, CLIP_MIN_SEGMENT_S, hi) } : { op, seconds: clamp(n, 1, hi) };
};
const ms = (inner: Mapper): Mapper => (v) => {
  const n = asNum(v);
  return n === null ? "needs a number of milliseconds" : inner(n / 1000);
};

const transition: Mapper = (v) => {
  const b = asBool(v);
  if (b !== null) return { op: "set_transition", transition: b ? "fade" : "cut" };
  const w = word(v);
  if (["fade", "crossfade", "cross-fade", "dissolve", "xfade"].includes(w)) return { op: "set_transition", transition: "fade" };
  if (["cut", "hard", "hard-cut", "none"].includes(w)) return { op: "set_transition", transition: "cut" };
  return "transition must be cut or fade";
};
const fit: Mapper = (v) => {
  const w = word(v);
  if (["cover", "fill", "crop"].includes(w)) return { op: "set_fit", fit: "cover" };
  if (["contain", "fit", "letterbox", "pillarbox"].includes(w)) return { op: "set_fit", fit: "contain" };
  return "fit must be cover or contain";
};
const fps: Mapper = (v) => {
  const n = asNum(v);
  if (n === null) return "needs a frame rate";
  const snapped = ([24, 25, 30] as const).reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));
  return { op: "set_fps", fps: snapped };
};
const muted = (invert: boolean): Mapper => (v) => {
  const b = asBool(v);
  return b === null ? "needs true or false" : { op: "set_muted", muted: invert ? !b : b };
};
const background: Mapper = (v) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? { op: "set_background", hex: v.trim() } : "needs a #RRGGBB colour");

/** A caption setting adds a bottom caption: `true` gives a placeholder to edit; a string is shown as typed (data, never run). */
const caption: Mapper = (v) => {
  if (v === true || v === "true") return { op: "add_caption", text: "Your caption", position: "bottom" };
  if (typeof v === "string" && v.trim()) return { op: "add_caption", text: v.trim().slice(0, 120), position: "bottom" };
  return "needs true or a caption text";
};

/** Normalised param key (lower case, no separators) → mapper. Anything else is skipped with a reason. */
const KEYS: Record<string, Mapper> = {
  duration: seconds("set_duration", 10),
  durations: seconds("set_duration", 10),
  seconds: seconds("set_duration", 10),
  clipduration: seconds("set_duration", 10),
  shotlength: seconds("set_duration", 10),
  shotduration: seconds("set_duration", 10),
  holds: seconds("set_duration", 10),
  hold: seconds("set_duration", 10),
  durationms: ms(seconds("set_duration", 10)),
  totalduration: seconds("fit_total", CLIP_LIMITS.maxDurationS),
  totals: seconds("fit_total", CLIP_LIMITS.maxDurationS),
  targetduration: seconds("fit_total", CLIP_LIMITS.maxDurationS),
  targets: seconds("fit_total", CLIP_LIMITS.maxDurationS),
  targetlength: seconds("fit_total", CLIP_LIMITS.maxDurationS),
  runtime: seconds("fit_total", CLIP_LIMITS.maxDurationS),
  length: seconds("fit_total", CLIP_LIMITS.maxDurationS),
  transition: transition,
  crossfade: transition,
  fade: transition,
  fit: fit,
  scale: fit,
  fps: fps,
  framerate: fps,
  muted: muted(false),
  mute: muted(false),
  audio: muted(true),
  sound: muted(true),
  background: background,
  bg: background,
  backgroundcolor: background,
  caption: caption,
  captions: caption,
  subtitles: caption,
};

const UNSUPPORTED: Record<string, string> = {
  speed: "speed changes",
  speedramp: "speed ramps",
  ramp: "speed ramps",
  reverse: "reverse playback",
  lut: "LUTs and grading",
  grade: "LUTs and grading",
  audioleadframes: "J and L cuts (audio lead)",
  audiolead: "J and L cuts (audio lead)",
  audiolag: "J and L cuts",
  thresholddb: "silence removal",
  silence: "silence removal",
  zoom: "zooms",
  kenburns: "zooms",
};

const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const TOOLS: Record<string, RecipeOp> = {
  crossfade: { op: "set_transition", transition: "fade" },
  fade: { op: "set_transition", transition: "fade" },
  dissolve: { op: "set_transition", transition: "fade" },
  cut: { op: "set_transition", transition: "cut" },
  hardcut: { op: "set_transition", transition: "cut" },
};

function mapParam(key: string, value: Value): RecipeOp | string {
  const k = norm(key);
  // Own keys only: "constructor" and friends are not settings (audit 2026-12-15).
  const m = Object.hasOwn(KEYS, k) ? KEYS[k] : undefined;
  if (m) {
    const r = m(value);
    if (typeof r === "string") return `${key}: ${r}`;
    const parsed = RecipeOpSchema.safeParse(r);
    return parsed.success ? parsed.data : `${key}: value out of range`;
  }
  return Object.hasOwn(UNSUPPORTED, k) ? `${key}: the clip editor has no ${UNSUPPORTED[k]} yet` : `${key}: not a clip setting`;
}

/** 1-based step numbers in the plan; `stepIndexes` are 0-based positions in steps (recipe) or params (tactic). */
export function planRecipe(item: RecipeItem | EditingTacticItem, stepIndexes?: readonly number[]): RecipePlan {
  const plan: RecipePlan = { applied: [], skipped: [] };
  const want = (i: number) => !stepIndexes || stepIndexes.includes(i);
  const push = (step: number, r: RecipeOp | string) => (typeof r === "string" ? plan.skipped.push({ step, reason: r.slice(0, 200) }) : plan.applied.push({ step, op: r }));

  if (item.kind === "recipe") {
    item.payload.steps.forEach((s, i) => {
      if (!want(i)) return;
      const step = i + 1;
      const before = plan.applied.length;
      const tool = s.tool && Object.hasOwn(TOOLS, norm(s.tool)) ? TOOLS[norm(s.tool)] : undefined;
      if (tool) plan.applied.push({ step, op: tool });
      const entries = Object.entries(s.params ?? {}).slice(0, 20);
      for (const [k, v] of entries) push(step, mapParam(k, v));
      if (plan.applied.length === before && entries.length === 0) {
        plan.skipped.push({ step, reason: "no structured settings (its text is shown, never applied)" });
      }
    });
  } else {
    item.payload.params.forEach((p, i) => {
      if (!want(i)) return;
      if (p.default === null) return void plan.skipped.push({ step: i + 1, reason: `${p.name}: no default value` });
      push(i + 1, mapParam(p.name, p.default));
    });
  }
  return plan;
}
