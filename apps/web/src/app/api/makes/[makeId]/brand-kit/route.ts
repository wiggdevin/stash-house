import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * POST /api/makes/[makeId]/brand-kit (owner Maker-C): actions derive (brand kit from items), write (DESIGN.md +
 * tokens.css outputs) and compose-ad. Contract: BrandKitRouteInputSchema; logic in src/maker/brand/server.ts.
 */
import { guarded } from "@/library/server/http";
import { brandKitRoute } from "@/maker/brand/server";

const POST = guarded(brandKitRoute);

const scopedPOST = scopedRoute("/api/makes/[makeId]/brand-kit", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/brand-kit");
