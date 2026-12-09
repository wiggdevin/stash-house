import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { storeMediaHome } from "@stash/data/config";
import { existsSync } from "node:fs";
import { serveMedia } from "@/library/server/serve-media";

async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const root = storeMediaHome();
  if (!existsSync(root)) return new Response(null, { status: 404 });
  return serveMedia(root, (await ctx.params).path, req);
}
const HEAD = GET;

const scopedGET = scopedRoute("/media/store/[...path]", "GET", GET);
export { scopedGET as GET };

const scopedHEAD = scopedRoute("/media/store/[...path]", "HEAD", HEAD);
export { scopedHEAD as HEAD };

export const OPTIONS = scopedOptions("/media/store/[...path]");
