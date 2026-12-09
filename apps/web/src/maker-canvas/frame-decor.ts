/**
 * Frame-host decoration by make type (integrator, W3-0): drawn around a frame on the canvas only. It is not a node and
 * the export page never draws it. Today only `app-screen` has one: rounded device corners, a thin bezel outside the
 * frame box, and safe-area guides while the frame is selected. Values are world px for the device's preset size.
 */
import type { AppDevice, FrameNode } from "@stash/schema";

export type FrameDecor = {
  /** Corner radius of the frame's clip box. */
  radius: number;
  /** Bezel thickness outside the box (0 = none). */
  bezel: number;
  /** Safe-area insets from the top and bottom edge (0 = no guide). */
  safeTop: number;
  safeBottom: number;
};

const DEVICE_DECOR: Record<AppDevice, FrameDecor> = {
  iphone: { radius: 55, bezel: 10, safeTop: 59, safeBottom: 34 },
  android: { radius: 32, bezel: 10, safeTop: 24, safeBottom: 24 },
  tablet: { radius: 18, bezel: 12, safeTop: 24, safeBottom: 20 },
  desktop: { radius: 10, bezel: 6, safeTop: 0, safeBottom: 0 },
};

/** The decoration for a frame, or null when its make type has none. A custom-size screen draws as a desktop window. */
export function frameDecor(frame: Pick<FrameNode, "makeType" | "device">): FrameDecor | null {
  if (frame.makeType !== "app-screen") return null;
  return DEVICE_DECOR[frame.device ?? "desktop"];
}
