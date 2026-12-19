import { makeSheetExportRoute, scopedOptions } from "@/lib/api-kit";
import { exportFlowSheet } from "@/maker/app/server/flow-sheet-export";

const path = "/api/makes/[makeId]/app/flow-sheet";
export const POST = makeSheetExportRoute(path, "app-screen", "unknown app screens", exportFlowSheet);
export const OPTIONS = scopedOptions(path);
