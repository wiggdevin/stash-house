/**
 * The Motion Studio spec: a component described as data, played by our own runtime as a pure function of time.
 * A model writes this document, so every refusal says how to fix it. Defaults are documented, not filled in: a parsed
 * spec is the same JSON as its input. Rules that need the markup live in `@stash/maker/motion-studio` (validate).
 */
import { z } from "zod";
import { MediaRefSchema } from "./primitives";

export const MOTION_STUDIO_LIMITS = {
  maxBytes: 524_288, maxHtmlChars: 200_000, minSide: 16, maxSide: 4096, minDurationMs: 100, maxDurationMs: 120_000,
  maxParts: 1500, maxTracks: 3000, maxKeys: 400, maxSlots: 200, maxTextChars: 4000, maxScenes: 60, maxMarkers: 200,
  maxInteractions: 60, maxOwns: 64, maxTokens: 40, maxFontFiles: 12, maxShadows: 3, maxMembers: 400, maxStretched: 200, maxEmpty: 60,
} as const;
const L = MOTION_STUDIO_LIMITS;

/** Size of the document as it is stored and sent (UTF-8 JSON). */
export function motionStudioBytes(value: unknown): number {
  const text = JSON.stringify(value) ?? "";
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c < 0xdc00) { bytes += 4; i++; } else bytes += 3;
  }
  return bytes;
}

// Ids

const reserved = (id: string) => id in {} || id === "prototype";
/** A model that writes a quoted name inside a quoted name cannot see it in a message that quotes the name once more. */
const nameError = (rule: string) => (issue: { input?: unknown }) => (/["'`\\]/.test(String(issue.input)) ? `this name has quote marks or backslashes inside it; send the bare name, such as card-1. ${rule}` : rule);
const idRule = (what: string) => z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, { error: nameError(`${what} starts with a letter and uses up to 64 letters, digits, - or _`) }).refine((s) => !reserved(s), `this ${what} is reserved; pick another`);
export const MotionStudioIdSchema = idRule("id");
/** A part, or one generated letter or word of a split part: `headline` or `headline.3` (counted from 0). */
export const MotionStudioPartRefSchema = z.string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}(\.(?:0|[1-9]\d{0,2}))?$/, { error: nameError("a part is a data-part name, or name.index for one letter or word of a split part") })
  .refine((s) => !reserved(s), "this part name is reserved; pick another");

// Values

const time = z.number().min(0).max(L.maxDurationMs);
const px = z.number().min(-16384).max(16384);
const size = z.number().min(0).max(16384);
const fraction = z.number().min(0).max(1);
const COLOR = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|transparent|rgba?\(\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?\s*(?:,\s*(?:0|1|0?\.\d+|1\.0+)\s*)?\))$/i;
export const MotionStudioColorLiteralSchema = z.string().regex(COLOR, "use a hex colour, rgb(), rgba() or transparent");
/** A brand token by name: `{ "token": "accent" }`. The style or track it sits in decides whether it is a colour or a font. */
export const MotionStudioTokenSchema = z.strictObject({ token: MotionStudioIdSchema });
export const MotionStudioColorSchema = z.union([MotionStudioColorLiteralSchema, MotionStudioTokenSchema], "use a hex colour, rgb(), rgba(), transparent, or a brand token such as {\"token\":\"accent\"}");
export type MotionStudioToken = z.infer<typeof MotionStudioTokenSchema>;
export type MotionStudioColor = z.infer<typeof MotionStudioColorSchema>;

/** One family of a font stack. The stack is cut at its commas first, so that no text can make the check slow. */
const FAMILY = /^(?:[A-Za-z0-9 _-]+|"[A-Za-z0-9 _-]+"|'[A-Za-z0-9 _-]+')$/;
export const MotionStudioFontStackSchema = z.string().min(1).max(200)
  .refine((s) => s.split(",").every((family) => FAMILY.test(family.trim())), "a font stack is family names separated by commas, for example Georgia, serif");
const FontSchema = z.union([MotionStudioFontStackSchema, MotionStudioTokenSchema], "use a font stack such as Georgia, serif or a brand token such as {\"token\":\"display\"}");
const LengthSchema = z.union([px, z.string().regex(/^-?\d{1,4}(?:\.\d+)?%$/)], "use a number of pixels or a percentage such as \"50%\"");
const SizeSchema = z.union([size, z.string().regex(/^\d{1,4}(?:\.\d+)?%$/)], "use a number of pixels or a percentage such as \"100%\"");
const ShadowSchema = z.strictObject({ x: px, y: px, blur: size, spread: px.optional(), color: MotionStudioColorSchema, inset: z.boolean().optional() });

