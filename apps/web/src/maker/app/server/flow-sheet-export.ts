import type { Make, StoreScope } from "@stash/schema";
import { renderSheetExport, type SheetDeps } from "@/maker/storyboard/server/sheet-export";
import { flowSheetLayout } from "../sheet";

export const exportFlowSheet = (storeScope: StoreScope, make: Make, input: { format: "png" | "pdf"; scale?: 1 | 2 }, origin: string, deps: SheetDeps = {}) =>
  renderSheetExport({
    storeScope, make, makeType: "app-screen", badType: "only app screens have a flow sheet", noFrames: "the make has no screens on its canvas",
    kind: "app-flow", route: "app-flow", input, origin, deps, plan: (frames, scale) => flowSheetLayout(frames, scale),
  });
