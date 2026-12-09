import { requestStoreScope } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * GET /api/web-references/:setId/:index/thumb: the 440 px screenshot of one result, fetched from the Awwwards image
 * host once (fetch-image.ts rules) and cached beside the set. The browser never loads a third-party URL.
 */
import { resultParams, webRefError } from "@/maker/web-refs/route-kit";
import { webRefThumb } from "@/maker/web-refs/service";
import { guarded, rejectForeignCaller, safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ setId: string; index: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  try {
    const p = await ctx.params;
    const { setId, index } = resultParams(safeDecode(p.setId), safeDecode(p.index));
    const img = await webRefThumb(setId, index,requestStoreScope(req));
    return new Response(Buffer.from(img.bytes), {
      headers: { "content-type": img.mime, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
    });
  } catch (e) {
    return webRefError(e);
  }
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/web-references/[setId]/[index]/thumb", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/web-references/[setId]/[index]/thumb");
