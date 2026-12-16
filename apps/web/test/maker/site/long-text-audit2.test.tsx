/** Audit 2026-12-15: an element whose text is longer than the 5,000 characters a pick carries is not offered as editable. */
import { SELECTION_SCRIPT } from "@stash/maker/site";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Inspector } from "@/maker/site/Inspector";
import { outlineOf } from "@/maker/site/outline";

afterEach(cleanup);

const LONG = "a".repeat(6000);
const page = `<main><p data-stash-id="s1">${LONG}</p><p data-stash-id="s2">${"b".repeat(5000)}</p></main>`;

function click(body: string, id: string) {
  const doc = document.implementation.createHTMLDocument("p");
  doc.body.outerHTML = `<body>${body}</body>`;
  const posted: Record<string, unknown>[] = [];
  const win = { parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) }, addEventListener: () => {} };
  new Function("window", "document", SELECTION_SCRIPT)(win, doc);
  doc.querySelector(`[data-stash-id="${id}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  return posted.at(-1)!;
}

describe("text past 5,000 characters", () => {
  it("the outline lists it read only; text up to the limit stays editable", () => {
    const rows = outlineOf(`<!doctype html><html><body>${page}</body></html>`);
    expect(rows.find((r) => r.stashId === "s1")).toMatchObject({ editable: false });
    expect(rows.find((r) => r.stashId === "s2")).toMatchObject({ editable: true });
  });

  it("a preview pick reports it read only; text up to the limit stays editable", () => {
    expect(click(page, "s1")).toMatchObject({ stashId: "s1", editable: false });
    expect(click(page, "s2")).toMatchObject({ stashId: "s2", editable: true });
  });

  it("the inspector says why it cannot edit it, with no text field", () => {
    const sel = outlineOf(`<!doctype html><html><body>${page}</body></html>`).find((r) => r.stashId === "s1")!;
    render(<Inspector selection={sel} page="index" busy={false} onApply={() => {}} onClear={() => {}} />);
    expect(screen.queryByTestId("site-inspector-text")).toBeNull();
    expect(screen.getByTestId("site-inspector").textContent).toContain("longer than 5,000 characters");
  });
});
