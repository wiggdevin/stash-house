/**
 * "Place on canvas" button: calls the canvas's placeOnCanvas (mocked here; the real one is covered with a live
 * sync server in test/canvas/place-on-canvas.test.ts), then shows a toast that links to the canvas, or an error
 * toast with no link when placing fails.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AnchorHTMLAttributes } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const place = vi.hoisted(() => vi.fn<(id: string, canvasId?: string) => Promise<string>>());
vi.mock("@/canvas", () => ({ placeOnCanvas: place }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { PlaceOnCanvasButton } = await import("@/library/PlaceOnCanvas");
const { Toaster, hideToast } = await import("@/library/Toast");

afterEach(() => {
  act(() => hideToast());
  cleanup();
  place.mockReset();
});

describe("PlaceOnCanvasButton", () => {
  it("places the item and links to the canvas in a toast", async () => {
    place.mockResolvedValue("/canvas/main");
    render(
      <>
        <PlaceOnCanvasButton itemId="fonts-geist" />
        <Toaster />
      </>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("place-on-canvas"));
    });
    expect(place).toHaveBeenCalledWith("fonts-geist");
    const toast = await screen.findByTestId("toast");
    expect(toast.textContent).toContain("main");
    expect(screen.getByTestId("toast-link").getAttribute("href")).toBe("/canvas/main");
    expect((screen.getByTestId("place-on-canvas") as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the error and no link when placing fails", async () => {
    place.mockRejectedValue(new Error("placeOnCanvas: the sync server at ws://x did not answer"));
    render(
      <>
        <PlaceOnCanvasButton itemId="fonts-geist" compact />
        <Toaster />
      </>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("place-on-canvas"));
    });
    const toast = await screen.findByTestId("toast");
    expect(toast.getAttribute("data-tone")).toBe("error");
    expect(toast.textContent).toContain("did not answer");
    expect(screen.queryByTestId("toast-link")).toBeNull();
  });
});
