import * as Y from "yjs";
import * as core from "./ops.ts";
import { ROOT_MAPS } from "./schema.ts";

export * from "./schema.ts";
export * from "./ops.ts";
export { slotNodeId, uuidv7 } from "./ids.ts";
export * from "./slot-plan.ts";
export * from "./document.ts";
export * from "./agent-ops.ts";
export {
  NODE_REMOVAL_INVERSE_KIND, NODE_REMOVAL_INVERSE_VERSION, nodeRemovalInverseProblem, parseNodeRemovalInverse,
  previewRestoreRemovedNodes, restoreRemovedNodes,
  type NodeRemovalInverse, type NodeRestoreConflict, type NodeRestoreConflictCode, type RemovalContainer, type RemovalGroup,
  type RemovalUnparented, type RemovedNode, type RestoreRemovedNodesOptions, type RestoreRemovedNodesPreview, type RestoreRemovedNodesResult,
} from "./removal-inverse.ts";
export * from "./edit-inverse.ts";
export * from "./scope.ts";
export * from "./validate.ts";
export * from "./maker-ops.ts";
export * from "./card-ops.ts";
export * from "./frame-still.ts";
export * from "./membership.ts";
export * from "./group-ops.ts";
export * from "./names.ts";
export * from "./exact-writes.ts";

export interface Viewport { x: number; y: number; zoom: number }
export function createCanvasDoc(): Y.Doc {
  const doc = new Y.Doc();
  for (const name of ROOT_MAPS) doc.getMap(name);
  return doc;
}
export const ops = {
  placeItem: core.placeItem, moveNodes: core.moveBy, resizeNode: core.resizeNode,
  setNodeTransform: core.setNodeTransform, duplicateNodes: core.duplicateNodes,
  getNodeSnapshots: core.getNodeSnapshots, restoreNodeSnapshots: core.restoreNodeSnapshots,
  pinWidgetPanel: core.pinWidgetPanel, updateLivePanel: core.updateLivePanel,
  setView: core.setView, setDisplay: core.setDisplay, explode: core.explode,
  detach: core.detach, deleteNodes: core.remove, listItemNodes: core.listItemNodes,
};
