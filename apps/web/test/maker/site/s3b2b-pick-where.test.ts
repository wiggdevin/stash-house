/**
 * S3b-2b decision 10: where a pick is. The preview script reports the key of the builder-marked section around the
 * picked element and whether it is in the shared header or footer; the gate accepts only a valid key; the store keeps
 * it next to the owner, local only (never in the chat selection).
 */
import { SELECTION_SCRIPT } from "@stash/maker/site";
import { afterEach, describe, expect, it } from "vitest";
import { enterInteract, exitInteract, gatePreviewMessage, registerActiveFrame, type PreviewTarget } from "@/maker/site/interact";
import { getSiteSelection, getSiteSelectionEntry, setSiteSelection } from "@/maker/site/selection-store";

const MAKE = `m_${"c".repeat(32)}`;

/** Runs the preview script on its own document with a parent that records posts; returns a click helper. */
function preview(body: string) {
  const doc = document.implementation.createHTMLDocument("p");
  doc.body.outerHTML = `<body>${body}</body>`;
  const posted: Record<string, unknown>[] = [];
  const win = { parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) }, addEventListener: () => {} };
  new Function("window", "document", SELECTION_SCRIPT)(win, doc);
  const click = (id: string) => {
    doc.querySelector(`[data-stash-id="${id}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return posted.at(-1)!;
  };
  return click;
}

describe("the preview script reports where a pick is", () => {
  const page = `<header><nav><a data-stash-id="s1" href="index.html">Home</a></nav></header>
<main><section data-stash-section="hero"><h1 data-stash-id="s2">Hi</h1></section><section><p data-stash-id="s3">Legacy</p></section></main>
<footer><p data-stash-id="s4">Bye</p></footer>`;

  it("a pick inside a keyed section names the section; one in an unkeyed section names none", () => {
    const click = preview(page);
    expect(click("s2")).toMatchObject({ type: "stash-site-select", stashId: "s2", section: "hero", shared: null });
    expect(click("s3")).toMatchObject({ stashId: "s3", section: null, shared: null });
  });

  it("a pick in the shared header or footer names the part and no section", () => {
    const click = preview(page);
    expect(click("s1")).toMatchObject({ stashId: "s1", section: null, shared: "header" });
    expect(click("s4")).toMatchObject({ stashId: "s4", section: null, shared: "footer" });
  });
});

describe("the gate checks the reported place", () => {
  const target: PreviewTarget = { canvasId: "c1", frameId: "f1", makeId: MAKE, page: "index", rev: 2, device: "desktop" };
  const select = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 10, height: 10 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null };
  afterEach(() => exitInteract("keep"));

  it("accepts a valid section key and shared part, and drops a malformed key or an unknown part", () => {
    const el = document.createElement("iframe");
    document.body.append(el);
    registerActiveFrame(enterInteract(target).gen, el);
    const gate = (data: unknown) => gatePreviewMessage({ source: el.contentWindow, data }, () => target);
    expect(gate({ ...select, section: "work", shared: null })).toMatchObject({ kind: "select", msg: { section: "work", shared: null } });
    expect(gate({ ...select, section: null, shared: "footer" })).toMatchObject({ kind: "select", msg: { shared: "footer" } });
    expect(gate(select)?.kind).toBe("select"); // an older preview without the fields still selects
    expect(gate({ ...select, section: "Bad Key!" })).toBeNull();
    expect(gate({ ...select, section: "x".repeat(500) })).toBeNull();
    expect(gate({ ...select, shared: "aside" })).toBeNull();
  });
});

describe("the selection store keeps where a pick is, local only", () => {
  afterEach(() => setSiteSelection(null));

  it("stores `where` with the entry and never in the chat selection", () => {
    const sel = { makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hi" };
    setSiteSelection(sel, { surface: "canvas", canvasId: "c1", frameId: "f1" }, { section: "work", shared: null });
    expect(getSiteSelectionEntry()?.where).toEqual({ section: "work", shared: null });
    expect(getSiteSelection()).toEqual(sel);
    expect(JSON.stringify(getSiteSelection())).not.toContain("work");
    setSiteSelection(sel, { surface: "panel", canvasId: null, frameId: null });
    expect(getSiteSelectionEntry()?.where).toBeNull();
  });
});

