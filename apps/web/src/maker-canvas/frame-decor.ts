import type { AppDevice, FrameNode } from "@stash/schema";

type FrameDecor = { radius: number; bezel: number; safeTop: number; safeBottom: number };

const DEVICE_DECOR: Record<AppDevice, FrameDecor> = {
  iphone: { radius: 55, bezel: 10, safeTop: 59, safeBottom: 34 },
  android: { radius: 32, bezel: 10, safeTop: 24, safeBottom: 24 },
  tablet: { radius: 18, bezel: 12, safeTop: 24, safeBottom: 20 },
  desktop: { radius: 10, bezel: 6, safeTop: 0, safeBottom: 0 },
};

export function frameDecor(frame: Pick<FrameNode, "makeType" | "device">): FrameDecor | null {
  if (frame.makeType === "site" && frame.device === "iphone") return DEVICE_DECOR.iphone;
  return frame.makeType === "app-screen" ? DEVICE_DECOR[frame.device ?? "desktop"] : null;
}
