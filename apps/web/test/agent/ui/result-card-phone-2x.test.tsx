/**
 * Result-card actions in a narrow card (slice 2x, request 10d): a card in the 3-column grid of a 360px pinned panel is
 * about 106px wide, so Place, Open and Save (44px each on a phone, about 45px of h-7 text at desktop) do not fit in one
 * row. The row wraps inside the card at every width. Layout is measured in the browser (docs/qa/design-companion/2x);
 * this pins the classes.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ResultCard } from "@/agent-ui/thread/ResultCard";

afterEach(cleanup);

describe("result-card actions in a narrow card", () => {
  it("wrap inside the card and keep a 44px hit area on each action on a phone", () => {
    render(<ResultCard item={{ itemId: "item-a", title: "Blue hour", cover: null }} onPlace={() => {}} onOpen={() => {}} onSave={() => {}} />);
    const place = screen.getByTestId("agent-result-place");
    const row = place.parentElement!;
    expect(row.className.split(" ")).toEqual(expect.arrayContaining(["flex", "flex-wrap"]));
    for (const id of ["agent-result-place", "agent-result-open", "agent-result-save"]) {
      const cls = screen.getByTestId(id).className.split(" ");
      expect(cls).toEqual(expect.arrayContaining(["h-7", "max-sm:h-11", "max-sm:min-w-11"]));
    }
  });
});
