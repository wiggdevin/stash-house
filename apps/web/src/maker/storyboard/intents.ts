/**
 * Intent handlers of the storyboard panel (make-types spec, the storyboard intent table). Owner: S1. The rows that name
 * them live in `genui/intents.ts`. Each handler parses its payload and writes through `./model` with origin local-user,
 * so one intent is one undo step. Writes check every shot before the first change (a Yjs transaction does not roll back).
 */
import type { LayerSourceItem } from "@stash/doc";
import { AGENT_MESSAGE_MAX, ShotPatchSchema } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import type { MakerActResult } from "../types";
import { BeatSheetInput as Create, beatSheetMessage } from "./beat-sheet-message";
import { addShot, editShot, readShots, reorderShots, setShotStill } from "./model";

export { beatSheetMessage };

export interface StoryboardIntentCtx {
  doc: Y.Doc;
  /** The board (every shot frame carries it). */
  makeId: string;
  /** Posts a typed chat message (BeatSheet → the agent runs make_storyboard). */
  answer?: (text: string) => void;
  /** Selects and frames canvas nodes. */
  focus?: (frameIds: string[]) => void;
  /** Runs the sheet export (person route); resolves to the status line. */
  exportSheet?: (format: "png" | "pdf", scale: 1 | 2) => Promise<string>;
  /** Runs the animatic export (person route, S2); resolves to the status line. */
  exportAnimatic?: () => Promise<string>;
  /** The canvas picks, loaded (ShotStillPicker): a still comes only from these. */
  picks?: readonly { item: LayerSourceItem; part: string | null }[];
}

const frameId = z.string().min(1).max(100);
const Reorder = z.strictObject({ order: z.array(frameId).min(1).max(24) });
const AddShot = z.strictObject({ afterId: frameId, mode: z.enum(["blank", "duplicate"]).default("blank") });
const SetShot = z.strictObject({ frameId, patch: ShotPatchSchema });
const FocusShot = z.strictObject({ frameId });
const SetStill = z.strictObject({ frameId, itemId: z.string().min(1).max(200), part: z.string().max(100).nullable().default(null) });
const ExportSheet = z.strictObject({ format: z.enum(["png", "pdf"]).default("png"), scale: z.union([z.literal(1), z.literal(2)]).default(1) });
const fail = (reason: string): MakerActResult => ({ ok: false, reason });
const bad = (e: z.ZodError) => fail(e.issues[0]?.message ? `That does not fit: ${e.issues[0].message}.` : "That does not fit a storyboard.");

export const storyboardIntents = {
  "storyboard.reorder"(raw: unknown, ctx: StoryboardIntentCtx): MakerActResult {
    const p = Reorder.safeParse(raw);
    if (!p.success) return bad(p.error);
    const r = reorderShots(ctx.doc, ctx.makeId, p.data.order);
    return r.ok ? { ok: true, status: r.ids.length ? "Shots reordered" : "Order unchanged" } : fail(r.reason);
  },
  "storyboard.addShot"(raw: unknown, ctx: StoryboardIntentCtx): MakerActResult {
    const p = AddShot.safeParse(raw);
    if (!p.success) return bad(p.error);
    const r = addShot(ctx.doc, ctx.makeId, p.data.afterId, p.data.mode);
    if (!r.ok) return fail(r.reason);
    const n = readShots(ctx.doc, ctx.makeId).findIndex((s) => s.id === r.ids[0]) + 1;
    return { ok: true, status: p.data.mode === "duplicate" ? `Shot duplicated as shot ${n}` : `Shot ${n} added` };
  },
  "storyboard.setShot"(raw: unknown, ctx: StoryboardIntentCtx): MakerActResult {
    const p = SetShot.safeParse(raw);
    if (!p.success) return bad(p.error);
    const r = editShot(ctx.doc, ctx.makeId, p.data.frameId, p.data.patch);
    return r.ok ? { ok: true, status: "Shot updated" } : fail(r.reason);
  },
  /** A beat sheet becomes a typed chat message holding the plan as data; the agent runs make_storyboard with it. */
  "storyboard.create"(raw: unknown, ctx: StoryboardIntentCtx): MakerActResult {
    const p = Create.safeParse(raw);
    if (!p.success) return bad(p.error);
    if (!ctx.answer) return fail("Wait for the current reply to finish.");
    const text = beatSheetMessage(p.data);
    // The chat refuses a longer message; say so here instead of sending one that fails.
    if (text.length > AGENT_MESSAGE_MAX) return fail("This beat sheet is too long to send. Shorten some captions.");
    ctx.answer(text);
    return { ok: true, status: "Beat sheet sent" };
  },
  "storyboard.focusShot"(raw: unknown, ctx: StoryboardIntentCtx): MakerActResult {
    const p = FocusShot.safeParse(raw);
    if (!p.success) return bad(p.error);
    const n = readShots(ctx.doc, ctx.makeId).findIndex((s) => s.id === p.data.frameId);
    if (n < 0) return fail("That shot is no longer on the board.");
    if (!ctx.focus) return fail("Shots cannot be selected here.");
    ctx.focus([p.data.frameId]);
    return { ok: true, status: `Shot ${n + 1}` };
  },
  /** ShotStillPicker: one of the canvas picks becomes the shot's still (the unlocked `sb.still` layer is replaced). */
  "storyboard.setStill"(raw: unknown, ctx: StoryboardIntentCtx): MakerActResult {
    const p = SetStill.safeParse(raw);
    if (!p.success) return bad(p.error);
    const pick = ctx.picks?.find((x) => x.item.id === p.data.itemId && x.part === p.data.part);
    if (!pick) return fail("Pick that item on the canvas first.");
    const r = setShotStill(ctx.doc, ctx.makeId, p.data.frameId, pick.item, pick.part);
    if (!r.ok) return fail(r.reason);
    const n = readShots(ctx.doc, ctx.makeId).findIndex((s) => s.id === p.data.frameId) + 1;
    return { ok: true, status: `Still set on shot ${n}` };
  },
  async "storyboard.exportSheet"(raw: unknown, ctx: StoryboardIntentCtx): Promise<MakerActResult> {
    const p = ExportSheet.safeParse(raw ?? {});
    if (!p.success) return bad(p.error);
    if (!ctx.exportSheet) return fail("Export is not available here.");
    try {
      return { ok: true, status: await ctx.exportSheet(p.data.format, p.data.scale) };
    } catch (e) {
      return fail(e instanceof Error ? e.message : "The contact sheet did not export.");
    }
  },
  /** S2: the board as an MP4 (one still per shot, its length, its cut or fade). */
  async "storyboard.exportAnimatic"(raw: unknown, ctx: StoryboardIntentCtx): Promise<MakerActResult> {
    const p = z.strictObject({}).safeParse(raw ?? {});
    if (!p.success) return bad(p.error);
    if (!ctx.exportAnimatic) return fail("Export is not available here.");
    try {
      return { ok: true, status: await ctx.exportAnimatic() };
    } catch (e) {
      return fail(e instanceof Error ? e.message : "The animatic did not export.");
    }
  },
} as const;
