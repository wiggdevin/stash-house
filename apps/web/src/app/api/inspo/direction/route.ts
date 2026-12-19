import { scopedOptions, scopedRoute } from "@/lib/api-kit";
import { directionPOST } from "@/inspo/handlers";

const path = "/api/inspo/direction";
export const POST = scopedRoute(path, "POST", directionPOST);
export const OPTIONS = scopedOptions(path);
