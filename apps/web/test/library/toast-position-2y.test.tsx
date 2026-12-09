import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { hideToast, showToast, Toaster, TOAST_TOP_PX } from "@/library/Toast";

afterEach(() => {
  act(() => hideToast());
  cleanup();
});

describe("toast position (review design/2y BLOCK 1)", () => {
  it("sits top centre under the nav pill, not on the dock at the bottom", () => {
    render(<Toaster />);
    act(() => showToast({ message: "Placed on canvas “main”", link: { href: "/canvas/main", label: "Open canvas" } }));
    const layer = screen.getByTestId("toast-layer");
    expect(TOAST_TOP_PX).toBe(94);
    expect(layer.style.top).toBe("94px");
    expect(layer.style.bottom).toBe("");
    expect(layer.className).not.toMatch(/\bbottom-/);
    expect(layer.className).toMatch(/justify-center/);
    expect(screen.getByTestId("toast").textContent).toContain("Placed on canvas");
  });
});
