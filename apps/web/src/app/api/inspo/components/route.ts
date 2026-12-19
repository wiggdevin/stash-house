import { scopedOptions, scopedRoute } from "@/lib/api-kit";
import { componentsPOST } from "@/inspo/handlers";

const path = "/api/inspo/components";
export const POST = scopedRoute(path, "POST", componentsPOST);
export const OPTIONS = scopedOptions(path);
