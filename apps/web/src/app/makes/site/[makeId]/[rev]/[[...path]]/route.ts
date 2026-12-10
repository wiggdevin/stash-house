import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * GET/HEAD a built site file for the sandboxed preview iframe (Maker-D). Read-only; Host must be loopback or the configured remote open host
 * (rejectForeignHost: the opaque-origin iframe sends Sec-Fetch-Site cross-site, so rejectForeignCaller does not fit).
 * Answers with the strict CSP from docs/CONTRACT.md "Site rules", `X-Content-Type-Options: nosniff`, and
 * `Access-Control-Allow-Origin: *` on GET of the fonts, runtime scripts and scrub videos this rev names (the iframe's
 * requests carry Origin: null). Exact scope: allowAnyOrigin in maker/site/preview-serve.ts (review 2z W1).
 */
import { guarded } from "@/library/server/http";
import { rejectForeignHost } from "@/maker/server/stub";
import { servePreview } from "@/maker/site/preview-serve";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ makeId: string; rev: string; path?: string[] }> };

const handler = (head: boolean) =>
  guarded(async (req: Request, ctx: Ctx) => {
    const denied = rejectForeignHost(req);
    if (denied) return denied;
    return servePreview(req, await ctx.params, head);
  });

const GET = handler(false);
const HEAD = handler(true);

const scopedGET = scopedRoute("/makes/site/[makeId]/[rev]/[[...path]]", "GET", GET);
export { scopedGET as GET };

const scopedHEAD = scopedRoute("/makes/site/[makeId]/[rev]/[[...path]]", "HEAD", HEAD);
export { scopedHEAD as HEAD };

export const OPTIONS = scopedOptions("/makes/site/[makeId]/[rev]/[[...path]]");
