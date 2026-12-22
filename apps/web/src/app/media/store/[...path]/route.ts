import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore, authorizedStoreMedia, workspaceMediaPath, MediaPathError } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
import { serveMedia } from "@/library/server/serve-media";
import { UPLOAD_PATH_PATTERN } from "@stash/schema";

async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const scope=requestStoreScope(req);
  const segments=(await ctx.params).path;
  // Catch-all params are already decoded; an encoded separator must not turn one segment into two.
  if(segments.some(segment=>segment.includes("/"))) return new Response(null,{status:404});
  try {
    authorizedStoreMedia(getStore(scope),segments.join("/"));
  } catch(error) {
    if(error instanceof MediaPathError) return new Response(null,{status:error.status});
    console.warn("store media read failed");
    return new Response(null,{status:500});
  }
  return serveMedia(workspaceMediaPath(scope),segments,req,{root:"store",workspaceId:scope.workspaceId,writeOnce:UPLOAD_PATH_PATTERN.test(segments.join("/"))});
}
const HEAD = GET;

const scopedGET = scopedRoute("/media/store/[...path]", "GET", GET);
export { scopedGET as GET };

const scopedHEAD = scopedRoute("/media/store/[...path]", "HEAD", HEAD);
export { scopedHEAD as HEAD };

export const OPTIONS = scopedOptions("/media/store/[...path]");
