import { apiRoute, scopedOptions, storeOf } from "@/lib/api-kit";

// Not under /api/canvases/: any word there can be a canvas id.
const path = "/api/deleted-canvases";
/** The workspace's deleted canvases, last deleted first, for whoever may delete one. */
export const GET = apiRoute(path, "GET", (req) => Response.json({ canvases: storeOf(req).listDeletedCanvases() }));
export const OPTIONS = scopedOptions(path);