/** The look of one part at rest. Lengths are pixels of the stage. A part is `position: relative` unless it says `absolute`. */
export const MotionStudioStyleSchema = z.strictObject({
  position: z.enum(["relative", "absolute"]), left: LengthSchema, top: LengthSchema, right: LengthSchema, bottom: LengthSchema, zIndex: z.number().int().min(-9999).max(9999),
  width: SizeSchema, height: SizeSchema, minWidth: SizeSchema, minHeight: SizeSchema, maxWidth: SizeSchema, maxHeight: SizeSchema, aspectRatio: z.number().min(0.01).max(100),
  display: z.enum(["block", "inline-block", "inline", "flex", "inline-flex", "grid"]),
  flexDirection: z.enum(["row", "row-reverse", "column", "column-reverse"]), flexWrap: z.enum(["nowrap", "wrap"]), flexGrow: z.number().min(0).max(100), flexShrink: z.number().min(0).max(100),
  alignItems: z.enum(["stretch", "flex-start", "center", "flex-end", "baseline"]), alignSelf: z.enum(["auto", "stretch", "flex-start", "center", "flex-end", "baseline"]),
  justifyContent: z.enum(["flex-start", "center", "flex-end", "space-between", "space-around", "space-evenly"]),
  gap: size, rowGap: size, columnGap: size, gridColumns: z.number().int().min(1).max(24), gridColumnSpan: z.number().int().min(1).max(24),
  margin: px, marginTop: px, marginRight: px, marginBottom: px, marginLeft: px, padding: size, paddingTop: size, paddingRight: size, paddingBottom: size, paddingLeft: size,
  overflow: z.enum(["visible", "hidden"]),
  fontFamily: FontSchema, fontSize: z.number().min(1).max(4096), fontWeight: z.number().int().min(1).max(1000), fontStyle: z.enum(["normal", "italic"]),
  lineHeight: z.number().min(0).max(10, "lineHeight is a multiple of the font size, such as 1.2, not pixels; it may be 10 at most"), letterSpacing: z.number().min(-200).max(500), textAlign: z.enum(["left", "center", "right"]), textTransform: z.enum(["none", "uppercase", "lowercase", "capitalize"]),
  textDecoration: z.enum(["none", "underline", "line-through"]), fontVariantNumeric: z.enum(["normal", "tabular-nums"]),
  /** Where fitted text sits in its box, top to bottom. Default `center`. */
  textVerticalAlign: z.enum(["top", "center", "bottom"]),
  color: MotionStudioColorSchema, background: MotionStudioColorSchema,
  borderWidth: size, borderTopWidth: size, borderRightWidth: size, borderBottomWidth: size, borderLeftWidth: size, borderStyle: z.enum(["none", "solid", "dashed", "dotted"]), borderColor: MotionStudioColorSchema,
  radius: z.union([size, z.string().regex(/^\d{1,3}(?:\.\d+)?%$/), z.tuple([size, size, size, size])], "use pixels, a percentage such as \"50%\", or [top-left, top-right, bottom-right, bottom-left]"),
  shadows: z.array(ShadowSchema).max(L.maxShadows, `at most ${L.maxShadows} shadows; more are used to draw pictures, which is not allowed`), textShadow: z.strictObject({ x: px, y: px, blur: size, color: MotionStudioColorSchema }),
  opacity: fraction, blur: z.number().min(0).max(500), backdropBlur: z.number().min(0).max(200),
  mixBlendMode: z.enum(["normal", "multiply", "screen", "overlay", "darken", "lighten", "difference", "exclusion", "color-dodge", "color-burn", "hard-light", "soft-light"]),
  isolation: z.enum(["auto", "isolate"]), cursor: z.enum(["default", "pointer"]), pointerEvents: z.enum(["auto", "none"]),
  /** Transform at rest. A track on the same property replaces it. The order is always translate, rotate X, Y, Z, skew X, Y, scale. */
  x: px, y: px, z: px, scale: z.number().min(-100).max(100), scaleX: z.number().min(-100).max(100), scaleY: z.number().min(-100).max(100),
  rotate: z.number().min(-36000).max(36000), rotateX: z.number().min(-36000).max(36000), rotateY: z.number().min(-36000).max(36000), skewX: z.number().min(-89).max(89), skewY: z.number().min(-89).max(89),
  /** `perspective` is the camera distance for the children of this part; `transformPerspective` is for the part itself. 0 is none. */
  perspective: size, transformPerspective: size,
  /** Transform and perspective origin, in percent of the part. Default 50. */
  originX: z.number().min(-1000).max(1000), originY: z.number().min(-1000).max(1000), perspectiveOriginX: z.number().min(-1000).max(1000), perspectiveOriginY: z.number().min(-1000).max(1000),
  preserve3d: z.boolean(), backfaceVisibility: z.enum(["visible", "hidden"]),
  /** Rectangular clip inset in percent of the part's box (0 to 100). Compiles to CSS clip-path: inset(T% R% B% L%). */
  clipTop: z.number().min(0).max(100), clipRight: z.number().min(0).max(100), clipBottom: z.number().min(0).max(100), clipLeft: z.number().min(0).max(100),
}).partial();
export type MotionStudioStyle = z.infer<typeof MotionStudioStyleSchema>;

