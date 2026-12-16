import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/assistant/saves `{url, boardId?, title?, pageUrl?}` → `{id, href, boardId, duplicate}`. The server fetches
 * one public image (assistant-server/fetch-image.ts). Off unless STASH_ASSISTANT_SAVE_URL=1 (503). */
import { guarded, readJson } from "@/library/server/http";
import { withAssistant } from "@/assistant-server/guard";
import { saveImageUrl } from "@/assistant-server/saves";

export const dynamic = "force-dynamic";

async function handlePOST(req: Request) {
  return withAssistant(req, "saves:create", "save_image_url", async ({ store, credential }) => {
    const out = await saveImageUrl(store, credential, await readJson(req, 8 * 1024));
    return Response.json(out.body, { status: out.status });
  });
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/assistant/saves", "POST", POST);
export { scopedPOST as POST };
export const OPTIONS = scopedOptions("/api/assistant/saves");
