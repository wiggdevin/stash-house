import { scopedOptions } from "@/lib/api-kit";
import { rejectNotOwnPage } from "@/ext-server/page-guard";
import { tokenRevokeRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/ext/tokens/[id]/revoke";
export const POST = tokenRevokeRoute(path, "extension", rejectNotOwnPage, "unknown extension token");
export const OPTIONS = scopedOptions(path);