/**
 * What new copy does to a text part. Every part that shows text declares one; all three need a numeric width and height.
 * `stretch`: the part's box is x, y, width and height, measured from the top left of its parent part (or the stage), and
 * the ink of the text fills it exactly. `slant` leans the text to the right, in degrees, after the stretch.
 * `shrink`: one line, scaled down only as far as needed to stay inside the box.
 * `wrap`: text wraps at the box width, and is scaled down only when the lines do not fit the height.
 */
export const MotionStudioFitSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("stretch"), slant: z.number().min(-60).max(60).optional() }),
  z.strictObject({ mode: z.literal("shrink") }),
  z.strictObject({ mode: z.literal("wrap") }),
], "fit needs a mode: stretch, shrink or wrap");
export type MotionStudioFit = z.infer<typeof MotionStudioFitSchema>;

/**
 * Splits the text of a part into generated members `part.0`, `part.1`, … (spaces are not counted). The part name is also
 * the group name, so `{"group":"headline"}` staggers the letters of whatever copy the part holds.
 */
export const MotionStudioSplitSchema = z.strictObject({ by: z.enum(["characters", "words"]) });
export type MotionStudioSplit = z.infer<typeof MotionStudioSplitSchema>;

// Tracks

export const MOTION_STUDIO_COLOR_PROPS = ["color", "background", "borderColor"] as const;
const ranges = {
  x: [-16384, 16384], y: [-16384, 16384], z: [-16384, 16384], scale: [-100, 100], scaleX: [-100, 100], scaleY: [-100, 100],
  rotate: [-36000, 36000], rotateX: [-36000, 36000], rotateY: [-36000, 36000], skewX: [-89, 89], skewY: [-89, 89],
  perspective: [0, 16384], transformPerspective: [0, 16384], opacity: [0, 1], blur: [0, 500], width: [0, 16384], height: [0, 16384], radius: [0, 16384], order: [-9999, 9999],
  clipTop: [0, 100], clipRight: [0, 100], clipBottom: [0, 100], clipLeft: [0, 100],
} as const satisfies Record<string, readonly [number, number]>;
export const MOTION_STUDIO_NUMBER_PROPS = Object.keys(ranges) as (keyof typeof ranges)[];
/** `order` is the stacking order (z-index, whole steps). `text` swaps the words at each key. Both always hold between keys. */
export const MotionStudioPropSchema = z.enum([...MOTION_STUDIO_NUMBER_PROPS, ...MOTION_STUDIO_COLOR_PROPS, "text"]);
export type MotionStudioProp = z.infer<typeof MotionStudioPropSchema>;
export const isMotionStudioColorProp = (prop: string): boolean => (MOTION_STUDIO_COLOR_PROPS as readonly string[]).includes(prop);

export const MOTION_STUDIO_EASES = ["linear", "ease", "ease-in", "ease-out", "ease-in-out", "hold"] as const;
/**
 * How the value travels INTO a key from the key before it. A curve is [x1, y1, x2, y2]. A spring is a real damped
 * oscillator that settles exactly on the key: bounce 0 does not overshoot, 0.9 rings for a long time.
 */
export const MotionStudioEaseSchema = z.union([
  z.enum(MOTION_STUDIO_EASES),
  z.tuple([z.number().min(0).max(1), z.number().min(-5).max(5), z.number().min(0).max(1), z.number().min(-5).max(5)]),
  z.strictObject({ spring: z.strictObject({ bounce: z.number().min(0).max(0.9) }) }),
], "ease is linear, ease, ease-in, ease-out, ease-in-out, hold, [x1,y1,x2,y2] with x from 0 to 1, or {\"spring\":{\"bounce\":0.3}}");
export type MotionStudioEase = z.infer<typeof MotionStudioEaseSchema>;

export const MotionStudioKeySchema = z.strictObject({ t: time, v: z.union([z.number(), z.string().max(500), MotionStudioTokenSchema]), ease: MotionStudioEaseSchema.optional() });
export type MotionStudioKey = z.infer<typeof MotionStudioKeySchema>;
export const MotionStudioStaggerSchema = z.strictObject({ eachMs: z.number().min(0).max(10_000), from: z.enum(["first", "last", "center"]).optional() });
export type MotionStudioStagger = z.infer<typeof MotionStudioStaggerSchema>;
/** `edited` marks a move a person or a scoped edit has changed since it was measured, so its error no longer applies. */
export const MotionStudioSourceSchema = z.strictObject({
  status: z.enum(["measured", "fitted", "estimated"]), method: z.string().min(1).max(200).optional(),
  error: z.strictObject({ value: z.number().min(0), unit: z.enum(["px", "ms", "deg", "percent"]) }).optional(), edited: z.boolean().optional(),
}).superRefine((s, ctx) => {
  if (s.status !== "estimated" && (!s.method || !s.error)) ctx.addIssue({ code: "custom", message: `a ${s.status} track needs method and error; if you cannot give them, use status estimated` });
});
export type MotionStudioSource = z.infer<typeof MotionStudioSourceSchema>;
/** `except` lists members that have their own track: their share of the group was split off by an edit. */
export const MotionStudioTargetSchema = z.union([
  z.strictObject({ part: MotionStudioPartRefSchema }), z.strictObject({ group: MotionStudioIdSchema, except: z.array(MotionStudioPartRefSchema).max(L.maxMembers).optional() }),
], "target is {\"part\":\"name\"} or {\"group\":\"name\"}");
export type MotionStudioTarget = z.infer<typeof MotionStudioTargetSchema>;

