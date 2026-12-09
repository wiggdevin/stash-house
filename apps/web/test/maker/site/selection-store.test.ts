import { afterEach, describe, expect, it } from "vitest";
import { clearSiteSelection, getSiteSelection, setSiteSelection } from "@/maker/site/selection-store";

const sel = { makeId: "m_0123456789abcdef0123456789abcdef", rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" };

describe("site selection store", () => {
  afterEach(() => setSiteSelection(null));

  it("keeps a valid selection and cuts long text", () => {
    setSiteSelection({ ...sel, text: "x".repeat(900) });
    expect(getSiteSelection()?.stashId).toBe("s3");
    expect(getSiteSelection()?.text).toHaveLength(500);
  });

  it("drops an invalid selection", () => {
    setSiteSelection({ ...sel, rev: 0 });
    expect(getSiteSelection()).toBeNull();
  });

  it("clears only its own make", () => {
    setSiteSelection(sel);
    clearSiteSelection("m_ffffffffffffffffffffffffffffffff");
    expect(getSiteSelection()).not.toBeNull();
    clearSiteSelection(sel.makeId);
    expect(getSiteSelection()).toBeNull();
  });
});
