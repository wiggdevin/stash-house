import { apiRoute, scopedOptions } from "@/lib/api-kit";
import { busyError, conversionBusy, convertStill, CROP_MAX_SOURCE_BYTES, CropError } from "@/library/server/crop";
import { readUpload } from "../store-upload";

const path = "/api/uploads/convert";
/** A HEIC, TIFF or BMP picture back as a JPEG or PNG. Nothing is stored: the client uploads or attaches the result. */
export const POST = apiRoute(path, "POST", async (req) => {
  try {
    if (conversionBusy()) throw busyError();
    const bytes = await readUpload(req, CROP_MAX_SOURCE_BYTES + 64 * 1024);
    if (bytes instanceof Response) return bytes;
    const made = await convertStill(bytes, req.signal);
    return new Response(made.bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": made.mime, "cache-control": "no-store" } });
  } catch (e) { if (e instanceof CropError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
});
export const OPTIONS = scopedOptions(path);