/** Several tracks may drive one property of one part if their key times do not overlap; the latest one to start wins. */
export const MotionStudioTrackSchema = z.strictObject({
  id: MotionStudioIdSchema, target: MotionStudioTargetSchema, prop: MotionStudioPropSchema,
  keys: z.array(MotionStudioKeySchema).min(1).max(L.maxKeys, `at most ${L.maxKeys} keys per track; use one eased key per move instead of one per frame`),
  stagger: MotionStudioStaggerSchema.optional(), source: MotionStudioSourceSchema,
}).superRefine((k, ctx) => {
  if (k.stagger && !("group" in k.target)) ctx.addIssue({ code: "custom", path: ["stagger"], message: "stagger needs a group target; for one part, move its key times instead" });
  const range = (ranges as Partial<Record<string, readonly [number, number]>>)[k.prop];
  k.keys.forEach((key, i) => {
    const at = ["keys", i, "v"];
    if (i > 0 && key.t <= k.keys[i - 1]!.t) ctx.addIssue({ code: "custom", path: ["keys", i, "t"], message: `key times must go up: ${key.t} comes after ${k.keys[i - 1]!.t}` });
    if (range) {
      if (typeof key.v !== "number") ctx.addIssue({ code: "custom", path: at, message: `${k.prop} takes a number` });
      else if (key.v < range[0] || key.v > range[1]) ctx.addIssue({ code: "custom", path: at, message: `${k.prop} must be between ${range[0]} and ${range[1]}` });
    } else if (k.prop === "text") {
      if (typeof key.v !== "string") ctx.addIssue({ code: "custom", path: at, message: "text takes a string" });
    } else if (typeof key.v === "number" || (typeof key.v === "string" && !COLOR.test(key.v))) ctx.addIssue({ code: "custom", path: at, message: `${k.prop} takes a hex colour, rgb(), rgba(), transparent or a brand token` });
  });
});
export type MotionStudioTrack = z.infer<typeof MotionStudioTrackSchema>;

// Slots, brand and scenes

export const MotionStudioRegionSchema = z.strictObject({ x: fraction, y: fraction, width: z.number().min(0.001).max(1), height: z.number().min(0.001).max(1) })
  .refine((r) => r.x + r.width <= 1.0001 && r.y + r.height <= 1.0001, "a region is given as fractions of the picture and must stay inside it");
export type MotionStudioRegion = z.infer<typeof MotionStudioRegionSchema>;
const UserProvenanceSchema = z.strictObject({ from: z.literal("user") });
/**
 * Where the pixels come from. `reference` means they were cropped from the reference clip, so they are reused, not
 * recreated. `cutout` takes away the one flat colour around an icon or a symbol, so it can sit on another surface.
 */
export const MotionStudioProvenanceSchema = z.discriminatedUnion("from", [
  UserProvenanceSchema, z.strictObject({ from: z.literal("reference"), frameMs: z.number().min(0), endMs: z.number().min(0).optional(), region: MotionStudioRegionSchema, cutout: z.boolean().optional() }),
], "provenance is {\"from\":\"user\"} or {\"from\":\"reference\",\"frameMs\":0,\"region\":{…}}");
export type MotionStudioProvenance = z.infer<typeof MotionStudioProvenanceSchema>;
/** `media: null` is a slot still waiting for its file. It shows nothing. */
const picture = {
  id: MotionStudioIdSchema, label: z.string().max(80).optional(), media: MediaRefSchema.nullable(), alt: z.string().max(500), provenance: MotionStudioProvenanceSchema,
  /** How the picture, or its crop, fills the part. Default `cover`. */
  fit: z.enum(["cover", "contain", "fill"]).optional(), crop: MotionStudioRegionSchema.optional(),
  /** Parts of any kind (words, a logo, a badge, a button) that can already be seen in the pixels cut from the reference. They, and what is inside them, stay hidden until the slot holds other media. */
  alreadyShows: z.array(MotionStudioIdSchema).min(1).max(L.maxParts).optional(),
};
export const MotionStudioSlotSchema = z.discriminatedUnion("kind", [
  /** Text may contain `{brand.name}`. */
  z.strictObject({ id: MotionStudioIdSchema, kind: z.literal("text"), label: z.string().max(80).optional(), value: z.string().max(L.maxTextChars) }),
  z.strictObject({ ...picture, kind: z.literal("image") }),
  /** Footage in step with the playhead: at `startMs` it shows `inMs`. It stops on `outMs`, or goes back to `inMs` with `loop`. */
  z.strictObject({ ...picture, kind: z.literal("video"), startMs: time.optional(), inMs: z.number().min(0).optional(), outMs: z.number().min(0).optional(), rate: z.number().min(0.1).max(10).optional(), loop: z.boolean().optional() }),
  /** Sound, supplied by the user only. Always starts muted; browsers allow sound only after the visitor acts. */
  z.strictObject({ id: MotionStudioIdSchema, kind: z.literal("audio"), label: z.string().max(80).optional(), media: MediaRefSchema.nullable(), provenance: UserProvenanceSchema, startMs: time.optional(), inMs: z.number().min(0).optional(), volume: fraction.optional() }),
], "slot kind is text, image, video or audio");
export type MotionStudioSlot = z.infer<typeof MotionStudioSlotSchema>;

