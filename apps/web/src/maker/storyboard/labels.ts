/** Words for the shot keys (S1), shared by the panel, the canvas shot cards and the contact sheet. */
import { SHOT_CAMERAS, SHOT_TYPES } from "@stash/schema";

const TYPE: Record<string, string> = { wide: "Wide", medium: "Medium", close: "Close-up", insert: "Insert", ots: "Over the shoulder", pov: "POV" };
const CAMERA: Record<string, string> = { static: "Static", pan: "Pan", tilt: "Tilt", "push-in": "Push in", "pull-out": "Pull out", handheld: "Handheld" };

export const shotTypeLabel = (t: string) => TYPE[t] ?? t;
export const cameraLabel = (c: string) => CAMERA[c] ?? c;
export const SHOT_TYPE_OPTIONS = SHOT_TYPES.map((value) => ({ value, label: shotTypeLabel(value) }));
export const CAMERA_OPTIONS = SHOT_CAMERAS.map((value) => ({ value, label: cameraLabel(value) }));
