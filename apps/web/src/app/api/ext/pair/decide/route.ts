import { z } from "zod";
import { scopedOptions } from "@/lib/api-kit";
import { rejectNotOwnPage } from "@/ext-server/page-guard";
import { pairDecideRoute, PairId } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/ext/pair/decide";
export const POST = pairDecideRoute(path, "extension", rejectNotOwnPage, z.strictObject({ pairId: PairId, approve: z.boolean() }));
export const OPTIONS = scopedOptions(path);