export const MotionStudioBrandColorSchema = z.strictObject({ value: MotionStudioColorLiteralSchema, role: z.string().max(80).optional() });
export const MotionStudioBrandFontSchema = z.strictObject({
  /** The family asked for. Only `files`, fonts the piece can carry and generic names are ever drawn. */
  stack: MotionStudioFontStackSchema, role: z.string().max(80).optional(),
  files: z.array(z.strictObject({ media: MediaRefSchema, weight: z.union([z.number().int().min(1).max(1000), z.tuple([z.number().int().min(1).max(1000), z.number().int().min(1).max(1000)])]), style: z.enum(["normal", "italic"]) })).max(L.maxFontFiles).optional(),
});
export type MotionStudioBrandFont = z.infer<typeof MotionStudioBrandFontSchema>;
export const MotionStudioBrandSchema = z.strictObject({
  /** Shown wherever text contains `{brand.name}`. */
  name: z.string().min(1).max(120),
  colors: z.record(MotionStudioIdSchema, MotionStudioBrandColorSchema), fonts: z.record(MotionStudioIdSchema, MotionStudioBrandFontSchema),
  /** The image or text slot that holds the logo. */
  logo: MotionStudioIdSchema.optional(),
}).superRefine((b, ctx) => { if (Object.keys(b.colors).length > L.maxTokens || Object.keys(b.fonts).length > L.maxTokens) ctx.addIssue({ code: "custom", message: `at most ${L.maxTokens} tokens of each kind` }); });
export type MotionStudioBrand = z.infer<typeof MotionStudioBrandSchema>;

/**
 * A named time range on the one playhead. Its parts (and everything inside them) show from `startMs` up to, not
 * including, `endMs`; a scene that ends with the piece also shows on the last frame. Scenes that overlap are a
 * transition. Parts in no scene always show.
 */
export const MotionStudioSceneSchema = z.strictObject({ id: MotionStudioIdSchema, name: z.string().min(1).max(80), startMs: time, endMs: time, parts: z.array(MotionStudioIdSchema).min(1).max(200) })
  .refine((s) => s.endMs > s.startMs, "a scene must end after it starts");
export type MotionStudioScene = z.infer<typeof MotionStudioSceneSchema>;

// Markers, interactions and report

export const MotionStudioMarkerSchema = z.strictObject({ id: MotionStudioIdSchema, t: time, label: z.string().min(1).max(80) });
export type MotionStudioMarker = z.infer<typeof MotionStudioMarkerSchema>;
export const MOTION_STUDIO_TRIGGERS = ["load", "loop", "hover", "press", "click", "inview", "scroll"] as const;
/**
 * Moves the playhead between two markers. `part` is what the visitor acts on; without it, the whole component (always so for load, loop and scroll).
 * `returns` sends the playhead back to `from` when the act ends (leave, release, second click, out of view). It is on
 * by default for hover, press and click, off for inview. `scroll` ties the playhead to the scroll position.
 * With no interactions at all the piece plays once on load.
 * `owns` names parts that the interaction moves on a time of their own, so their state does not replace another's.
 */
export const MotionStudioInteractionSchema = z.strictObject({ id: MotionStudioIdSchema, trigger: z.enum(MOTION_STUDIO_TRIGGERS), part: MotionStudioIdSchema.optional(), from: MotionStudioIdSchema, to: MotionStudioIdSchema, returns: z.boolean().optional(), owns: z.array(MotionStudioIdSchema).min(1).max(L.maxOwns, `owns can name ${L.maxOwns} parts at most; own the part around them`).optional() })
  .superRefine((i, ctx) => {
    const twice = i.owns?.find((p, n) => i.owns!.indexOf(p) !== n);
    if (twice !== undefined) ctx.addIssue({ code: "custom", path: ["owns"], message: `owns names "${twice}" twice; name it once` });
    if (i.owns && (!i.part || !["hover", "press", "click"].includes(i.trigger))) ctx.addIssue({ code: "custom", path: ["owns"], message: "owns is only for a hover, press or click with a part; remove it, or add the part the visitor acts on" });
    if (i.from === i.to) ctx.addIssue({ code: "custom", message: "from and to must be two different markers" });
    if (i.returns !== undefined && ["load", "loop", "scroll"].includes(i.trigger)) ctx.addIssue({ code: "custom", path: ["returns"], message: `returns does not apply to ${i.trigger}; remove it` });
    if (i.part && ["load", "loop", "scroll"].includes(i.trigger)) ctx.addIssue({ code: "custom", path: ["part"], message: `part does not apply to ${i.trigger}; remove it` });
  });
