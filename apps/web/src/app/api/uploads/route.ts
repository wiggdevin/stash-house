import { apiRoute, scopedOptions } from "@/lib/api-kit";
import { readUpload, storeUpload } from "./store-upload";

const path = "/api/uploads";

export const POST = apiRoute(path, "POST", async (req) => {
  const file = await readUpload(req);
  return file instanceof Response ? file : storeUpload(req, file);
});
export const OPTIONS = scopedOptions(path);
