import { scopedGuarded, scopedOptions } from "@/lib/api-kit";
import { adSpecsRoute } from "@/maker/brand/server";

const path = "/api/makes/ad-specs";
export const POST = scopedGuarded(path, "POST", adSpecsRoute);
export const OPTIONS = scopedOptions(path);
