import { MergeBoardsInputSchema, MergeImpactSchema } from "@stash/schema";
import { mergeBoards } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { boardToolRoute, scopedOptions } from "@/lib/api-kit";

const path = "/api/boards/[id]/merge";
export const POST = boardToolRoute(path, MergeBoardsInputSchema, (store, id, data, preview) => {
  if (readAuthConfig().mode === "google") store.assertOwner();
  return Response.json({ preview, impact: MergeImpactSchema.parse(mergeBoards(store, id, data, { preview })) });
});
export const OPTIONS = scopedOptions(path);
