import { z } from "zod";
import { formatRootCall, parseRootProps } from "../source-util";

export const motionLibraryId = "motion", motionVersion = 1;
export const motionAuditionProps = z.strictObject({ frameId: z.string().min(1).max(100) });
export const readMotionAudition = (source: string) => parseRootProps(source, "MotionAudition", ["frameId"], motionAuditionProps, 512);
export const motionAuditionSource = (p: { frameId: string }) => formatRootCall("MotionAudition", [p.frameId]);
export const motionProgram = (source: string) => { const p = readMotionAudition(source); return p ? motionAuditionSource(p) : null; };
