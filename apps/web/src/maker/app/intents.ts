/**
 * Intent handlers of the app panel (make-types spec, the app intent table). Owner: A1. The rows that name them live in
 * `genui/intents.ts`. Writes use origin local-user and check everything before the first change (a Yjs transaction
 * does not roll back), so one intent is one undo step.
 */
import { containerLockProblem, duplicate, get, getFrame, joinMake, LOCAL, makeFrames, moveBy, placeItemFree, rename, setLink, setPages } from "@stash/doc";
import { ItemKindSchema, type FrameNode } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import type { MakerActResult } from "../types";
import { APP_STATES, STATE_LABEL, splitStateName, statePlacement } from "./flow";
import { appPlayer } from "./player-store";

export interface AppIntentCtx {
  doc: Y.Doc;
  canvasId: string;
  /** The make of the selected screen. */
  makeId: string;
  /** Selects and frames canvas nodes. */
  focus?: (ids: string[]) => void;
  /** Runs the flow sheet export (person route); resolves to the status line. */
  exportFlow?: (format: "png" | "pdf", scale: 1 | 2) => Promise<string>;
}

const id = z.string().min(1).max(100);
const FocusScreen = z.strictObject({ frameId: id });
const Link = z.strictObject({ nodeId: id, toFrameId: id.nullable() });
const AddState = z.strictObject({ frameId: id, state: z.enum(APP_STATES) });
const PlaceReference = z.strictObject({
  frameId: id,
  item: z.strictObject({
    id,
    kind: ItemKindSchema,
    title: z.string().max(300).default(""),
    cover: z.string().max(2000).nullable().default(null),
    width: z.number().positive().max(20000).nullable().default(null),
    height: z.number().positive().max(20000).nullable().default(null),
  }),
});
const Play = z.strictObject({ frameId: id.optional() });
const ExportFlow = z.strictObject({ format: z.enum(["png", "pdf"]).default("png"), scale: z.union([z.literal(1), z.literal(2)]).default(1) });

const fail = (reason: string): MakerActResult => ({ ok: false, reason });
const bad = (e: z.ZodError) => fail(e.issues[0]?.message ? `That does not fit: ${e.issues[0].message}.` : "That does not fit an app screen.");
const REF_W = 240;
const REF_GAP = 80;

/** A screen of this make, or why not. */
function screenOf(doc: Y.Doc, makeId: string, frameId: string): FrameNode | string {
  const f = getFrame(doc, frameId);
  if (!f || f.makeType !== "app-screen" || f.makeId !== makeId) return "That screen is no longer in this flow.";
  return f;
}

