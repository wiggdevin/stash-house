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
  makeId: string;
  focus?: (ids: string[]) => void;
  exportFlow?: (format: "png" | "pdf", scale: 1 | 2) => Promise<string>;
}

const id = z.string().min(1).max(100);
const FocusScreen = z.strictObject({ frameId: id });
const Link = z.strictObject({ nodeId: id, toFrameId: id.nullable() });
const AddState = z.strictObject({ frameId: id, state: z.enum(APP_STATES) });
const PlaceReference = z.strictObject({
  frameId: id,
  item: z.strictObject({
    id, kind: ItemKindSchema, title: z.string().max(300).default(""), cover: z.string().max(2000).nullable().default(null),
    width: z.number().positive().max(20000).nullable().default(null), height: z.number().positive().max(20000).nullable().default(null),
  }),
});
const Play = z.strictObject({ frameId: id.optional() });
const ExportFlow = z.strictObject({ format: z.enum(["png", "pdf"]).default("png"), scale: z.union([z.literal(1), z.literal(2)]).default(1) });

const fail = (reason: string): MakerActResult => ({ ok: false, reason });
const parse = <T, R extends MakerActResult = MakerActResult>(schema: z.ZodType<T>, raw: unknown, run: (data: T) => R): R | MakerActResult => {
  const p = schema.safeParse(raw);
  return p.success ? run(p.data) : fail(p.error.issues[0]?.message ? `That does not fit: ${p.error.issues[0].message}.` : "That does not fit an app screen.");
};
const screenOf = (doc: Y.Doc, makeId: string, frameId: string): FrameNode | null => {
  const f = getFrame(doc, frameId);
  return f && f.makeType === "app-screen" && f.makeId === makeId ? f : null;
};
const MISSING = "That screen is no longer in this flow.";

export const appIntents = {
  "app.focusScreen": (raw: unknown, ctx: AppIntentCtx): MakerActResult =>
    parse(FocusScreen, raw, ({ frameId }) => {
      const f = screenOf(ctx.doc, ctx.makeId, frameId);
      if (!f) return fail(MISSING);
      if (!ctx.focus) return fail("Screens cannot be selected here.");
      ctx.focus([f.id]);
      return { ok: true, status: f.name };
    }),

  "app.link": (raw: unknown, ctx: AppIntentCtx): MakerActResult =>
    parse(Link, raw, ({ nodeId, toFrameId }) => {
      const node = get<{ parentId?: string | null; locked?: boolean }>(ctx.doc, "artboards", nodeId);
      const from = node?.parentId ? screenOf(ctx.doc, ctx.makeId, node.parentId) : null;
      if (!node || !from) return fail("Select a layer on a screen of this flow.");
      if (node.locked || from.locked) return fail("Unlock the layer to link it.");
      const to = toFrameId ? screenOf(ctx.doc, ctx.makeId, toFrameId) : null;
      if (toFrameId && !to) return fail(MISSING);
      if (to?.id === from.id) return fail("A layer cannot link to its own screen.");
      setLink(ctx.doc, nodeId, to?.id ?? null, LOCAL);
      return { ok: true, status: to ? `Linked to ${to.name}` : "Link removed" };
    }),

  "app.addState": (raw: unknown, ctx: AppIntentCtx): MakerActResult & { frameId?: string } =>
    parse(AddState, raw, ({ frameId, state }) => {
      const parent = screenOf(ctx.doc, ctx.makeId, frameId);
      if (!parent) return fail(MISSING);
      if (parent.locked) return fail("Unlock the screen to add a state.");
      if (containerLockProblem(ctx.doc, parent.parentId)) return fail("Unlock the group to add a state.");
      const all = makeFrames(ctx.doc, ctx.makeId);
      if (all.some((f) => f.locked)) return fail("Unlock every screen of this flow to add a state.");
      const place = statePlacement(all, parent, state);
      const label = STATE_LABEL[state].toLowerCase();
      if (all.some((f) => f.name === place.name)) return fail(`${splitStateName(place.name).base} already has ${/^[aeiou]/.test(label) ? "an" : "a"} ${label} state.`);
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
    }),

  "app.placeReference": (raw: unknown, ctx: AppIntentCtx): MakerActResult =>
    parse(PlaceReference, raw, ({ frameId, item }) => {
      const f = screenOf(ctx.doc, ctx.makeId, frameId);
      if (!f) return fail(MISSING);
      const cw = item.width ?? 400, ch = item.height ?? 500, h = Math.min(f.height, Math.round((240 * ch) / cw));
      placeItemFree(ctx.doc, {
        itemId: item.id, itemKind: item.kind, x: f.left - f.width / 2 - 200, y: f.top - f.height / 2 + h / 2,
        width: 240, height: h, name: item.title || "Reference", cache: { title: item.title, cover: item.cover, width: cw, height: ch },
      }, LOCAL);
      return { ok: true, status: `Reference placed beside ${f.name}` };
    }),

  "app.play": (raw: unknown, ctx: AppIntentCtx): MakerActResult =>
    parse(Play, raw ?? {}, ({ frameId }) => {
      const screens = makeFrames(ctx.doc, ctx.makeId).filter((f) => f.makeType === "app-screen");
      const start = (frameId && screens.find((f) => f.id === frameId)) || screens[0];
      if (!start) return fail("This flow has no screens.");
      appPlayer.open({ canvasId: ctx.canvasId, makeId: ctx.makeId, startFrameId: start.id });
      return { ok: true, status: `Playing from ${start.name}` };
    }),

  async "app.exportFlow"(raw: unknown, ctx: AppIntentCtx): Promise<MakerActResult> {
    const p = ExportFlow.safeParse(raw ?? {});
    if (!p.success) return fail(p.error.issues[0]?.message ? `That does not fit: ${p.error.issues[0].message}.` : "That does not fit an app screen.");
    if (!ctx.exportFlow) return fail("Export is not available here.");
    try { return { ok: true, status: await ctx.exportFlow(p.data.format, p.data.scale) }; }
    catch (e) { return fail(e instanceof Error ? e.message : "The flow sheet did not export."); }
  },
} as const;
