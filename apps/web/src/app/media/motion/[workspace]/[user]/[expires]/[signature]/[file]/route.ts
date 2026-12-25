import { authorizedStoreMedia, getStore, isStoreAccessError, MediaPathError, workspaceMediaPath } from "@stash/data";
import { scopedOptions } from "@/lib/auth/route-boundary";
import { SIGNED_MEDIA_ROUTE, signedMediaRequest } from "@/lib/auth/signed-media";
import { sendMedia } from "@/library/server/serve-media";

export const dynamic = "force-dynamic";
const HEADERS = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const refuse = (status: number) => new Response(null, { status, headers: HEADERS });

/** Media for the Motion Studio's preview frame. The address is the permission (signed-media.ts), so no session is read here. */
async function read(req: Request): Promise<Response> {
  const grant = signedMediaRequest(req);
  if (!grant) return refuse(403);
  const { scope, path, expires } = grant;
  try {
    authorizedStoreMedia(getStore(scope), path);
    const res = await sendMedia(workspaceMediaPath(scope), path.split("/"), req);
    // The frame has no origin that could be named here. No cookie is read, so any page may have what the address opens.
    res.headers.set("access-control-allow-origin", "*");
    res.headers.set("referrer-policy", "no-referrer");
    if (res.status < 400) res.headers.set("cache-control", `private, max-age=${Math.max(0, expires - Math.ceil(Date.now() / 1000))}`);
    return res;
  } catch (e) {
    if (e instanceof MediaPathError || isStoreAccessError(e)) return refuse(e.status);
    console.warn("signed media read failed");
    return refuse(500);
  }
}
export { read as GET, read as HEAD };
export const OPTIONS = scopedOptions(SIGNED_MEDIA_ROUTE);
