import { makeSheetExportRoute, scopedOptions } from "@/lib/api-kit";
import { exportSheet } from "@/maker/storyboard/server/sheet-export";

const path = "/api/makes/[makeId]/storyboard/sheet";
export const POST = makeSheetExportRoute(path, "storyboard", "unknown storyboard", exportSheet);
export const OPTIONS = scopedOptions(path);
