import { getLibrary } from "@stash/data";
import { appPath, FontsResponseSchema } from "@stash/schema";
import type { z } from "zod";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { fontFacesFor } from "@/maker-canvas/font-faces";

const path = "/api/fonts";
let cache: { generated: string; body: z.infer<typeof FontsResponseSchema> } | null = null;
function fonts() {
  const lib = getLibrary();
  if (cache?.generated === lib.generated) return cache.body;
  const faces = lib.summaries().filter((s) => s.kind === "font-family").flatMap((s) => { const item = lib.item(s.id); return item ? fontFacesFor(item) : []; });
  return (cache = { generated: lib.generated, body: FontsResponseSchema.parse({ fonts: faces }) }).body;
}
export const GET = apiRoute(path, "GET", (req) => {
  const scope = readAuthConfig().mode === "google" ? requestStoreScope(req) : undefined;
  return Response.json({ fonts: fonts().fonts.map((f) => ({ ...f, url: appPath(f.url, scope) })) }, { headers: { "cache-control": "no-store" } });
});
export const OPTIONS = scopedOptions(path);
