import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MakeStore, getStore, makePath } from "@stash/data";
import { ExportLimitError, renderPage } from "@stash/maker/export";
import { SHEET_OUTPUT_PREFIX, StoryboardSpecSchema, type Make, type MakeOutput, type StoreScope, type StoryboardSpec } from "@stash/schema";
import { readMakeFrames, type FrameSnapshot } from "@/library/server/export/frame-source";
import { MakeExportError, readyForOutput } from "@/library/server/export/make-export";
import { sheetProvenance } from "@/library/server/export/sheet-provenance";
import { holdSheetSnapshot, withHeld } from "@/maker/motion/server/snapshots";
import { sheetGeometry } from "../sheet";

export const sheetSpec = (make: Pick<Make, "spec">): StoryboardSpec => { const r = StoryboardSpecSchema.safeParse(make.spec ?? {}); return r.success ? r.data : StoryboardSpecSchema.parse({}); };
export type SheetDeps = { render?: typeof renderPage; read?: (canvasId: string, makeId: string) => Promise<FrameSnapshot[]>; makes?: MakeStore; now?: () => Date };

export async function renderSheetExport(opts: {
  storeScope: StoreScope; make: Make; makeType: "storyboard" | "app-screen"; badType: string; noFrames: string;
  kind: "storyboard" | "app-flow"; route: string; input: { format: "png" | "pdf"; scale?: 1 | 2 }; origin: string; deps: SheetDeps;
  plan: (frames: FrameSnapshot[], scale: 1 | 2) => { width: number; height: number; spec?: StoryboardSpec };
  deletedMsg?: string;
}): Promise<{ make: Make; output: MakeOutput }> {
  const { storeScope, make, input, origin, deps } = opts;
  if (make.makeType !== opts.makeType) throw new MakeExportError(opts.badType, 404);
  const makes = deps.makes ?? new MakeStore(getStore(storeScope)), frames = await (deps.read ?? readMakeFrames)(make.canvasId, make.id);
  if (!frames.length) throw new MakeExportError(opts.noFrames, 404);
  const scale = input.scale ?? 1, g = opts.plan(frames, scale);
  const token = holdSheetSnapshot(opts.kind, make.canvasId, make.id, { title: make.title, ...(g.spec ? { spec: g.spec } : {}), frames });
  const url = new URL(`/export/${opts.route}/${encodeURIComponent(make.canvasId)}/${encodeURIComponent(make.id)}`, origin);
  if (scale === 2) url.searchParams.set("scale", "2");
  url.searchParams.set("snap", token);
  const result = await withHeld(token, () => (deps.render ?? renderPage)({ url: url.toString(), width: g.width, height: g.height, format: input.format, scale, javaScript: false }));
  if (!result.bytes.byteLength) throw new ExportLimitError("the export produced no bytes");
  const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const { abs, mediaPath } = makePath(make.id, `${SHEET_OUTPUT_PREFIX}${stamp}-${scale}x.${input.format}`, storeScope);
  if (opts.deletedMsg && !makes.get(make.id)) throw new MakeExportError(opts.deletedMsg, 404);
  mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, result.bytes);
  try {
    readyForOutput(makes, make);
    const k = input.format === "pdf" ? 1 : scale;
    const next = makes.addOutput(make.id, { kind: input.format, media: { root: "store", path: mediaPath }, width: g.width * k, height: g.height * k, bytes: result.bytes.byteLength, provenance: sheetProvenance(frames) });
    return { make: next, output: next.outputs.at(-1)! };
  } catch (e) { if (opts.deletedMsg) rmSync(abs, { force: true }); throw e; }
}

export const exportSheet = (storeScope: StoreScope, make: Make, input: { format: "png" | "pdf"; scale?: 1 | 2 }, origin: string, deps: SheetDeps = {}) =>
  renderSheetExport({
    storeScope, make, makeType: "storyboard", badType: "only a storyboard has a contact sheet", noFrames: "the storyboard has no shots on its canvas",
    kind: "storyboard", route: "storyboard", input, origin, deps, deletedMsg: "the storyboard was deleted during the export",
    plan: (frames, scale) => {
      const spec = sheetSpec(make), first = frames[0]!.frame;
      return { ...sheetGeometry({ n: frames.length, columns: spec.columns, aspect: first.height / first.width, showCaptions: spec.showCaptions, scale }), spec };
    },
  });
