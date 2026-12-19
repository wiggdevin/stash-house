import type { LayerSourceItem } from "@stash/doc";
import { AGENT_MESSAGE_MAX, ShotPatchSchema } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import type { MakerActResult } from "../types";
import { BeatSheetInput, beatSheetMessage } from "./beat-sheet-message";
import { addShot, editShot, readShots, reorderShots, setShotStill } from "./model";

export { beatSheetMessage };

export interface StoryboardIntentCtx {
  doc: Y.Doc; makeId: string; answer?: (text: string) => void; focus?: (frameIds: string[]) => void;
  exportSheet?: (format: "png" | "pdf", scale: 1 | 2) => Promise<string>; exportAnimatic?: () => Promise<string>;
  picks?: readonly { item: LayerSourceItem; part: string | null }[];
}

const frameId = z.string().min(1).max(100);
const fail = (reason: string): MakerActResult => ({ ok: false, reason });
const parse = <T,>(schema: z.ZodType<T>, raw: unknown, fn: (data: T) => MakerActResult): MakerActResult => {
  const p = schema.safeParse(raw);
  return p.success ? fn(p.data) : fail(p.error.issues[0]?.message ? `That does not fit: ${p.error.issues[0].message}.` : "That does not fit a storyboard.");
};
const parseAsync = async <T,>(schema: z.ZodType<T>, raw: unknown, fn: (data: T) => Promise<MakerActResult>): Promise<MakerActResult> => {
  const p = schema.safeParse(raw);
  return p.success ? fn(p.data) : fail(p.error.issues[0]?.message ? `That does not fit: ${p.error.issues[0].message}.` : "That does not fit a storyboard.");
};

export const storyboardIntents = {
  "storyboard.reorder": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parse(z.strictObject({ order: z.array(frameId).min(1).max(24) }), raw, ({ order }) => {
      const r = reorderShots(ctx.doc, ctx.makeId, order);
      return r.ok ? { ok: true, status: r.ids.length ? "Shots reordered" : "Order unchanged" } : fail(r.reason);
    }),
  "storyboard.addShot": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parse(z.strictObject({ afterId: frameId, mode: z.enum(["blank", "duplicate"]).default("blank") }), raw, ({ afterId, mode }) => {
      const r = addShot(ctx.doc, ctx.makeId, afterId, mode);
      if (!r.ok) return fail(r.reason);
      const n = readShots(ctx.doc, ctx.makeId).findIndex((s) => s.id === r.ids[0]) + 1;
      return { ok: true, status: mode === "duplicate" ? `Shot duplicated as shot ${n}` : `Shot ${n} added` };
    }),
  "storyboard.setShot": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parse(z.strictObject({ frameId, patch: ShotPatchSchema }), raw, ({ frameId: id, patch }) => {
      const r = editShot(ctx.doc, ctx.makeId, id, patch);
      return r.ok ? { ok: true, status: "Shot updated" } : fail(r.reason);
    }),
  "storyboard.create": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parse(BeatSheetInput, raw, (data) => {
      if (!ctx.answer) return fail("Wait for the current reply to finish.");
      const text = beatSheetMessage(data);
      if (text.length > AGENT_MESSAGE_MAX) return fail("This beat sheet is too long to send. Shorten some captions.");
      ctx.answer(text);
      return { ok: true, status: "Beat sheet sent" };
    }),
  "storyboard.focusShot": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parse(z.strictObject({ frameId }), raw, ({ frameId: id }) => {
      const n = readShots(ctx.doc, ctx.makeId).findIndex((s) => s.id === id);
      if (n < 0) return fail("That shot is no longer on the board.");
      if (!ctx.focus) return fail("Shots cannot be selected here.");
      ctx.focus([id]);
      return { ok: true, status: `Shot ${n + 1}` };
    }),
  "storyboard.setStill": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parse(z.strictObject({ frameId, itemId: z.string().min(1).max(200), part: z.string().max(100).nullable().default(null) }), raw, ({ frameId: id, itemId, part }) => {
      const pick = ctx.picks?.find((x) => x.item.id === itemId && x.part === part);
      if (!pick) return fail("Pick that item on the canvas first.");
      const r = setShotStill(ctx.doc, ctx.makeId, id, pick.item, pick.part);
      if (!r.ok) return fail(r.reason);
      return { ok: true, status: `Still set on shot ${readShots(ctx.doc, ctx.makeId).findIndex((s) => s.id === id) + 1}` };
    }),
  "storyboard.exportSheet": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parseAsync(z.strictObject({ format: z.enum(["png", "pdf"]).default("png"), scale: z.union([z.literal(1), z.literal(2)]).default(1) }), raw ?? {}, async ({ format, scale }) => {
      if (!ctx.exportSheet) return fail("Export is not available here.");
      try { return { ok: true, status: await ctx.exportSheet(format, scale) }; }
      catch (e) { return fail(e instanceof Error ? e.message : "The contact sheet did not export."); }
    }),
  "storyboard.exportAnimatic": (raw: unknown, ctx: StoryboardIntentCtx) =>
    parseAsync(z.strictObject({}), raw ?? {}, async () => {
      if (!ctx.exportAnimatic) return fail("Export is not available here.");
      try { return { ok: true, status: await ctx.exportAnimatic() }; }
      catch (e) { return fail(e instanceof Error ? e.message : "The animatic did not export."); }
    }),
} as const;
