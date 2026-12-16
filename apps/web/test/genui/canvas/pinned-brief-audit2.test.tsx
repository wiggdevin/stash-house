/** Audit 2026-12-15: a pinned CampaignBriefForm shows the objective and audience kept in its panel state after a remount. */
import { createCanvasDoc, getLivePanel, LOCAL, pinLivePanel } from "@stash/doc";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LivePanelNode } from "@/genui/canvas/LivePanelNode";

afterEach(cleanup);

const node = (doc: ReturnType<typeof createCanvasDoc>, id: string) => (
  <LivePanelNode doc={doc} panel={getLivePanel(doc, id)!} frames={new Map()} zoom={1} selected={false} handles onPointerDown={() => {}} onResizeDown={() => {}} />
);

it("shows the kept brief in its inputs after a remount", async () => {
  const doc = createCanvasDoc();
  const id = pinLivePanel(doc, { libraryId: "chat", version: 1, source: 'root = CampaignBriefForm("Spring launch")', targetIds: [], x: 0, y: 0, name: "Brief" }, LOCAL);
  const first = render(node(doc, id));
  const [objective, audience] = (await screen.findAllByRole("textbox")) as HTMLInputElement[];
  fireEvent.change(objective!, { target: { value: "Sell the spring drop" } });
  fireEvent.change(audience!, { target: { value: "Returning customers" } });
  fireEvent.click(screen.getByRole("button", { name: "Send brief" }));
  expect(getLivePanel(doc, id)!.state).toEqual({ objective: "Sell the spring drop", audience: "Returning customers" });
  first.unmount();
  render(node(doc, id));
  const again = (await screen.findAllByRole("textbox")) as HTMLInputElement[];
  expect(again.map((i) => i.value)).toEqual(["Sell the spring drop", "Returning customers"]);
  expect(screen.getByTestId("canvas-live-panel-target").textContent).toBe("Brief kept on this panel");
});