export const appIntents = {
  "app.focusScreen"(raw: unknown, ctx: AppIntentCtx): MakerActResult {
    const p = FocusScreen.safeParse(raw);
    if (!p.success) return bad(p.error);
    const f = screenOf(ctx.doc, ctx.makeId, p.data.frameId);
    if (typeof f === "string") return fail(f);
    if (!ctx.focus) return fail("Screens cannot be selected here.");
    ctx.focus([f.id]);
    return { ok: true, status: f.name };
  },

  "app.link"(raw: unknown, ctx: AppIntentCtx): MakerActResult {
    const p = Link.safeParse(raw);
    if (!p.success) return bad(p.error);
    const node = get<{ parentId?: string | null; locked?: boolean }>(ctx.doc, "artboards", p.data.nodeId);
    const from = node?.parentId ? getFrame(ctx.doc, node.parentId) : null;
    if (!node || !from || from.makeType !== "app-screen" || from.makeId !== ctx.makeId) return fail("Select a layer on a screen of this flow.");
    if (node.locked || from.locked) return fail("Unlock the layer to link it.");
    let to: FrameNode | null = null;
    if (p.data.toFrameId) {
      const t = screenOf(ctx.doc, ctx.makeId, p.data.toFrameId);
      if (typeof t === "string") return fail(t);
      if (t.id === from.id) return fail("A layer cannot link to its own screen.");
      to = t;
    }
    setLink(ctx.doc, p.data.nodeId, to?.id ?? null, LOCAL);
    return { ok: true, status: to ? `Linked to ${to.name}` : "Link removed" };
  },

  /**
   * A copy of the screen named "<screen> · <state>", in the same make, directly below the screen and its earlier
   * variants (same left), paged after them: duplicate, joinMake, rename, move, setPages in one LOCAL transaction.
   */
  "app.addState"(raw: unknown, ctx: AppIntentCtx): MakerActResult & { frameId?: string } {
    const p = AddState.safeParse(raw);
    if (!p.success) return bad(p.error);
    const parent = screenOf(ctx.doc, ctx.makeId, p.data.frameId);
    if (typeof parent === "string") return fail(parent);
    if (parent.locked) return fail("Unlock the screen to add a state.");
    // duplicate refuses a frame in a locked group; say so instead of throwing (audit 2026-12-15).
    if (containerLockProblem(ctx.doc, parent.parentId)) return fail("Unlock the group to add a state.");
    const all = makeFrames(ctx.doc, ctx.makeId);
    if (all.some((f) => f.locked)) return fail("Unlock every screen of this flow to add a state.");
    const place = statePlacement(all, parent, p.data.state);
    const label = STATE_LABEL[p.data.state].toLowerCase();
    const have = all.find((f) => f.name === place.name);
    if (have) return fail(`${splitStateName(place.name).base} already has ${/^[aeiou]/.test(label) ? "an" : "a"} ${label} state.`);
    let copyId = "";
    ctx.doc.transact(() => {
      copyId = duplicate(ctx.doc, [parent.id], LOCAL)[0]!;
      const copy = getFrame(ctx.doc, copyId)!;
      joinMake(ctx.doc, copyId, ctx.makeId, all.length, LOCAL);
      rename(ctx.doc, copyId, place.name, LOCAL);
      moveBy(ctx.doc, [copyId], place.left - copy.left, place.top - copy.top, LOCAL);
      setPages(ctx.doc, place.order.map((x) => (x === "new" ? copyId : x)), LOCAL);
    }, LOCAL);
    return { ok: true, status: `Added ${place.name}`, frameId: copyId };
  },

  /** A library item as a reference card to the left of the screen, top-aligned, at the nearest free spot. */
  "app.placeReference"(raw: unknown, ctx: AppIntentCtx): MakerActResult {
    const p = PlaceReference.safeParse(raw);
    if (!p.success) return bad(p.error);
    const f = screenOf(ctx.doc, ctx.makeId, p.data.frameId);
    if (typeof f === "string") return fail(f);
    const { item } = p.data;
    const cw = item.width ?? 400;
    const ch = item.height ?? 500;
    const h = Math.min(f.height, Math.round((REF_W * ch) / cw));
    placeItemFree(
      ctx.doc,
      {
        itemId: item.id,
        itemKind: item.kind,
        x: f.left - f.width / 2 - REF_GAP - REF_W / 2,
        y: f.top - f.height / 2 + h / 2,
        width: REF_W,
        height: h,
        name: item.title || "Reference",
        cache: { title: item.title, cover: item.cover, width: cw, height: ch },
      },
      LOCAL,
    );
    return { ok: true, status: `Reference placed beside ${f.name}` };
  },

  /** Opens the local player (no doc write) on the given screen, else on the flow's first screen. */
  "app.play"(raw: unknown, ctx: AppIntentCtx): MakerActResult {
    const p = Play.safeParse(raw ?? {});
    if (!p.success) return bad(p.error);
    const screens = makeFrames(ctx.doc, ctx.makeId).filter((f) => f.makeType === "app-screen");
    const start = (p.data.frameId && screens.find((f) => f.id === p.data.frameId)) || screens[0];
    if (!start) return fail("This flow has no screens.");
    appPlayer.open({ canvasId: ctx.canvasId, makeId: ctx.makeId, startFrameId: start.id });
    return { ok: true, status: `Playing from ${start.name}` };
  },

  async "app.exportFlow"(raw: unknown, ctx: AppIntentCtx): Promise<MakerActResult> {
    const p = ExportFlow.safeParse(raw ?? {});
    if (!p.success) return bad(p.error);
    if (!ctx.exportFlow) return fail("Export is not available here.");
    try {
      return { ok: true, status: await ctx.exportFlow(p.data.format, p.data.scale) };
    } catch (e) {
      return fail(e instanceof Error ? e.message : "The flow sheet did not export.");
    }
  },
} as const;
