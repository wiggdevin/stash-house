import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/inspo/direction: a Direction from 2–5 chosen references (slice 2E, src/inspo/handlers.ts). */
import { directionPOST as POST } from "@/inspo/handlers";

const scopedPOST = scopedRoute("/api/inspo/direction", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/inspo/direction");
