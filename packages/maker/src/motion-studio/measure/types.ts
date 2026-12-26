import { z } from "zod";

/** Raise when a field changes meaning. Readers refuse other versions. */
export const MEASUREMENT_VERSION = 1;
const Ms = z.number().min(0), Id = z.string().min(1).max(60), Share = z.number().min(0).max(1), Rgb = z.tuple([z.number(), z.number(), z.number()]);
const Span = z.object({ startMs: Ms, endMs: Ms });
/** Shares of the frame. A box may run outside 0 to 1 when part of it is known to be off screen or covered. */
export const MeasuredBoxSchema = z.object({ x: z.number(), y: z.number(), w: z.number().min(0), h: z.number().min(0) });
export type MeasuredBox = z.infer<typeof MeasuredBoxSchema>;

/** One frame of one part. `how` is left out when the box was seen whole. */
export const MeasuredSampleSchema = MeasuredBoxSchema.extend({
  t: Ms, opacity: Share,
  /** cut: neighbours touched and the line between them was worked out. covered: only the visible piece. model: whole box from the fitted card row. */
  how: z.enum(["cut", "covered", "model"]).optional(),
});
export type MeasuredSample = z.infer<typeof MeasuredSampleSchema>;

export const CurveSchema = z.object({ bezier: z.tuple([z.number(), z.number(), z.number(), z.number()]), startMs: Ms, endMs: Ms, /** Root mean square miss, as a share of the travel. */ error: z.number() });
export const MeasuredMoveSchema = z.object({
  id: Id, kind: z.enum(["enter", "exit", "change"]),
  /** Whole extent, soft ends included: last quiet frame before, first quiet frame after. */
  startMs: Ms, settleMs: Ms,
  /** What startMs and settleMs rest on. shared: other parts moved in the same area, so their change may be included. */
  settleFrom: z.enum(["pixels", "pixels_shared", "boxes"]),
  /** False when the clip or shot stops, or the part goes, before it comes to rest. */
  settled: z.boolean(),
  from: MeasuredSampleSchema, to: MeasuredSampleSchema,
  changes: z.array(z.enum(["x", "y", "w", "h", "opacity"])),
  p10Ms: Ms.nullable(), p50Ms: Ms.nullable(), p90Ms: Ms.nullable(),
  curve: CurveSchema.nullable(),
  /** Given when no curve holds, with the reason. */
  keys: z.array(MeasuredSampleSchema).optional(), keysReason: z.string().optional(),
});
export type MeasuredMove = z.infer<typeof MeasuredMoveSchema>;

export const LetterEntrySchema = z.object({ index: z.number().int(), firstMs: Ms, settleMs: Ms, from: MeasuredSampleSchema, to: MeasuredSampleSchema });
export const MeasuredPartSchema = z.object({
  id: Id, kind: z.enum(["surface", "shape", "text", "letter", "card", "title", "picture"]),
  strategy: z.enum(["regions", "letters", "cards", "overlay"]),
  color: Rgb,
  /** The surface it lies on. */
  parent: Id.nullable(),
  /** Paint order inside the shot, higher is nearer. Null when nothing in the clip shows it. */
  stack: z.number().int().nullable(),
  /** Separate marks seen in a text part. Text is never read out. */
  marks: z.number().int().optional(),
  visible: z.array(Span), startsBy: z.enum(["shot", "appears", "splits"]), endsBy: z.enum(["shot", "disappears", "merges"]),
  boxes: z.array(MeasuredSampleSchema), moves: z.array(MeasuredMoveSchema),
  /** Changes of its colour that are not a fade, between one steady colour and the next. */
  recolors: z.array(Span.extend({ from: Rgb, to: Rgb })).optional(),
  /** Set when the letters of a word do not arrive together. */
  letters: z.array(LetterEntrySchema).optional(),
  notes: z.array(z.string()).optional(),
});
export type MeasuredPart = z.infer<typeof MeasuredPartSchema>;

