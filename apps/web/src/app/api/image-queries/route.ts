import { apiRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { ephemeralErrorResponse, publicInfo, readImageForm } from "@/ephemeral/http";
import { putEphemeral } from "@/ephemeral/media";

export const dynamic = "force-dynamic";
const path = "/api/image-queries";

/** Search by image: holds the image for a short time and answers an opaque `imageQueryId`. Never an item or upload. */
export const POST = apiRoute(path, "POST", async (req) => {
  const body = await readImageForm(req);
  if (!body.ok) return body.res;
  try {
    const held = putEphemeral(requestStoreScope(req), "query", body.bytes);
    return Response.json({ imageQueryId: held.handle, ...publicInfo(held) }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (e) { return ephemeralErrorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
