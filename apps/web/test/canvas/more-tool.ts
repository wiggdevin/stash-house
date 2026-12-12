import { fireEvent, screen } from "@testing-library/react";

/**
 * A tool that sits in the rail's More menu (round 2, 2026-12-11): opens the menu when the row is not shown, then
 * returns the row. A pick closes the menu, so each call opens it again as needed.
 */
export function moreTool(id: string): HTMLButtonElement {
  if (!screen.queryByTestId(id)) fireEvent.click(screen.getByTestId("canvas-tool-more"));
  return screen.getByTestId(id) as HTMLButtonElement;
}
