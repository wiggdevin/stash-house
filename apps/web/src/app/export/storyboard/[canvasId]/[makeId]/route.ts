import { requestStoreScope } from "@/lib/auth/context";
import { scopedOptions, sheetPageRoute } from "@/lib/api-kit";
import { frameFonts, posterLookup } from "@/library/server/export/frame-source";
import { sheetHtml } from "@/maker/storyboard/sheet";
import { sheetSpec } from "@/maker/storyboard/server/sheet-export";

const path = "/export/storyboard/[canvasId]/[makeId]";
export const GET = sheetPageRoute(path, "storyboard", "storyboard", "unknown storyboard", "the storyboard has no shots on its canvas", (req, sheet, scale) => {
  const scope = requestStoreScope(req);
  return sheetHtml({ title: sheet.title, frames: sheet.frames, spec: sheet.spec ?? sheetSpec({ spec: null }), fonts: frameFonts(scope, sheet.frames.flatMap((f) => f.children)), posterOf: posterLookup(scope), scale });
}, sheetSpec);
export const OPTIONS = scopedOptions(path);
