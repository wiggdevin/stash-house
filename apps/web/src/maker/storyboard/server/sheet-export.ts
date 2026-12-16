import type { StoreScope } from "@stash/schema";
/**
 * Storyboard contact sheet export (S1, server only): headless Chromium loads `/export/storyboard/...` (loopback, scripts
 * off) once, screenshots it (PNG) or prints it (PDF), and the make records the file as an output named `sheet-…`, which
 * make-save uses as the storyboard's cover.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MakeStore, getStore, makePath } from "@stash/data";
import { ExportLimitError, renderPage } from "@stash/maker/export";
import { SHEET_OUTPUT_PREFIX, StoryboardSpecSchema, type Make, type MakeOutput, type StoryboardSpec } from "@stash/schema";
import { readMakeFrames, type FrameSnapshot } from "@/library/server/export/frame-source";
import { MakeExportError, readyForOutput } from "@/library/server/export/make-export";
import { sheetProvenance } from "@/library/server/export/sheet-provenance";
import { holdSheetSnapshot, withHeld } from "@/maker/motion/server/snapshots";
import { sheetGeometry } from "../sheet";

/** make.spec of a storyboard (sheet settings); a missing or older spec reads as the defaults. */
export function sheetSpec(make: Pick<Make, "spec">): StoryboardSpec {
  const r = StoryboardSpecSchema.safeParse(make.spec ?? {});
  return r.success ? r.data : StoryboardSpecSchema.parse({});
}

export function sheetPageUrl(origin: string, canvasId: string, makeId: string, scale: 1 | 2, snap?: string): string {
  const url = new URL(`/export/storyboard/${encodeURIComponent(canvasId)}/${encodeURIComponent(makeId)}`, origin);
  if (scale === 2) url.searchParams.set("scale", "2");
  if (snap) url.searchParams.set("snap", snap);
  return url.toString();
}

export type SheetDeps = {
  render?: typeof renderPage;
  read?: (canvasId: string, makeId: string) => Promise<FrameSnapshot[]>;
  makes?: MakeStore;
  now?: () => Date;
};

export async function exportSheet(storeScope: StoreScope, make: Make, input: { format: "png" | "pdf"; scale?: 1 | 2 }, origin: string, deps: SheetDeps = {}): Promise<{ make: Make; output: MakeOutput }> {
  if (make.makeType !== "storyboard") throw new MakeExportError("only a storyboard has a contact sheet", 404);
  const makes = deps.makes ?? new MakeStore(getStore(storeScope));
  const frames = await (deps.read ?? readMakeFrames)(make.canvasId, make.id);
  if (!frames.length) throw new MakeExportError("the storyboard has no shots on its canvas", 404);
  const scale = input.scale ?? 1;
  const spec = sheetSpec(make);
  const first = frames[0]!.frame;
  const g = sheetGeometry({ n: frames.length, columns: spec.columns, aspect: first.height / first.width, showCaptions: spec.showCaptions, scale });
  // The page draws this one read of the frames, title and spec (verify R1), so the PNG shows exactly what the
  // provenance below records, whatever is edited (or edited and undone) while Chromium works.
  const token = holdSheetSnapshot("storyboard", make.canvasId, make.id, { title: make.title, spec, frames });
  const result = await withHeld(token, () =>
    (deps.render ?? renderPage)({ url: sheetPageUrl(origin, make.canvasId, make.id, scale, token), width: g.width, height: g.height, format: input.format, scale, javaScript: false }),
  );
  if (result.bytes.byteLength === 0) throw new ExportLimitError("the export produced no bytes");
  const provenance = sheetProvenance(frames);
  const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const { abs, mediaPath } = makePath(make.id, `${SHEET_OUTPUT_PREFIX}${stamp}-${scale}x.${input.format}`,storeScope);
  // The make can be deleted while Chromium works (no render job guards a sheet): writing then would recreate its
  // folder with an orphan file. No await from this check to addOutput, so nothing can delete it in between (audit wave 3).
  if (!makes.get(make.id)) throw new MakeExportError("the storyboard was deleted during the export", 404);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, result.bytes);
  try {
    readyForOutput(makes, make);
    const next = makes.addOutput(make.id, {
      kind: input.format,
      media: { root: "store", path: mediaPath },
      width: input.format === "pdf" ? g.width : g.width * scale,
      height: input.format === "pdf" ? g.height : g.height * scale,
      bytes: result.bytes.byteLength,
      provenance,
    });
    return { make: next, output: next.outputs[next.outputs.length - 1]! };
  } catch (e) {
    rmSync(abs, { force: true });
    throw e;
  }
}
