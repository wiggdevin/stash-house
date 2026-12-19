import type { UploadResponse } from "@stash/schema";
import { UploadError, getStore, saveUpload } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
import { sweepUploadsSometimes } from "@/library/server/upload-sweep";

export function storeUpload(req: Request, bytes: Uint8Array): Response {
  const scope = requestStoreScope(req);
  sweepUploadsSometimes(scope);
  try {
    const saved = saveUpload(bytes, getStore(scope));
    return Response.json({ media: { root: "store", path: saved.path }, kind: saved.kind, bytes: saved.bytes, mime: saved.mime } satisfies UploadResponse, { status: 201 });
  } catch (e) {
    if (e instanceof UploadError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}
