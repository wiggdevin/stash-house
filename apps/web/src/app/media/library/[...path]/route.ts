import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { dataHome } from "@stash/data/config";
import { serveMedia } from "@/library/server/serve-media";

async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  return serveMedia(dataHome(), (await ctx.params).path, req);
}
const HEAD = GET;

const scopedGET = scopedRoute("/media/library/[...path]", "GET", GET);
export { scopedGET as GET };

const scopedHEAD = scopedRoute("/media/library/[...path]", "HEAD", HEAD);
export { scopedHEAD as HEAD };

export const OPTIONS = scopedOptions("/media/library/[...path]");
