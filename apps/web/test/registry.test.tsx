import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ITEM_KINDS, FIXTURES_SUMMARY_SAFE } from "./helpers";
import { KIND_RENDERERS } from "@/kinds/registry";

describe("KIND_RENDERERS", () => {
  it("has a renderer for every kind", () => {
    for (const k of ITEM_KINDS) expect(KIND_RENDERERS[k].kind).toBe(k);
  });

  it("renders a card for a summary", () => {
    const s = FIXTURES_SUMMARY_SAFE();
    const { Card } = KIND_RENDERERS[s.kind];
    render(<Card summary={s} size="medium" inView />);
    expect(screen.getByTestId("item-card").dataset.kind).toBe(s.kind);
  });
});
