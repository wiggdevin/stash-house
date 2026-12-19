import { scopedOptions } from "@/lib/api-kit";
import { rejectNotOwnPage } from "@/ext-server/page-guard";
import { tokenListRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/ext/tokens";
export const GET = tokenListRoute(path, "extension", rejectNotOwnPage);
export const OPTIONS = scopedOptions(path);
