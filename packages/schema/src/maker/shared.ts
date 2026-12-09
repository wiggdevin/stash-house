import { z } from "zod";

/** Small input pieces the maker tool schemas share. Owner: integrator. */
export const nodeId = z.string().min(1).max(100);
export const itemId = z.string().min(1).max(200);
export const part = z.string().max(100).nullable().optional();
/** Frame-local px (0,0 = frame top-left). Ops convert to world units. */
export const framePx = z.number().min(-8192).max(16384);
export const frameSize = z.number().positive().max(8192);
