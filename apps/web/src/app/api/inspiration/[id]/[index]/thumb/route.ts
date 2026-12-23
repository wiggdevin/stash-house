import { errorResponse } from "@/agent-server/errors";
import { resultIndex } from "@/inspiration/server/params";
import { inspirationThumb } from "@/inspiration/server/service";
import { apiRoute, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/inspiration/[id]/[index]/thumb";
export const GET = apiRoute(path, "GET", async (req, ctx: { params: Promise<{ id: string; index: string }> }) => {
  try {
    const p = await ctx.params, img = await inspirationThumb(requestStoreScope(req), safeDecode(p.id), resultIndex(p.index));
    return new Response(Buffer.from(img.bytes), {
      headers: { "content-type": img.mime, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
    });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
