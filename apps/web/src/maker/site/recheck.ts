import { getFrame, isSitePageView } from "@stash/doc";
import type { SiteState } from "@stash/schema";
import type * as Y from "yjs";
import { owns, resolveFramePage } from "./binding";
import { clearSiteSelection, getSiteSelectionEntry, type SelectionEntry, type SiteSelectionContext } from "./selection-store";

export const STALE_SELECTION = "The selected element changed. Pick it again.";
export const CHANGED_DURING_SEND = "The selection changed while sending. Send again.";
export type RecheckInput = { canvasId: string; doc: Y.Doc | null; selectedNodeIds: () => readonly string[]; readState: (makeId: string) => Promise<SiteState> };
export type SendCheck = { ok: false; line: string } | { ok: true; selection: SiteSelectionContext; confirm: () => string | null };

function holds(entry: SelectionEntry, input: RecheckInput): boolean {
  const { owner, selection } = entry;
  const frame = input.doc && owner.frameId ? getFrame(input.doc, owner.frameId) : null;
  if (owner.canvasId !== input.canvasId || !frame || frame.makeId !== selection.makeId) return false;
  if (owner.surface !== "canvas") return true;
  const ids = input.selectedNodeIds();
  return ids.length === 1 && ids[0] === owner.frameId;
}

export function recheckSiteSelection(input: RecheckInput): null | Promise<SendCheck> {
  const entry = getSiteSelectionEntry();
  if (!entry) return null;
  const stale = (): SendCheck => (clearSiteSelection(entry.seq), { ok: false, line: STALE_SELECTION });
  if (!holds(entry, input)) return Promise.resolve(stale());
  const { owner, selection } = entry;
  const fits = (state: SiteState) => {
    const frame = input.doc && owner.frameId ? getFrame(input.doc, owner.frameId) : null;
    if (!frame || !isSitePageView(frame)) return owns(state, selection.makeId, input.canvasId, owner.frameId!) && state.pages.some((p) => p.path === selection.page);
    const shown = resolveFramePage(state, frame, input.canvasId, selection.page, (id) => getFrame(input.doc!, id) ?? undefined);
    return "page" in shown && shown.page.path === selection.page;
  };
  return input.readState(selection.makeId).then(
    (state) => fits(state) && state.rev === selection.rev
      ? {
          ok: true as const, selection,
          confirm: () => {
            if (getSiteSelectionEntry() !== entry) return CHANGED_DURING_SEND;
            if (holds(entry, input) && fits(state)) return null;
            clearSiteSelection(entry.seq);
            return CHANGED_DURING_SEND;
          },
        }
      : stale(),
    () => stale(),
  );
}
