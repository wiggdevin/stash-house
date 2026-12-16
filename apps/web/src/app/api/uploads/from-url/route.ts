import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/uploads/from-url: store one public image fetched by the server (see ./handler.ts). */
import { guarded } from "@/library/server/http";
import { fromUrlHandler } from "./handler";

const POST = guarded(fromUrlHandler());

const scopedPOST = scopedRoute("/api/uploads/from-url", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/uploads/from-url");
