import { scopedOptions } from "@/lib/api-kit";
import { rejectNonExtension } from "@/ext-server/guard";
import { pairStartRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/ext/pair/start";
export const POST = pairStartRoute(path, "extension", rejectNonExtension);
export const OPTIONS = scopedOptions(path);
