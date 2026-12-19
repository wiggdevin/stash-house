import { z } from "zod";

export const nodeId = z.string().min(1).max(100);
export const itemId = z.string().min(1).max(200);
export const part = z.string().max(100).nullable().optional();
export const framePx = z.number().min(-8192).max(16384);
export const frameSize = z.number().positive().max(8192);
export const nnInt = z.number().int().nonnegative();
export const posInt = z.number().int().min(1);
export const trimStr = (max: number) => z.string().trim().min(1).max(max);
export const str = (max: number) => z.string().max(max);
