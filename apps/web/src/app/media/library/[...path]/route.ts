import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { dataHome } from "@stash/data/config";
import { requestStoreScope } from "@/lib/auth/context";
import { serveMedia } from "@/library/server/serve-media";
import { libraryPinned } from "@/library/server/media-version";

async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  return serveMedia(dataHome(), (await ctx.params).path, req, { root: "library", workspaceId: requestStoreScope(req).workspaceId, pinned: (v, file) => libraryPinned(v, file.mtimeMs) });
}
const HEAD = GET;

const scopedGET = scopedRoute("/media/library/[...path]", "GET", GET);
export { scopedGET as GET };

const scopedHEAD = scopedRoute("/media/library/[...path]", "HEAD", HEAD);
export { scopedHEAD as HEAD };

export const OPTIONS = scopedOptions("/media/library/[...path]");
