import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * POST /api/makes/ad-specs: store the ad specs a campaign Update planned, all or none (one SQLite transaction).
 * Contract: AdSpecsCommitInputSchema; logic in src/maker/brand/server.ts.
 */
import { guarded } from "@/library/server/http";
import { adSpecsRoute } from "@/maker/brand/server";

const POST = guarded(adSpecsRoute);

const scopedPOST = scopedRoute("/api/makes/ad-specs", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/ad-specs");