export type MotionStudioInteraction = z.infer<typeof MotionStudioInteractionSchema>;

/** What the result honestly is. `reused` must name every slot filled from the reference; validation adds any left out. */
export const MotionStudioReportSchema = z.strictObject({
  recreated: z.array(z.string().min(1).max(300)).max(200),
  reused: z.array(z.strictObject({ slot: MotionStudioIdSchema, what: z.string("say in a few words what the slot shows").min(1).max(300) }, "each entry is {\"slot\":\"its id\",\"what\":\"what it shows\"}")).max(L.maxSlots),
  notRecreated: z.array(z.strictObject({ what: z.string().min(1).max(300), why: z.string().min(1).max(500) })).max(200),
  confidence: z.enum(["low", "medium", "high"]),
});
export type MotionStudioReport = z.infer<typeof MotionStudioReportSchema>;

// The document

const partMap = <T extends z.ZodType>(value: T) => z.record(MotionStudioPartRefSchema, value);
const ownPartMap = <T extends z.ZodType>(value: T) => z.record(MotionStudioIdSchema, value);
const OffsetSchema = z.strictObject({ x: px, y: px });

export const MotionStudioSpecSchema = z.strictObject({
  version: z.literal(2), title: z.string().max(120).optional(),
  /** Another brand was put in. Pictures cut from the reference still belong to the original, so an export with one of them is refused. */
  rebranded: z.literal(true).optional(),
  width: z.number().int().min(L.minSide).max(L.maxSide), height: z.number().int().min(L.minSide).max(L.maxSide),
  durationMs: z.number().min(L.minDurationMs).max(L.maxDurationMs), background: MotionStudioColorSchema,
  /** Structure only. `data-part` names an element, `data-group` collects parts for a stagger, `data-slot` fills it from a slot. */
  html: z.string().min(1).max(L.maxHtmlChars),
  styles: partMap(MotionStudioStyleSchema), fit: ownPartMap(MotionStudioFitSchema), splits: ownPartMap(MotionStudioSplitSchema).optional(),
  tracks: z.array(MotionStudioTrackSchema).max(L.maxTracks),
  /** Where the user dragged a part to, in pixels. Applied outside, and never mixed into, the animated transform. */
  offsets: partMap(OffsetSchema),
  scenes: z.array(MotionStudioSceneSchema).max(L.maxScenes).optional(), brand: MotionStudioBrandSchema.optional(),
  slots: z.array(MotionStudioSlotSchema).max(L.maxSlots), markers: z.array(MotionStudioMarkerSchema).max(L.maxMarkers), interactions: z.array(MotionStudioInteractionSchema).max(L.maxInteractions),
  /** The marker shown to visitors who ask for reduced motion. Without it: where load or inview ends, or the middle of a loop. */
  stillAt: MotionStudioIdSchema.optional(),
  report: MotionStudioReportSchema,
}).superRefine((s, ctx) => {
  const add = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const bytes = motionStudioBytes(s);
  if (bytes > L.maxBytes) add([], `the spec is ${bytes} bytes and may be ${L.maxBytes}; use fewer keys per track and group tracks with stagger`);
  const unique = (name: string, ids: readonly { id: string }[]) => { const seen = new Set<string>(); ids.forEach((x, i) => { if (seen.has(x.id)) add([name, i, "id"], `${name} id "${x.id}" is used twice; give each its own`); seen.add(x.id); }); return seen; };
  unique("tracks", s.tracks); unique("interactions", s.interactions); unique("scenes", s.scenes ?? []);
  const slots = unique("slots", s.slots), markers = unique("markers", s.markers);
  if (s.slots.filter((x) => x.kind === "audio").length > 1) add(["slots"], "only one audio slot is allowed");
  s.slots.forEach((x, i) => { if (x.kind === "video" && x.outMs !== undefined && x.outMs <= (x.inMs ?? 0)) add(["slots", i, "outMs"], "outMs must be after inMs"); });

  const color = (v: unknown, path: (string | number)[]) => { const t = tokenOf(v); if (t && !Object.hasOwn(s.brand?.colors ?? {}, t)) add(path, `there is no brand colour "${t}"; add it to brand.colors or use a literal colour`); };
  color(s.background, ["background"]);
  for (const [part, style] of Object.entries(s.styles)) {
    for (const p of MOTION_STUDIO_COLOR_PROPS) color(style[p], ["styles", part, p]);
    style.shadows?.forEach((x, i) => color(x.color, ["styles", part, "shadows", i, "color"]));
    color(style.textShadow?.color, ["styles", part, "textShadow", "color"]);
    const font = tokenOf(style.fontFamily);
    if (font && !Object.hasOwn(s.brand?.fonts ?? {}, font)) add(["styles", part, "fontFamily"], `there is no brand font "${font}"; add it to brand.fonts or use a font stack`);
  }
  s.tracks.forEach((k, i) => {
    if (isMotionStudioColorProp(k.prop)) k.keys.forEach((key, j) => color(key.v, ["tracks", i, "keys", j, "v"]));
    const last = k.keys.at(-1);
    if (last && last.t > s.durationMs) add(["tracks", i, "keys", k.keys.length - 1, "t"], `the last key is at ${last.t} ms but the piece ends at ${s.durationMs} ms`);
  });
  const logo = s.brand?.logo, logoSlot = s.slots.find((x) => x.id === logo);
  if (logo && (!logoSlot || (logoSlot.kind !== "image" && logoSlot.kind !== "text"))) add(["brand", "logo"], `brand.logo must name an image or text slot; "${logo}" is ${logoSlot ? `a ${logoSlot.kind} slot` : "not a slot"}`);

  const marker = (id: string, path: (string | number)[]) => { if (!markers.has(id)) add(path, `there is no marker "${id}"; add it to markers or use one of: ${[...markers].slice(0, 12).join(", ") || "none yet"}`); };
  s.markers.forEach((m, i) => { if (m.t > s.durationMs) add(["markers", i, "t"], `marker "${m.id}" is after the end (${s.durationMs} ms)`); });
  s.interactions.forEach((x, i) => {
    marker(x.from, ["interactions", i, "from"]); marker(x.to, ["interactions", i, "to"]);
    const from = s.markers.find((m) => m.id === x.from)?.t, to = s.markers.find((m) => m.id === x.to)?.t;
    if (x.from !== x.to && from !== undefined && from === to) add(["interactions", i, "to"], `"${x.from}" and "${x.to}" are both at ${from} ms, so nothing would play between them; move one of the markers`);
  });
  for (const trigger of ["load", "loop", "scroll"]) if (s.interactions.filter((x) => x.trigger === trigger).length > 1) add(["interactions"], `only one ${trigger} interaction is allowed`);
  if (s.stillAt) marker(s.stillAt, ["stillAt"]);
  const owner = new Map<string, string>();
  (s.scenes ?? []).forEach((x, i, all) => {
    if (x.endMs > s.durationMs) add(["scenes", i, "endMs"], `scene "${x.id}" ends after the piece (${s.durationMs} ms)`);
    if (i > 0 && x.startMs < all[i - 1]!.startMs) add(["scenes", i, "startMs"], "list scenes in the order they start");
    x.parts.forEach((p, j) => { if (owner.has(p)) add(["scenes", i, "parts", j], `part "${p}" is already in scene "${owner.get(p)}"; a part belongs to one scene`); owner.set(p, x.id); });
  });
  for (const part of Object.keys(s.splits ?? {})) if (s.fit[part]?.mode === "stretch") add(["fit", part], `"${part}" is split, so its fit must be shrink or wrap; keep a stretched word whole, and give a letter its own part only when it moves on its own`);
  s.report.reused.forEach((r, i) => { if (!slots.has(r.slot)) add(["report", "reused", i, "slot"], `there is no slot "${r.slot}"`); });
});
export type MotionStudioSpec = z.infer<typeof MotionStudioSpecSchema>;
const tokenOf = (v: unknown): string | null => (typeof v === "object" && v !== null && "token" in v && typeof v.token === "string" ? v.token : null);

