import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** GET /export/font/<inter-latin|inter-latin-ext>.woff2: Inter Variable for the frame export page. Owner: Maker-B. */
import { guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { interFont } from "@/library/server/export/inter-font";

type Ctx = { params: Promise<{ file: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const bytes = interFont(safeDecode((await ctx.params).file));
  if (!bytes) return notFound("unknown font");
  return new Response(new Uint8Array(bytes), {
    headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" },
  });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/export/font/[file]", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/export/font/[file]");
