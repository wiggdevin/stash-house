import { requestStoreScope } from "@/lib/auth/context";
import { scopedOptions, sheetPageRoute } from "@/lib/api-kit";
import { frameFonts, posterLookup } from "@/library/server/export/frame-source";
import { flowSheetHtml } from "@/maker/app/sheet";

const path = "/export/app-flow/[canvasId]/[makeId]";
export const GET = sheetPageRoute(path, "app-flow", "app-screen", "unknown app screens", "the make has no screens on its canvas", (req, sheet, scale) => {
  const scope = requestStoreScope(req);
  return flowSheetHtml({ title: sheet.title, screens: sheet.frames, fonts: frameFonts(scope, sheet.frames.flatMap((s) => s.children)), posterOf: posterLookup(scope), scale });
});
export const OPTIONS = scopedOptions(path);