// Edits

const selection = z.array(MotionStudioPartRefSchema).min(1).max(L.maxParts);
const moves = {
  /** The selected parts. Everything inside them is included. */
  parts: selection,
  /** Only the keys inside this time range, for one move among several. For a group, times are those of its first member. A stagger, or a new length of a staggered move, needs a range that holds the whole track. */
  range: z.strictObject({ fromMs: time, toMs: time }).refine((r) => r.toMs > r.fromMs, "range must end after it starts").optional(),
  props: z.array(MotionStudioPropSchema).min(1).optional(),
};
const swapMedia = { media: MediaRefSchema.nullable(), alt: z.string().max(500).optional(), crop: MotionStudioRegionSchema.nullable().optional(), fit: z.enum(["cover", "contain", "fill"]).optional() };
/** New media put in by a person. It counts as supplied by the user and leaves the reused list. The old crop, in and out points go with the old file. For the same file they stay, until `crop` or `outMs` is null or `inMs` is 0. */
export const MotionStudioMediaSwapSchema = z.strictObject({ ...swapMedia, inMs: z.number().min(0).optional(), outMs: z.number().min(0).nullable().optional() });
export type MotionStudioMediaSwap = z.infer<typeof MotionStudioMediaSwapSchema>;

/** What a scoped edit may change. Each part named must be in the selection, or inside it. `null` removes the entry. */
export const MotionStudioScopedPatchSchema = z.strictObject({
  /** New markup for a part, its own element included. */
  html: z.record(MotionStudioIdSchema, z.string().min(1).max(L.maxHtmlChars)).optional(),
  /** Whole replacement of the style of each part named. */
  styles: partMap(MotionStudioStyleSchema.nullable()).optional(), fit: ownPartMap(MotionStudioFitSchema.nullable()).optional(), splits: ownPartMap(MotionStudioSplitSchema.nullable()).optional(),
  offsets: partMap(OffsetSchema.nullable()).optional(),
  /** Added, or replacing the track with the same id. A track for one member takes it out of the group track it overlaps. */
  setTracks: z.array(MotionStudioTrackSchema).max(L.maxTracks).optional(), removeTracks: z.array(MotionStudioIdSchema).max(L.maxTracks).optional(),
  slots: z.array(MotionStudioSlotSchema).max(L.maxSlots).optional(),
});
export type MotionStudioScopedPatch = z.infer<typeof MotionStudioScopedPatchSchema>;

