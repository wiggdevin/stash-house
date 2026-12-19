import { apiRoute, requestStoreScope, safeDecode, scopedOptions } from "@/lib/api-kit";
import { resultParams, webRefError } from "@/maker/web-refs/route-kit";
import { webRefThumb } from "@/maker/web-refs/service";

export const dynamic = "force-dynamic";
const path = "/api/web-references/[setId]/[index]/thumb";
export const GET = apiRoute(path, "GET", async (req, ctx: { params: Promise<{ setId: string; index: string }> }) => {
  try {
    const p = await ctx.params, { setId, index } = resultParams(safeDecode(p.setId), safeDecode(p.index));
    const img = await webRefThumb(setId, index, requestStoreScope(req));
    return new Response(Buffer.from(img.bytes), {
      headers: { "content-type": img.mime, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
    });
  } catch (e) { return webRefError(e); }
});
export const OPTIONS = scopedOptions(path);
