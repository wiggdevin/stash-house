import { scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";
import { assistantRoute } from "@/assistant-server/guard";
import { saveImageUrl } from "@/assistant-server/saves";

export const dynamic = "force-dynamic";
const path = "/api/assistant/saves";
export const POST = assistantRoute(path, "POST", "saves:create", "save_image_url", async ({ store, credential }, req) => {
  const out = await saveImageUrl(store, credential, await readJson(req, 8 * 1024));
  return Response.json(out.body, { status: out.status });
});
export const OPTIONS = scopedOptions(path);