export const MotionStudioEditSchema = z.discriminatedUnion("op", [
  /**
   * Moves the selected motion to a new start, a new length, or both. `startMs` is when the first selected member starts;
   * `durationMs` runs from that start to when the last one lands. A new length scales the stagger step with the keys.
   */
  z.strictObject({ op: z.literal("retime"), ...moves, startMs: time.optional(), durationMs: z.number().min(1).max(L.maxDurationMs).optional() })
    .refine((e) => e.startMs !== undefined || e.durationMs !== undefined, "give startMs, durationMs or both"),
  z.strictObject({ op: z.literal("ease"), ...moves, ease: MotionStudioEaseSchema }),
  z.strictObject({ op: z.literal("stagger"), ...moves, eachMs: z.number().min(0).max(10_000), from: z.enum(["first", "last", "center"]).optional() }),
  /** Scales how far things travel. `anchor` is the end that stays put; without it, the resting place, or the end if the move never rests. */
  z.strictObject({ op: z.literal("distance"), ...moves, factor: z.number().min(0).max(20), anchor: z.enum(["start", "end"]).optional() }),
  /**
   * On an animated colour, changes the track that plays at `atMs` (default 0) and no other: the colour of the key there,
   * on every key of that track that has it. Between two keys that is the nearer one, or the earlier one while it holds.
   * A group goes by its first selected member.
   */
  z.strictObject({ op: z.literal("color"), parts: selection, prop: z.enum(MOTION_STUDIO_COLOR_PROPS), value: MotionStudioColorSchema, atMs: time.optional() }),
  /** By slot, or by part. On a part whose text is animated, changes the words shown at `atMs` (default 0). A slot that several parts show can only be changed by slot. */
  z.strictObject({ op: z.literal("copy"), target: z.union([z.strictObject({ slot: MotionStudioIdSchema }), z.strictObject({ part: MotionStudioIdSchema })]), value: z.string().max(L.maxTextChars), atMs: time.optional() }),
  z.strictObject({ op: z.literal("media"), slot: MotionStudioIdSchema, swap: MotionStudioMediaSwapSchema }),
  /** Adds to where the parts already are. */
  z.strictObject({ op: z.literal("offset"), parts: selection, by: OffsetSchema }),
  z.strictObject({ op: z.literal("patch"), parts: selection, patch: MotionStudioScopedPatchSchema }),
  /**
   * Swaps any set of brand tokens, copy and media at once. Every stored key, ease, position and stagger step stays as it
   * is. A piece without a brand gets one read from its own colours and fonts (`color-1`, `font-1`), and words that are
   * replaced also leave its ids, marker labels and notes. Copy with another number of letters or words therefore finishes earlier or later, and a warning says when.
   */
  z.strictObject({
    op: z.literal("rebrand"), name: z.string().min(1).max(120).optional(), colors: z.record(MotionStudioIdSchema, MotionStudioColorLiteralSchema).optional(),
    fonts: z.record(MotionStudioIdSchema, MotionStudioBrandFontSchema).optional(), text: z.record(MotionStudioIdSchema, z.string().max(L.maxTextChars)).optional(), media: z.record(MotionStudioIdSchema, MotionStudioMediaSwapSchema).optional(),
  }),
]);
export type MotionStudioEdit = z.infer<typeof MotionStudioEditSchema>;

/**
 * An exact change of the document, returned by every edit as its undo. Replaying one returns the redo. `was` is what must
 * be at `path` now; if anything else is there, the document has changed since, and the undo is refused.
 */
export const MotionStudioUndoSchema = z.strictObject({ changes: z.array(z.strictObject({ path: z.array(z.union([z.string().max(200), z.number().int().min(0)])).max(12), was: z.unknown(), value: z.unknown() })).max(20_000) });
export type MotionStudioUndo = z.infer<typeof MotionStudioUndoSchema>;
