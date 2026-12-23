import { TooltipProvider } from "@/ui";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";

export function renderUI(element: ReactElement) {
  return render(element, { wrapper: TooltipProvider });
}
