import { BatchSavesInputSchema } from "@stash/schema";
import { BatchSavesError, copyOrMoveSaves, deleteSavedItems, deleteUploads, previewDeleteSaves, removeBoardSaves, uploadPathsOf } from "@stash/data";
import { jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/saves/batch";
export const POST = jsonRoute(path, "POST", BatchSavesInputSchema, (input, req) => {
  const store = storeOf(req);
  try {
    if (input.action === "remove") return Response.json(removeBoardSaves(store, input));
    if (input.action === "previewDelete") return Response.json(previewDeleteSaves(store, input));
    if (input.action !== "delete") return Response.json(copyOrMoveSaves(store, { ...input, move: input.action === "move" }));
    const { deleted, removedSaves, items } = deleteSavedItems(store, input);
    const paths = [...new Set(items.flatMap(uploadPathsOf))];
    try { if (paths.length) deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); }
    return Response.json({ deleted, removedSaves });
  } catch (e) { if (e instanceof BatchSavesError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
});
export const OPTIONS = scopedOptions(path);
