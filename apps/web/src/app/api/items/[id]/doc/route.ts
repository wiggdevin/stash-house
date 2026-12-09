import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { cleanDoc, getLibrary, getStore, sourceOf } from "@stash/data";
import { rejectForeignCaller, guarded, notFound, safeDecode } from "@/library/server/http";

/**
 * doc.md is returned as data; clients render it with react-markdown and never execute it. The text is cleaned for
 * display (doccleaner: seller chrome and promo lines out, prompts kept verbatim); `?raw=1` answers the file as it is.
 */
async function handleGET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const lib = getLibrary();
  if (readAuthConfig().mode === "google" && !lib.summary(id) && !getStore(requestStoreScope(req)).getItem(id)) return notFound();
  const doc = lib.doc(id);
  if (doc.markdown === null || new URL(req.url).searchParams.get("raw") === "1") return Response.json(doc);
  const item = lib.item(id);
  const source = sourceOf(item?.provenance.packetPath ?? item?.docPath ?? null);
  return Response.json({ ...doc, markdown: cleanDoc(doc.markdown, source) });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/items/[id]/doc", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/items/[id]/doc");
