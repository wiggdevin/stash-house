import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** GET /api/pills (the pill row, built-ins seeded) and POST /api/pills (save a filter as a pill). Owner: Maker-B. */
import { CreatePillInputSchema, PillsResponseSchema } from "@stash/schema";
import { createPill, getStore, listPills } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { findBoard } from "@/library/server/catalog";
import { notFound, badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  return Response.json(PillsResponseSchema.parse({ pills: listPills(getStore(requestStoreScope(req))) }));
}

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = CreatePillInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const store=getStore(requestStoreScope(req));
  if (readAuthConfig().mode === "google" && parsed.data.filter.boardIds?.some(id=>!findBoard(id,store))) return notFound();
  return Response.json({ pill: createPill(store, parsed.data) }, { status: 201 });
}

const GET = guarded(handleGET);
const POST = guarded(handlePOST);

const scopedGET = scopedRoute("/api/pills", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/pills", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/pills");
