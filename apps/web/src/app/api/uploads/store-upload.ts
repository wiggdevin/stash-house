/**
 * The one way an upload route stores bytes (POST /api/uploads and POST /api/uploads/from-url): the old-upload sweep,
 * `saveUpload` (type from the bytes, server-made name, the uploads folder) and the 201 `UploadResponse`.
 */
import type { UploadResponse } from "@stash/schema";
import { UploadError, saveUpload, getStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
import { sweepUploadsSometimes } from "@/library/server/upload-sweep";

export function storeUpload(req: Request, bytes: Uint8Array): Response {
  sweepUploadsSometimes(requestStoreScope(req));
  try {
    const saved = saveUpload(bytes, getStore(requestStoreScope(req)));
    const body: UploadResponse = { media: { root: "store", path: saved.path }, kind: saved.kind, bytes: saved.bytes, mime: saved.mime };
    return Response.json(body, { status: 201 });
  } catch (e) {
    if (e instanceof UploadError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}
