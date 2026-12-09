/**
 * The library dock's Place (result cards and the arrival tray) must not report "Placed" when placing fails
 * (slice 2F decision d): placeItemOrThrow rejects on failure and still shows the error toast.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const placeOnCanvas = vi.fn();
const showToast = vi.fn();
vi.mock("@/canvas", () => ({ placeOnCanvas: (id: string) => placeOnCanvas(id) }));
vi.mock("@/library/Toast", () => ({ showToast: (t: unknown) => showToast(t) }));

import { placeItemOrThrow } from "@/library/PlaceOnCanvas";

afterEach(() => vi.clearAllMocks());

describe("placeItemOrThrow", () => {
  it("resolves and toasts the canvas when the item is placed", async () => {
    placeOnCanvas.mockResolvedValue("/c/main");
    await expect(placeItemOrThrow("u_1")).resolves.toBeUndefined();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: "Placed on canvas “main”" }));
  });

  it("rejects when placing fails, so the row shows the failure and not Placed", async () => {
    placeOnCanvas.mockRejectedValue(new Error("placeOnCanvas: the canvas server is offline"));
    await expect(placeItemOrThrow("u_1")).rejects.toThrow("it was not placed");
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "error", message: "Could not place on canvas: the canvas server is offline" }));
  });
});
