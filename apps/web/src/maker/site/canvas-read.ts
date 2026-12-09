/**
 * Read a site make's frames from its canvas (Maker-D) through the server canvas peer. Frames that belong to the make:
 * makeType "site" and makeId = the make, or the make's own frame (its makeId may not be set yet). Read only.
 */
import { frameChildren, listFrames } from "@stash/doc";
import type { Make } from "@stash/schema";
import { withCanvasPeer, openCanvasPeerGrant } from "@/agent-server/canvas-peer";
import type { SiteFrame } from "./from-canvas";

export function siteFramesOf(doc: Parameters<typeof listFrames>[0], make: Pick<Make, "id" | "frameId">): SiteFrame[] {
  return listFrames(doc)
    .filter((f) => f.makeType === "site" && (f.makeId === make.id || f.id === make.frameId))
    .map((frame) => ({ frame, children: frameChildren(doc, frame.id) }));
}

export function readSiteFrames(make: Make): Promise<SiteFrame[]> {
  const grant=openCanvasPeerGrant(make.canvasId);
  return withCanvasPeer(grant.documentName, (doc) => siteFramesOf(doc, make),{token:grant.token});
}
