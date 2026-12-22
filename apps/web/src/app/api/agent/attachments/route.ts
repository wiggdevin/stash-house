import { z } from "zod";
import { apiRoute, parseJson, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { isJsonRequest } from "@/library/server/http";
import { ephemeralErrorResponse, publicInfo, readImageForm } from "@/ephemeral/http";
import { promoteQueryToAttachment, putEphemeral } from "@/ephemeral/media";

export const dynamic = "force-dynamic";
const path = "/api/agent/attachments";
const PromoteSchema = z.strictObject({ imageQueryId: z.string().min(1).max(80) });

/**
 * A chat attachment: multipart `file`, or JSON `{imageQueryId}` to promote a still-valid search image ("Ask"). Answers
 * an opaque `attachmentId` for ChatRequest.attachments. The image is held until the run that takes it ends, or an hour.
 */
export const POST = apiRoute(path, "POST", async (req) => {
  const scope = requestStoreScope(req);
  if (isJsonRequest(req)) {
    const body = await parseJson(req, PromoteSchema, 4 * 1024);
    if (!body.ok) return body.res;
    try {
      const held = promoteQueryToAttachment(scope, body.data.imageQueryId);
      return Response.json({ attachmentId: held.handle, ...publicInfo(held) }, { status: 201, headers: { "cache-control": "no-store" } });
    } catch (e) { return ephemeralErrorResponse(e); }
  }
  const body = await readImageForm(req);
  if (!body.ok) return body.res;
  try {
    const held = putEphemeral(scope, "attachment", body.bytes);
    return Response.json({ attachmentId: held.handle, ...publicInfo(held) }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (e) { return ephemeralErrorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