export const UnmeasuredSchema = z.object({ what: z.string(), reason: z.string(), startMs: Ms.optional(), endMs: Ms.optional(), box: MeasuredBoxSchema.optional() });
export type Unmeasured = z.infer<typeof UnmeasuredSchema>;
export const CardRowSchema = z.object({
  /** Card k sits at u = k - offset. scale = 1/(1 + depth*|u|), centre x = x + spacing*u*scale, all in shares of the frame. */
  height: z.number(), aspect: z.number(), x: z.number(), y: z.number(), spacing: z.number(), depth: z.number(),
  error: z.number(), window: z.tuple([z.number(), z.number()]), offset: z.array(z.tuple([Ms, z.number()])), parts: z.array(Id),
  /** Steps of the offset. The row moves by this one number, so this curve, not the cards' own, is the one to recreate. */
  moves: z.array(z.object({ startMs: Ms, settleMs: Ms, from: z.number(), to: z.number(), p10Ms: Ms.nullable(), p50Ms: Ms.nullable(), p90Ms: Ms.nullable(), curve: CurveSchema.nullable(), progress: z.array(z.tuple([Ms, z.number()])).optional() })),
});
export const MeasuredShotSchema = z.object({
  id: Id, startMs: Ms, endMs: Ms,
  kind: z.enum(["graphics", "type_over_footage", "footage", "unclear"]), confidence: Share,
  ground: z.array(z.object({ t: Ms, color: Rgb })),
  strategies: z.array(z.object({ name: z.enum(["regions", "letters", "cards", "overlay", "none"]), because: z.string() })),
  camera: z.object({ moving: z.boolean(), spans: z.array(Span.extend({ dx: z.number(), dy: z.number(), zoom: z.number() })), note: z.string().optional() }),
  /** Filmed or otherwise unrepeatable pictures: a place and time to refill, not motion to recreate. */
  slots: z.array(Span.extend({ id: Id, box: MeasuredBoxSchema, part: Id.optional() })),
  holds: z.array(Span), parts: z.array(MeasuredPartSchema), cardRow: CardRowSchema.optional(), unmeasured: z.array(UnmeasuredSchema),
});
export type MeasuredShot = z.infer<typeof MeasuredShotSchema>;
export const MeasurementSchema = z.object({
  version: z.literal(MEASUREMENT_VERSION),
  source: z.object({ width: z.number().int(), height: z.number().int(), frames: z.number().int(), frameMs: z.number(), durationMs: Ms, startOffsetMs: z.number(), matrix: z.string(), matrixTagged: z.boolean() }),
  measuredAt: z.object({ width: z.number().int(), height: z.number().int() }),
  transitions: z.array(Span.extend({ kind: z.enum(["cut", "dissolve", "fade", "wipe", "push", "unclear"]), confidence: Share, direction: z.enum(["left", "right", "up", "down"]).optional(), from: Id, to: Id })),
  shots: z.array(MeasuredShotSchema),
  /** Parts that clearly carry over from one shot to the next. */
  links: z.array(z.object({ from: Id, to: Id, confidence: Share })),
});
export type Measurement = z.infer<typeof MeasurementSchema>;

export type MeasurementView = "overview" | "parts" | "boxes";
export interface PageRequest { view: MeasurementView; shot?: string; part?: string; from?: number; maxChars?: number }
export interface MeasurementPage { view: MeasurementView; total: number; from: number; next: number | null; items: unknown[] }
/** A slice small enough for a model to read: shots without their parts, then parts without their boxes, then boxes. One thing alone may be longer than `maxChars`; the reader cuts it. */
export function measurementPage(m: Measurement, req: PageRequest): MeasurementPage {
  if (req.shot && !m.shots.some((s) => s.id === req.shot)) throw new RangeError(`no shot is called ${req.shot}`);
  const shots = m.shots.filter((s) => !req.shot || s.id === req.shot), parts = shots.flatMap((s) => s.parts).filter((p) => !req.part || p.id === req.part);
  if (req.part && !parts.length) throw new RangeError(`no part is called ${req.part}`);
  const all: unknown[] = req.view === "overview"
    ? [{ version: m.version, source: m.source, transitions: m.transitions, links: m.links }, ...shots.map(({ parts, ...s }) => ({ ...s, parts: parts.map((p) => ({ id: p.id, kind: p.kind, visible: p.visible, moves: p.moves.length })) }))]
    : req.view === "parts" ? parts.map(({ boxes, ...p }) => ({ ...p, samples: boxes.length, first: boxes[0], last: boxes.at(-1) }))
      : parts.flatMap((p) => Array.from({ length: Math.ceil(p.boxes.length / 60) }, (_, i) => ({ part: p.id, columns: ["t", "x", "y", "w", "h", "opacity", "how"], rows: p.boxes.slice(i * 60, i * 60 + 60).map((b) => [b.t, b.x, b.y, b.w, b.h, b.opacity, ...(b.how ? [b.how] : [])]) })));
  const from = Math.max(0, Math.floor(req.from ?? 0)), max = req.maxChars ?? 24_000, items: unknown[] = []; let size = 0, i = from;
  for (; i < all.length; i++) { const n = JSON.stringify(all[i]).length; if (items.length && size + n > max) break; items.push(all[i]); size += n; }
  return { view: req.view, total: all.length, from, next: i < all.length ? i : null, items };
}
