/**
 * Copies of canvas-owned text bodies (made when a node with a subdocGuid is duplicated or pasted; see
 * onSubdocCopy in @stash/doc). Port of morphic-studio-clone/server/src/subdoc.ts without the 3D scene rows.
 */
import * as Y from "yjs";
import type { Hocuspocus } from "@hocuspocus/server";
import { subdocName } from "@stash/doc";
import { withDoc } from "./server";

export interface SubdocCopyRequest {
  from: string;
  to: string;
  artboardId?: string;
}

const ID = /^[A-Za-z0-9-]{8,64}$/;
/** One paste or duplicate copies at most this many bodies. */
export const MAX_COPIES = 200;

export function parseCopies(raw: unknown): SubdocCopyRequest[] {
  const list = (raw as { copies?: unknown } | null)?.copies;
  if (!Array.isArray(list) || !list.length || list.length > MAX_COPIES) throw new Error(`send { copies: [{ from, to }] } (1 to ${MAX_COPIES})`);
  return list.map((c: unknown) => {
    const r = c as Record<string, unknown> | null;
    const ok = (v: unknown): v is string => typeof v === "string" && ID.test(v);
    if (!r || !ok(r.from) || !ok(r.to) || r.from === r.to) throw new Error("each copy needs different from/to ids");
    return { from: r.from, to: r.to, artboardId: typeof r.artboardId === "string" ? r.artboardId : undefined };
  });
}

/** Copy the live content of each source body into its new target (unsaved edits included). */
export async function copySubdocs(hocus: Hocuspocus, canvasId: string, copies: SubdocCopyRequest[]): Promise<{ copied: number }> {
  let copied = 0;
  for (const r of copies) {
    const state = await withDoc(hocus, subdocName(canvasId, r.from), (d) => Y.encodeStateAsUpdate(d));
    await withDoc(hocus, subdocName(canvasId, r.to), (d) => {
      Y.applyUpdate(d, state, "server");
      const meta = d.getMap("meta");
      if (meta.size)
        d.transact(() => {
          meta.set("subdocGuid", r.to);
          if (r.artboardId) meta.set("id", r.artboardId);
        }, "server");
    });
    copied++;
  }
  return { copied };
}
