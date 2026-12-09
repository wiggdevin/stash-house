import { afterEach, describe, expect, it } from "vitest";
import { clearSiteSelection, getSiteSelection, getSiteSelectionEntry, setSiteSelection, type SelectionSurface } from "@/maker/site/selection-store";

const sel = { makeId: "m_0123456789abcdef0123456789abcdef", rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" };
const canvas: SelectionSurface = { surface: "canvas", canvasId: "c1", frameId: "f1" };
const panel: SelectionSurface = { surface: "panel", canvasId: "c1", frameId: "f1" };

describe("site selection store", () => {
  afterEach(() => setSiteSelection(null));

  it("keeps a valid selection and cuts long text", () => {
    setSiteSelection({ ...sel, text: "x".repeat(900) }, canvas);
    expect(getSiteSelection()?.stashId).toBe("s3");
    expect(getSiteSelection()?.text).toHaveLength(500);
  });

  it("drops an invalid selection", () => {
    setSiteSelection({ ...sel, rev: 0 }, canvas);
    expect(getSiteSelection()).toBeNull();
  });

  it("keeps the owner with the selection, and only the schema fields in the selection", () => {
    setSiteSelection(sel, canvas);
    const entry = getSiteSelectionEntry();
    expect(entry?.owner).toEqual({ surface: "canvas", canvasId: "c1", frameId: "f1", makeId: sel.makeId, page: "index", rev: 2 });
    expect(Object.keys(getSiteSelection()!).sort()).toEqual(["makeId", "page", "rev", "stashId", "tag", "text"]);
  });

  it("clears only the entry it names: a panel unmount never clears a canvas selection, nor an older clear a newer pick", () => {
    setSiteSelection(sel, panel);
    const panelSeq = getSiteSelectionEntry()!.seq;
    setSiteSelection(sel, canvas);
    const first = getSiteSelectionEntry()!.seq;
    clearSiteSelection(panelSeq);
    expect(getSiteSelection()).not.toBeNull();
    // A newer pick on the same surface, frame and make: the older entry's clear does not remove it.
    setSiteSelection({ ...sel, stashId: "s9" }, canvas);
    clearSiteSelection(first);
    expect(getSiteSelection()?.stashId).toBe("s9");
    clearSiteSelection(getSiteSelectionEntry()!.seq);
    expect(getSiteSelection()).toBeNull();
  });

  it("a newer selection from either surface replaces the older one", () => {
    setSiteSelection(sel, panel);
    const first = getSiteSelectionEntry()!.seq;
    setSiteSelection({ ...sel, stashId: "s9" }, canvas);
    const entry = getSiteSelectionEntry()!;
    expect(entry.owner.surface).toBe("canvas");
    expect(entry.selection.stashId).toBe("s9");
    expect(entry.seq).toBeGreaterThan(first);
  });
});
