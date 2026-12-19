import { scopedOptions } from "@/lib/api-kit";
import { rejectNonExtension } from "@/ext-server/guard";
import { pairPollRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/ext/pair/poll";
export const POST = pairPollRoute(path, "extension", rejectNonExtension);
export const OPTIONS = scopedOptions(path);
