import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/inspo/components: 21st.dev component search, links only without a key (slice 2E, src/inspo/handlers.ts). */
import { componentsPOST as POST } from "@/inspo/handlers";

const scopedPOST = scopedRoute("/api/inspo/components", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/inspo/components");
