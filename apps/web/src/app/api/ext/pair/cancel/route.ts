import { scopedOptions } from "@/lib/api-kit";
import { rejectNonExtension } from "@/ext-server/guard";
import { pairCancelRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/ext/pair/cancel";
export const POST = pairCancelRoute(path, "extension", rejectNonExtension);
export const OPTIONS = scopedOptions(path);
