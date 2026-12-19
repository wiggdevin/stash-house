import { scopedGuarded, scopedOptions } from "@/lib/api-kit";
import { brandKitRoute } from "@/maker/brand/server";

const path = "/api/makes/[makeId]/brand-kit";
export const POST = scopedGuarded(path, "POST", brandKitRoute);
export const OPTIONS = scopedOptions(path);
