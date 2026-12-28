import { UPLOAD_MAX_BYTES, type UploadResponse } from "@stash/schema";
import { UploadError, getStore, saveUpload } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
import { badInput, readCapped } from "@/library/server/http";
import { sweepUploadsSometimes } from "@/library/server/upload-sweep";

const BODY_MAX = UPLOAD_MAX_BYTES + 64 * 1024;
const tooLarge = () => Response.json({ error: "file too large" }, { status: 413 });
/** A multipart form of at most one upload's size, or the refusal to send back. */
export async function readForm(req: Request, max = BODY_MAX): Promise<FormData | Response> {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= max)) return tooLarge();
  const raw = await readCapped(req, max);
  if (!raw) return tooLarge();
  try { return await new Response(raw as Uint8Array<ArrayBuffer>, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData(); }
  catch { return badInput("expected multipart/form-data with a file field"); }
}
/** The one file of a multipart upload and the form it came in, or the refusal to send back. */
export async function readUploadForm(req: Request, max?: number): Promise<{ bytes: Uint8Array; name: string; form: FormData } | Response> {
  const form = await readForm(req, max);
  if (form instanceof Response) return form;
  const file = form.get("file");
  if (!(file instanceof Blob)) return badInput("file is required");
  return file.size > UPLOAD_MAX_BYTES ? tooLarge() : { bytes: new Uint8Array(await file.arrayBuffer()), name: file instanceof File ? file.name : "", form };
}
export async function readUpload(req: Request, max?: number): Promise<Uint8Array | Response> {
  const read = await readUploadForm(req, max);
  return read instanceof Response ? read : read.bytes;
}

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
