import { frameChildren, isSitePageView, listFrames } from "@stash/doc";
import type { Make } from "@stash/schema";
import { openCanvasPeerGrant, withCanvasPeer } from "@/agent-server/canvas-peer";
import type { SiteFrame } from "./from-canvas";

export const siteFramesOf = (doc: Parameters<typeof listFrames>[0], make: Pick<Make, "id" | "frameId">): SiteFrame[] =>
  listFrames(doc).filter((f) => f.makeType === "site" && !isSitePageView(f) && (f.makeId === make.id || f.id === make.frameId)).map((frame) => ({ frame, children: frameChildren(doc, frame.id) }));

export function readSiteFrames(make: Make): Promise<SiteFrame[]> {
  const grant = openCanvasPeerGrant(make.canvasId);
  return withCanvasPeer(grant.documentName, (doc) => siteFramesOf(doc, make), { token: grant.token });
}
