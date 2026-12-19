import { CLIP_LIMITS, CLIP_MIN_SEGMENT_S, RecipeOpSchema, type EditingTacticItem, type RecipeItem, type RecipeOp, type RecipePlan } from "@stash/schema";

type Mapper = (v: unknown) => RecipeOp | string;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null);
const asBool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : null);
const word = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

const seconds = (op: "set_duration" | "fit_total", hi: number): Mapper => (v) => {
  const n = asNum(v);
  if (n === null || n <= 0) return "needs a positive number of seconds";
  return { op, seconds: clamp(n, op === "set_duration" ? CLIP_MIN_SEGMENT_S : 1, hi) };
};
const ms = (inner: Mapper): Mapper => (v) => { const n = asNum(v); return n === null ? "needs a number of milliseconds" : inner(n / 1000); };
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
  return n === null ? "needs a frame rate" : { op: "set_fps", fps: ([24, 25, 30] as const).reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a)) };
};
const muted = (invert: boolean): Mapper => (v) => { const b = asBool(v); return b === null ? "needs true or false" : { op: "set_muted", muted: invert ? !b : b }; };
const background: Mapper = (v) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? { op: "set_background", hex: v.trim() } : "needs a #RRGGBB colour");
const caption: Mapper = (v) => (v === true || v === "true" ? { op: "add_caption", text: "Your caption", position: "bottom" } : typeof v === "string" && v.trim() ? { op: "add_caption", text: v.trim().slice(0, 120), position: "bottom" } : "needs true or a caption text");

const mapAliases = <T>(groups: [readonly string[], T][]): Record<string, T> => {
  const out: Record<string, T> = {};
  for (const [ks, val] of groups) for (const k of ks) out[k] = val;
  return out;
};

const dur = seconds("set_duration", 10);
const total = seconds("fit_total", CLIP_LIMITS.maxDurationS);
const KEYS: Record<string, Mapper> = mapAliases([
  [["duration", "durations", "seconds", "clipduration", "shotlength", "shotduration", "holds", "hold"], dur],
  [["durationms"], ms(dur)],
  [["totalduration", "totals", "targetduration", "targets", "targetlength", "runtime", "length"], total],
  [["transition", "crossfade", "fade"], transition],
  [["fit", "scale"], fit],
  [["fps", "framerate"], fps],
  [["muted", "mute"], muted(false)],
  [["audio", "sound"], muted(true)],
  [["background", "bg", "backgroundcolor"], background],
  [["caption", "captions", "subtitles"], caption],
]);

const UNSUPPORTED: Record<string, string> = mapAliases([
  [["speed"], "speed changes"], [["speedramp", "ramp"], "speed ramps"], [["reverse"], "reverse playback"],
  [["lut", "grade"], "LUTs and grading"], [["audioleadframes", "audiolead"], "J and L cuts (audio lead)"],
  [["audiolag"], "J and L cuts"], [["thresholddb", "silence"], "silence removal"], [["zoom", "kenburns"], "zooms"],
]);

const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const TOOLS: Record<string, RecipeOp> = mapAliases([
  [["crossfade", "fade", "dissolve"], { op: "set_transition", transition: "fade" }],
  [["cut", "hardcut"], { op: "set_transition", transition: "cut" }],
]);

function mapParam(key: string, value: unknown): RecipeOp | string {
  const k = norm(key);
  const m = Object.hasOwn(KEYS, k) ? KEYS[k] : undefined;
  if (m) {
    const r = m(value);
    if (typeof r === "string") return `${key}: ${r}`;
    const parsed = RecipeOpSchema.safeParse(r);
    return parsed.success ? parsed.data : `${key}: value out of range`;
  }
  return Object.hasOwn(UNSUPPORTED, k) ? `${key}: the clip editor has no ${UNSUPPORTED[k]} yet` : `${key}: not a clip setting`;
}

export function planRecipe(item: RecipeItem | EditingTacticItem, stepIndexes?: readonly number[]): RecipePlan {
  const plan: RecipePlan = { applied: [], skipped: [] };
  const want = (i: number) => !stepIndexes || stepIndexes.includes(i);
  const push = (step: number, r: RecipeOp | string) => (typeof r === "string" ? plan.skipped.push({ step, reason: r.slice(0, 200) }) : plan.applied.push({ step, op: r }));
  if (item.kind === "recipe") {
    item.payload.steps.forEach((s, i) => {
      if (!want(i)) return;
      const step = i + 1, before = plan.applied.length;
      const tool = s.tool && Object.hasOwn(TOOLS, norm(s.tool)) ? TOOLS[norm(s.tool)] : undefined;
      if (tool) plan.applied.push({ step, op: tool });
      const entries = Object.entries(s.params ?? {}).slice(0, 20);
      for (const [k, v] of entries) push(step, mapParam(k, v));
      if (plan.applied.length === before && entries.length === 0) plan.skipped.push({ step, reason: "no structured settings (its text is shown, never applied)" });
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
