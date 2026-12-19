import { BatchSavesInputSchema } from "@stash/schema";
import {
  BatchSavesError, copyOrMoveSaves, copyOrMoveSavesWithChange, deleteSavedItems, deleteSavedItemsWithChange, deleteUploads,
  isStoreChangeEmpty, previewDeleteSaves, removeBoardSaves, removeBoardSavesWithChange, uploadPathsOf,
} from "@stash/data";
import { jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../../_agent-receipt";

const path = "/api/saves/batch";
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// An agent run gets the same results plus one exact typed change per call, recorded on its receipt. Agent deletes
// keep their uploads, so an undo can restore the items with their media.
export const POST = jsonRoute(path, "POST", BatchSavesInputSchema, (input, req) => {
  const store = storeOf(req);
  const agent = agentRunIdOf(req) !== null;
  try {
    if (input.action === "remove") {
      if (!agent) return Response.json(removeBoardSaves(store, input));
      const { change, ...res } = removeBoardSavesWithChange(store, input);
      if (!isStoreChangeEmpty(change)) recordAgentChange(req, change, `Removed ${plural(change.rows.saves.length, "save")}`);
      return Response.json(res);
    }
    if (input.action === "previewDelete") return Response.json(previewDeleteSaves(store, input));
    if (input.action !== "delete") {
      const move = input.action === "move";
      if (!agent) return Response.json(copyOrMoveSaves(store, { ...input, move }));
      const { change, ...res } = copyOrMoveSavesWithChange(store, { ...input, move });
      const added = change.rows.saves.filter((d) => d.before === null).length;
      if (!isStoreChangeEmpty(change)) recordAgentChange(req, change, `${move ? "Moved" : "Copied"} ${plural(added, "save")}`);
      return Response.json(res);
    }
    if (agent) {
      const { change, deleted, removedSaves, items } = deleteSavedItemsWithChange(store, input);
      if (!isStoreChangeEmpty(change)) {
        recordAgentChange(req, change, items.length === 1 ? `Deleted item "${items[0]!.title}"` : `Deleted ${plural(items.length, "item")}`);
      }
      return Response.json({ deleted, removedSaves });
    }
    const { deleted, removedSaves, items } = deleteSavedItems(store, input);
    const paths = [...new Set(items.flatMap(uploadPathsOf))];
    try { if (paths.length) deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); }
    return Response.json({ deleted, removedSaves });
  } catch (e) { if (e instanceof BatchSavesError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
});
export const OPTIONS = scopedOptions(path);
