import { BatchSavesInputSchema } from "@stash/schema";
import {
  BatchSavesError, copyOrMoveSaves, copyOrMoveSavesWithChange, deleteSavedItems, deleteSavedItemsWithChange, deleteUploads,
  isStoreChangeEmpty, previewDeleteSaves, removeBoardSaves, removeBoardSavesWithChange, uploadPathsOf,
} from "@stash/data";
import { jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, commitAgentChange, isAgentChangeRefused } from "../../_agent-receipt";

const path = "/api/saves/batch";
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// An agent run gets the same results plus one exact typed change per call, recorded on its receipt in the same
// transaction (the write does not commit without it). Agent deletes keep their uploads, so an undo can restore the
// items with their media.
export const POST = jsonRoute(path, "POST", BatchSavesInputSchema, (input, req) => {
  const store = storeOf(req);
  const agent = agentRunIdOf(req) !== null;
  try {
    if (input.action === "remove") {
      if (!agent) return Response.json(removeBoardSaves(store, input));
      const { change: _change, ...res } = commitAgentChange(req, store, () => removeBoardSavesWithChange(store, input), ({ change }) =>
        isStoreChangeEmpty(change) ? null : { change, label: `Removed ${plural(change.rows.saves.length, "save")}` });
      return Response.json(res);
    }
    if (input.action === "previewDelete") return Response.json(previewDeleteSaves(store, input));
    if (input.action !== "delete") {
      const move = input.action === "move";
      if (!agent) return Response.json(copyOrMoveSaves(store, { ...input, move }));
      const { change: _change, ...res } = commitAgentChange(req, store, () => copyOrMoveSavesWithChange(store, { ...input, move }), ({ change }) => {
        if (isStoreChangeEmpty(change)) return null;
        // A move counts the source saves that left (one whose item the destination already held merges into it); a
        // copy counts the saves it added.
        const n = change.rows.saves.filter((d) => (move ? d.after === null : d.before === null)).length;
        return { change, label: `${move ? "Moved" : "Copied"} ${plural(n, "save")}` };
      });
      return Response.json(res);
    }
    if (agent) {
      const { deleted, removedSaves } = commitAgentChange(req, store, () => deleteSavedItemsWithChange(store, input), ({ change, items }) =>
        isStoreChangeEmpty(change) ? null : { change, label: items.length === 1 ? `Deleted item "${items[0]!.title}"` : `Deleted ${plural(items.length, "item")}` });
      return Response.json({ deleted, removedSaves });
    }
    const { deleted, removedSaves, items } = deleteSavedItems(store, input);
    const paths = [...new Set(items.flatMap(uploadPathsOf))];
    try { if (paths.length) deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); }
    return Response.json({ deleted, removedSaves });
  } catch (e) {
    if (e instanceof BatchSavesError) return Response.json({ error: e.message }, { status: e.status });
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
