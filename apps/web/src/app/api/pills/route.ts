import { CreatePillInputSchema, PillsResponseSchema } from "@stash/schema";
import { createPill, listPills } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, jsonRoute, notFound, scopedOptions, storeOf } from "@/lib/api-kit";
import { findBoard } from "@/library/server/catalog";

const path = "/api/pills";
export const GET = apiRoute(path, "GET", (req) => Response.json(PillsResponseSchema.parse({ pills: listPills(storeOf(req)) })));
export const POST = jsonRoute(path, "POST", CreatePillInputSchema, (data, req) => {
  const store = storeOf(req);
  if (readAuthConfig().mode === "google" && data.filter.boardIds?.some((id) => !findBoard(id, store))) return notFound();
  return Response.json({ pill: createPill(store, data) }, { status: 201 });
});
export const OPTIONS = scopedOptions(path);
