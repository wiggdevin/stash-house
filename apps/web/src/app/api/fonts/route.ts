import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * GET FontsResponse: library typefaces with local files, for text nodes (canvas and export load them with
 * fontFaceRules). Owner: Maker-A. The list is built once per library.json generation and kept in memory.
 */
import { getLibrary } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { appPath, FontsResponseSchema } from "@stash/schema";
import type { z } from "zod";
import { guarded, rejectForeignCaller } from "@/library/server/http";
import { fontFacesFor } from "@/maker-canvas/font-faces";

type FontsResponse = z.infer<typeof FontsResponseSchema>;
let cache: { generated: string; body: FontsResponse } | null = null;

function fonts(): FontsResponse {
  const lib = getLibrary();
  if (cache && cache.generated === lib.generated) return cache.body;
  const faces = lib
    .summaries()
    .filter((s) => s.kind === "font-family")
    .flatMap((s) => {
      const item = lib.item(s.id);
      return item ? fontFacesFor(item) : [];
    });
  const body = FontsResponseSchema.parse({ fonts: faces });
  cache = { generated: lib.generated, body };
  return body;
}

const GET = guarded(async (req: Request) => {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const body=fonts();
  const scope=readAuthConfig().mode === "google" ? requestStoreScope(req) : undefined;
  return Response.json({fonts: body.fonts.map(font=>({...font,url:appPath(font.url,scope)}))}, { headers: { "cache-control": "no-store" } });
});

const scopedGET = scopedRoute("/api/fonts", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/fonts");
