import { getStore, MakeStore } from "@stash/data";
import { getFrame, listFrames } from "@stash/doc";
import type { ChatMessage, StoreScope } from "@stash/schema";
import { openCanvasPeerGrant, runCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";

export interface LastBuilt {
  frameId: string;
  makeId: string;
  makeType: string;
  rev: number;
  title: string;
}

export const SITE_MAKE_TOOLS: ReadonlySet<string> = new Set(["build_site", "edit_site", "rebuild_site_section", "change_site", "duplicate_site"]);
export const MAKE_MARK = /, make ([A-Za-z0-9_-]{1,100})$/;

export const makeMark = (makeId: unknown): string =>
  typeof makeId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(makeId) ? `, make ${makeId}` : "";

export function lastMakeIdOf(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const events = messages[i]!.events;
    for (let j = events.length - 1; j >= 0; j--) {
      const e = events[j]!;
      if (e.type !== "tool_result" || !e.ok || !SITE_MAKE_TOOLS.has(e.name)) continue;
      const m = MAKE_MARK.exec(e.summary);
      if (m) return m[1]!;
    }
  }
  return null;
}

export async function readLastBuilt(
  storeScope: StoreScope,
  canvasId: string,
  messages: readonly ChatMessage[],
  selectedNodeIds: readonly string[],
  timeoutMs: number,
  runId?: string,
): Promise<LastBuilt | null> {
  const makeId = lastMakeIdOf(messages);
  if (!makeId) return null;
  try {
    const make = new MakeStore(getStore(storeScope)).get(makeId);
    if (!make || make.canvasId !== canvasId || !make.frameId) return null;
    const frameId = make.frameId;
    const grant = runId ? runCanvasPeerGrant(runId, canvasId) : openCanvasPeerGrant(canvasId);
    return await withCanvasPeer(
      grant.documentName,
      (doc) => {
        if (getFrame(doc, frameId)?.makeId !== makeId) return null;
        const selected = new Set(selectedNodeIds);
        if (listFrames(doc).some((f) => f.id !== frameId && selected.has(f.id))) return null;
        return { frameId, makeId, makeType: make.makeType, rev: make.rev, title: make.title.slice(0, 80) };
      },
      { timeoutMs, token: grant.token },
    );
  } catch {
    return null;
  }
}
