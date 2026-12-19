import { scopedGuarded, scopedOptions } from "@/lib/api-kit";
import { fromUrlHandler } from "./handler";

const path = "/api/uploads/from-url";
export const POST = scopedGuarded(path, "POST", fromUrlHandler());
export const OPTIONS = scopedOptions(path);
