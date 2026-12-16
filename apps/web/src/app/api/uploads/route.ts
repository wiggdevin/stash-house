import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * POST /api/uploads (multipart/form-data, field `file`): store one image or video for a user item.
 * The type comes from the file's bytes; the name is server-made. Returns { media, kind, bytes, mime } (201).
 * The body is read through a counter and refused at the cap, whatever Content-Length says (or does not say).
 */
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { badInput, readCapped, rejectForeignCaller, guarded } from "@/library/server/http";
import { storeUpload } from "./store-upload";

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
  return storeUpload(req, new Uint8Array(await file.arrayBuffer()));
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/uploads", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/uploads");
