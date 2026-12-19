import { cleanDoc, getLibrary, sourceOf } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/items/[id]/doc";
export const GET = apiRoute(path, "GET", async (req, ctx: { params: Promise<{ id: string }> }) => {
  const id = safeDecode((await ctx.params).id), lib = getLibrary();
  if (readAuthConfig().mode === "google" && !lib.summary(id) && !storeOf(req).getItem(id)) return notFound();
  const doc = lib.doc(id);
  if (doc.markdown === null || new URL(req.url).searchParams.get("raw") === "1") return Response.json(doc);
  const item = lib.item(id);
  return Response.json({ ...doc, markdown: cleanDoc(doc.markdown, sourceOf(item?.provenance.packetPath ?? item?.docPath ?? null)) });
});
export const OPTIONS = scopedOptions(path);
