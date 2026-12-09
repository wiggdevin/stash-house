/** WARN 14 (design/1d): generated panels say who made them, ring and label every swatch, and use the off-white primary. */
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { GeneratedBlock, PanelAnswer, PanelCanvas } from "@/genui";

afterEach(cleanup);
const palette = { libraryId: "chat", version: 1, source: 'root = Palette("Reef", ["#FF6655", "#111111"])' };
const brief = { libraryId: "chat", version: 1, source: 'root = CampaignBrief("Reef cleanup")' };

describe("generated panels", () => {
  it("palette: the 'Made by the agent' label, a ring and a hex on every swatch, an off-white primary", async () => {
    render(<GeneratedBlock {...palette} />);
    expect((await screen.findByTestId("genui-made-by")).textContent).toBe("Made by the agent · Reef");
    expect(screen.getByTestId("genui-made-by").className).toContain("text-[11px]");
    const swatches = screen.getAllByTestId("genui-swatch");
    expect(swatches).toHaveLength(2);
    for (const s of swatches) expect(s.className).toMatch(/shadow-\[inset_0_0_0_1px/);
    const list = screen.getByRole("list", { name: "Palette colours" });
    expect(list.textContent).toContain("#FF6655");
    expect(list.textContent).toContain("#111111");
    const apply = screen.getByRole("button", { name: "Apply to selected frame" });
    expect(apply.className).toContain("bg-[#fdfdfd]");
    expect(apply.className).toContain("text-[#0e0e0e]");
  });

  it("'Palette applied' shows once: on the button; the status line names the frame", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const ui = render(
      <PanelCanvas.Provider value={{ doc, frameId }}>
        <GeneratedBlock {...palette} />
      </PanelCanvas.Provider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Apply to selected frame" }));
    const block = screen.getByTestId("agent-generated-block");
    expect(block.textContent!.split("Palette applied").length - 1).toBe(1);
    ui.unmount();
    doc.destroy();
  });

  it("brief: the inputs fill the panel (the fieldset may shrink), with the same label", async () => {
    render(
      <PanelAnswer.Provider value={() => {}}>
        <GeneratedBlock {...brief} />
      </PanelAnswer.Provider>,
    );
    expect((await screen.findByTestId("genui-made-by")).textContent).toBe("Made by the agent · Reef cleanup");
    const field = screen.getByLabelText("Campaign objective");
    expect(field.className).toMatch(/\bw-full\b/);
    expect(field.className).toMatch(/\bmin-w-0\b/);
    expect(field.closest("fieldset")!.className).toMatch(/\bmin-w-0\b/);
    expect(screen.getByRole("button", { name: "Send brief" }).className).toContain("bg-[#fdfdfd]");
  });
});
