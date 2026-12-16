import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/saves/batch (BatchSavesInputSchema): move, copy, remove, previewDelete or delete up to 500 saves of one
 * user board in one request and one transaction. No partial mutation. Errors are `{error}`: 400 bad body or source
 * as destination, 403 not allowed, 404 unknown user board, 409 Made board or a stale selection or delete preview.
 */
import { BatchSavesInputSchema } from "@stash/schema";
import {
  BatchSavesError, copyOrMoveSaves, deleteSavedItems, deleteUploads, getStore, previewDeleteSaves, removeBoardSaves, uploadPathsOf,
} from "@stash/data";
import { badInput, readJson, rejectForeignCaller, guarded } from "@/library/server/http";

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = BatchSavesInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data;
  const store = getStore(requestStoreScope(req));
  try {
    switch (input.action) {
      case "move":
      case "copy":
        return Response.json(copyOrMoveSaves(store, { ...input, move: input.action === "move" }));
      case "remove":
        return Response.json(removeBoardSaves(store, input));
      case "previewDelete":
        return Response.json(previewDeleteSaves(store, input));
      case "delete": {
        const { deleted, removedSaves, items } = deleteSavedItems(store, input);
        // File cleanup runs after the commit, as in DELETE /api/items/:id: a failure is logged, not a 500.
        const paths = [...new Set(items.flatMap(uploadPathsOf))];
        try {
          if (paths.length) deleteUploads(paths, store);
        } catch (e) {
          console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e);
        }
        return Response.json({ deleted, removedSaves });
      }
    }
  } catch (e) {
    if (e instanceof BatchSavesError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/saves/batch", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/saves/batch");
