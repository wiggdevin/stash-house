import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { apiRoute, scopedOptions } from "@/lib/api-kit";
import { badInput, readCapped } from "@/library/server/http";
import { storeUpload } from "./store-upload";

const path = "/api/uploads";
const BODY_MAX = UPLOAD_MAX_BYTES + 64 * 1024;
const tooLarge = () => Response.json({ error: "file too large" }, { status: 413 });

export const POST = apiRoute(path, "POST", async (req) => {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= BODY_MAX)) return tooLarge();
  const raw = await readCapped(req, BODY_MAX);
  if (!raw) return tooLarge();
  let form: FormData;
  try { form = await new Response(raw as Uint8Array<ArrayBuffer>, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData(); }
  catch { return badInput("expected multipart/form-data with a file field"); }
  const file = form.get("file");
  if (!(file instanceof Blob)) return badInput("file is required");
  return file.size > UPLOAD_MAX_BYTES ? tooLarge() : storeUpload(req, new Uint8Array(await file.arrayBuffer()));
});
export const OPTIONS = scopedOptions(path);
