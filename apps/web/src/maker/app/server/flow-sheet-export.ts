import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MakeStore, getStore, makePath } from "@stash/data";
import { ExportLimitError, renderPage } from "@stash/maker/export";
import { SHEET_OUTPUT_PREFIX, type Make, type MakeOutput, type StoreScope } from "@stash/schema";
import { readMakeFrames, type FrameSnapshot } from "@/library/server/export/frame-source";
import { MakeExportError, readyForOutput } from "@/library/server/export/make-export";
import { sheetProvenance } from "@/library/server/export/sheet-provenance";
import { holdSheetSnapshot, withHeld } from "@/maker/motion/server/snapshots";
import { flowSheetLayout } from "../sheet";

export async function exportFlowSheet(
  storeScope: StoreScope,
  make: Make,
  input: { format: "png" | "pdf"; scale?: 1 | 2 },
  origin: string,
  deps: { render?: typeof renderPage; read?: (canvasId: string, makeId: string) => Promise<FrameSnapshot[]>; makes?: MakeStore; now?: () => Date } = {},
): Promise<{ make: Make; output: MakeOutput }> {
  if (make.makeType !== "app-screen") throw new MakeExportError("only app screens have a flow sheet", 404);
  const makes = deps.makes ?? new MakeStore(getStore(storeScope));
  const frames = await (deps.read ?? readMakeFrames)(make.canvasId, make.id);
  if (!frames.length) throw new MakeExportError("the make has no screens on its canvas", 404);
  const scale = input.scale ?? 1;
  const g = flowSheetLayout(frames, scale);
  const token = holdSheetSnapshot("app-flow", make.canvasId, make.id, { title: make.title, frames });
  const url = new URL(`/export/app-flow/${encodeURIComponent(make.canvasId)}/${encodeURIComponent(make.id)}`, origin);
  if (scale === 2) url.searchParams.set("scale", "2");
  url.searchParams.set("snap", token);
  const result = await withHeld(token, () => (deps.render ?? renderPage)({ url: url.toString(), width: g.width, height: g.height, format: input.format, scale, javaScript: false }));
  if (result.bytes.byteLength === 0) throw new ExportLimitError("the export produced no bytes");
  const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const { abs, mediaPath } = makePath(make.id, `${SHEET_OUTPUT_PREFIX}${stamp}-${scale}x.${input.format}`, storeScope);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, result.bytes);
  readyForOutput(makes, make);
  const next = makes.addOutput(make.id, {
    kind: input.format, media: { root: "store", path: mediaPath },
    width: input.format === "pdf" ? g.width : g.width * scale, height: input.format === "pdf" ? g.height : g.height * scale,
    bytes: result.bytes.byteLength, provenance: sheetProvenance(frames),
  });
  return { make: next, output: next.outputs.at(-1)! };
}
