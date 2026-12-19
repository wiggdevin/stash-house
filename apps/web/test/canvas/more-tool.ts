import { fireEvent, screen } from "@testing-library/react";

export function moreTool(id: string): HTMLButtonElement {
  if (!screen.queryByTestId(id)) fireEvent.click(screen.getByTestId("canvas-tool-more"));
  return screen.getByTestId(id) as HTMLButtonElement;
}
