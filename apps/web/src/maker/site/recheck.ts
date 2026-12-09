/**
 * The site selection is checked again when the canvas chat sends (S2b, brief decision 12), before the draft is cleared
 * and before anything goes out. It goes with the message only when: its owner is on this canvas; its frame still
 * exists and still holds that make; a canvas pick's frame is the one selected node; a fresh state read (not the poll
 * cache) is owned by that make, canvas and frame (`owns`), answers the same rev, and still has the page. A failed read
 * counts as stale. A stale selection is cleared, so a second send goes without it.
 * The read is async, so the send confirms afterwards (`confirm`) that the same entry is still the current one and the
 * synchronous checks still hold, and then sends exactly the selection that was checked. Anything changed in between:
 * nothing is sent and the draft stays.
 * S3a-2a: a pick made in a page view keeps the view as its owner; the fresh state must pass the presentation rule for
 * that view (its make's owner frame is on this canvas, binding.ts) and give exactly the picked page.
 */
import { getFrame, isSitePageView } from "@stash/doc";
import type { SiteState } from "@stash/schema";
import type * as Y from "yjs";
import { owns, resolveFramePage } from "./binding";
import { clearSiteSelection, getSiteSelectionEntry, type SelectionEntry, type SiteSelectionContext } from "./selection-store";

export const STALE_SELECTION = "The selected element changed. Pick it again.";
export const CHANGED_DURING_SEND = "The selection changed while sending. Send again.";

export type RecheckInput = {
  canvasId: string;
  doc: Y.Doc | null;
  /** The canvas selection now (node ids). */
  selectedNodeIds: () => readonly string[];
  readState: (makeId: string) => Promise<SiteState>;
};
/** `line`: send nothing, show it. `selection`: send this exact object, once `confirm` answers null. */
export type SendCheck = { ok: false; line: string } | { ok: true; selection: SiteSelectionContext; confirm: () => string | null };

/** The checks that need no network: owner canvas, frame and make in the doc, and for a canvas pick that its frame is the one selected node. */
function holds(entry: SelectionEntry, input: RecheckInput): boolean {
  const { owner, selection } = entry;
  const frame = input.doc && owner.frameId ? getFrame(input.doc, owner.frameId) : null;
  if (owner.canvasId !== input.canvasId || !frame || frame.makeId !== selection.makeId) return false;
  if (owner.surface !== "canvas") return true;
  const ids = input.selectedNodeIds();
  return ids.length === 1 && ids[0] === owner.frameId;
}

/** Null when there is nothing to check (no selection); else a promise of the check. */
export function recheckSiteSelection(input: RecheckInput): null | Promise<SendCheck> {
  const entry = getSiteSelectionEntry();
  if (!entry) return null;
  const stale = (): SendCheck => (drop(entry), { ok: false, line: STALE_SELECTION });
  if (!holds(entry, input)) return Promise.resolve(stale());
  const { owner, selection } = entry;
  const fits = (state: SiteState) => {
    const frame = input.doc && owner.frameId ? getFrame(input.doc, owner.frameId) : null;
    if (!frame || !isSitePageView(frame)) return owns(state, selection.makeId, input.canvasId, owner.frameId!) && state.pages.some((p) => p.path === selection.page);
    const doc = input.doc!;
    const shown = resolveFramePage(state, frame, input.canvasId, selection.page, (id) => getFrame(doc, id) ?? undefined);
    return "page" in shown && shown.page.path === selection.page;
  };
  return input.readState(selection.makeId).then(
    (state) =>
      fits(state) && state.rev === selection.rev
        ? {
            ok: true as const,
            selection,
            // A newer pick stays. The checked entry that stopped holding is dropped, so the next send goes without it.
            confirm: () => {
              if (getSiteSelectionEntry() !== entry) return CHANGED_DURING_SEND;
              // B6: the doc may have moved during the read (owner deleted, the view's page changed): both rules again.
              if (holds(entry, input) && fits(state)) return null;
              drop(entry);
              return CHANGED_DURING_SEND;
            },
          }
        : stale(),
    () => stale(),
  );
}

function drop(entry: SelectionEntry) {
  clearSiteSelection(entry.seq);
}
