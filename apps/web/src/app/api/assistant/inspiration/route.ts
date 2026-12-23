import { AddInspirationInputSchema } from "@stash/schema";
import { errorResponse } from "@/agent-server/errors";
import { assistantRoute } from "@/assistant-server/guard";
import { addInspiration } from "@/inspiration/server/service";
import { badInput, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/assistant/inspiration";
/** Adds finds to a collection for the person to review. The library is untouched until they save. */
export const POST = assistantRoute(path, "POST", "saves:create", "collect_inspiration", async ({ store }, req) => {
  const parsed = AddInspirationInputSchema.safeParse(await readJson(req, 512 * 1024));
  if (!parsed.success) return badInput(parsed.error.issues);
  try {
    const { collection, added, left } = await addInspiration(store.scope, parsed.data);
    return Response.json({ id: collection.id, href: `/inspiration/${collection.id}`, added, left, count: collection.results.length }, { status: parsed.data.collectionId ? 200 : 201 });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
