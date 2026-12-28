import { z } from "zod";

const Ms = z.number().min(0), Unit = z.number().min(-1).max(2);
/** x0, y0, x1, y1 as fractions of the frame. */
export const RoiSchema = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).refine(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0, "a region needs a width and a height");
export type Roi = z.infer<typeof RoiSchema>;

export const ScoreMoveSchema = z.object({
  what: z.string().max(400), startMs: Ms, endMs: Ms,
  /** The annotator's own times. The search window follows them, so scoring against a finished key gives the same answer. */
  eyeMs: z.tuple([Ms, Ms]).refine(([a, b]) => b >= a, "a move ends after it starts").optional(),
  /** Box parts only: a fade, timed from how strongly the part shows instead of from its box. */
  by: z.literal("opacity").optional(),
}).refine((m) => m.endMs >= m.startMs, "a move ends after it starts");
export type ScoreMove = z.infer<typeof ScoreMoveSchema>;

export const ScorePartSchema = z.object({
  name: z.string().min(1).max(200), kind: z.string().max(40).optional(), shot: z.string().max(40).optional(), roi: RoiSchema,
  /** energy: start and settle from pixel change. box: positions and timing from tracked boxes. cut: one exact change frame. */
  method: z.enum(["energy", "box", "cut"]).default("energy"),
  moves: z.array(ScoreMoveSchema).max(400),
  /** Footage only: when it shows, where that is not the whole shot. */
  during: z.tuple([Ms, Ms]).refine(([a, b]) => b > a, "footage ends after it starts").optional(),
});
export type ScorePart = z.infer<typeof ScorePartSchema>;

export const ScoreShotSchema = z.object({ id: z.string().min(1).max(40), startMs: Ms, endMs: Ms }).refine((s) => s.endMs > s.startMs, "a shot ends after it starts");
export type ScoreShot = z.infer<typeof ScoreShotSchema>;

/** The name boxes are filed under. A part tied to a shot is `shot/name`. */
export const partKey = (p: Pick<ScorePart, "name" | "shot">) => (p.shot === undefined ? p.name : `${p.shot}/${p.name}`);

/** Checks that a manifest may come to: a part that is tied to no shot is checked in each of them. */
const MOST_CHECKS = 100_000;
export const ScoreManifestSchema = z.object({
  // Written by the plan as often as by hand: a cut at every frame of the longest video, and its film in every place, has to fit.
  shots: z.array(ScoreShotSchema).max(10_800).optional(),
  parts: z.array(ScorePartSchema).max(21_600),
}).superRefine((m, ctx) => {
  const ids = new Set(m.shots?.map((s) => s.id));
  if (m.shots && ids.size !== m.shots.length) ctx.addIssue({ code: "custom", path: ["shots"], message: "shot ids repeat" });
  m.shots?.forEach((s, i) => { if (i && s.startMs < m.shots![i - 1]!.endMs) ctx.addIssue({ code: "custom", path: ["shots", i], message: `shot ${s.id} starts before the one ahead of it ends` }); });
  if (m.parts.reduce((n, p) => n + (1 + p.moves.length) * (p.shot === undefined ? Math.max(1, ids.size) : 1), 0) > MOST_CHECKS) ctx.addIssue({ code: "custom", path: ["parts"], message: `more than ${MOST_CHECKS} checks: tie the parts to their shots` });
  const names = new Set<string>();
  m.parts.forEach((p, i) => {
    if (p.shot !== undefined && !ids.has(p.shot)) ctx.addIssue({ code: "custom", path: ["parts", i, "shot"], message: `no shot is called ${p.shot}` });
    const key = partKey(p);
    if (names.has(key)) ctx.addIssue({ code: "custom", path: ["parts", i, "name"], message: `two parts are called ${p.name}` });
    names.add(key);
  });
});
export type ScoreManifest = z.infer<typeof ScoreManifestSchema>;

/** One part's box at one time: t in ms, then x, y, w, h as fractions of the frame. */
export const BoxSampleSchema = z.object({ t: Ms, x: Unit, y: Unit, w: z.number().min(0).max(3), h: z.number().min(0).max(3), opacity: z.number().min(0).max(1).optional() });
export type BoxSample = z.infer<typeof BoxSampleSchema>;
/** Boxes by part key, each list in time order. */
export const PartBoxListsSchema = z.record(z.string(), z.array(BoxSampleSchema).max(10_800).refine((v) => v.every((b, i) => !i || b.t > v[i - 1]!.t), "boxes must be in time order, one per time"));

/** What is known about a reference part's boxes, where they are not the whole truth about it. Both sides are held to the same limits. */
export const BoxLimitsSchema = z.object({
  /** Only this much of the part can be seen, so only this much of either box is compared. */
  window: RoiSchema.optional(),
  /** Times at which the reference's own box is not known. */
  unread: z.array(z.object({ startMs: Ms, endMs: Ms })).max(10_800).optional(),
});
export type BoxLimits = z.infer<typeof BoxLimitsSchema>;

/** Pixels taken from the reference and put back in the render. They prove nothing, so they are left out of the score. */
export const ReusedSchema = z.object({ roi: RoiSchema, startMs: Ms, endMs: Ms }).refine((r) => r.endMs >= r.startMs, "a reused span ends after it starts");
export type Reused = z.infer<typeof ReusedSchema>;
