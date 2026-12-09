import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/uploads (multipart/form-data, field `file`): store one image or video for a user item.
 * The type comes from the file's bytes; the name is server-made. Returns { media, kind, bytes, mime } (201).
 * The body is read through a counter and refused at the cap, whatever Content-Length says (or does not say).
 */
import { UPLOAD_MAX_BYTES, type UploadResponse } from "@stash/schema";
import { UploadError, saveUpload, getStore } from "@stash/data";
import { sweepUploadsSometimes } from "@/library/server/upload-sweep";
import { badInput, readCapped, rejectForeignCaller, guarded } from "@/library/server/http";

/** Room for the multipart boundary and part headers around the file. */
const FORM_OVERHEAD = 64 * 1024;
const BODY_MAX = UPLOAD_MAX_BYTES + FORM_OVERHEAD;
const tooLarge = () => Response.json({ error: "file too large" }, { status: 413 });

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= BODY_MAX)) return tooLarge(); // also refuses a non-numeric value
  const raw = await readCapped(req, BODY_MAX);
  if (!raw) return tooLarge();
  let form: FormData;
  try {
    form = await new Response(raw as Uint8Array<ArrayBuffer>, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return badInput("expected multipart/form-data with a file field");
  }
  const file = form.get("file");
  if (!(file instanceof Blob)) return badInput("file is required");
  if (file.size > UPLOAD_MAX_BYTES) return tooLarge();
  sweepUploadsSometimes(requestStoreScope(req));
  try {
    const saved = saveUpload(new Uint8Array(await file.arrayBuffer()), getStore(requestStoreScope(req)));
    const body: UploadResponse = { media: { root: "store", path: saved.path }, kind: saved.kind, bytes: saved.bytes, mime: saved.mime };
    return Response.json(body, { status: 201 });
  } catch (e) {
    if (e instanceof UploadError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/uploads", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/uploads");
