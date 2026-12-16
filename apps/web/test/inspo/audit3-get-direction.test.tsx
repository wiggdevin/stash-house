/** Audit wave 3 (opus-web-small-r2-1): a Get direction error belongs to the selection it was asked for. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GetDirection } from "@/inspo/GetDirection";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const refuse = () => Response.json({ error: "a reference no longer exists" }, { status: 404 });

describe("Get direction error", () => {
  it("goes when the selection changes, including to fewer than two references", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => refuse()));
    const { rerender } = render(<GetDirection itemIds={["a", "b", "c"]} />);
    fireEvent.click(screen.getByTestId("inspo-get-direction"));
    expect((await screen.findByRole("alert")).textContent).toBe("a reference no longer exists");
    rerender(<GetDirection itemIds={["d", "e"]} />);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<GetDirection itemIds={["d"]} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is not shown for a newer selection when the older request fails late", async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => (answer = done))));
    const { rerender } = render(<GetDirection itemIds={["a", "b"]} />);
    fireEvent.click(screen.getByTestId("inspo-get-direction"));
    rerender(<GetDirection itemIds={["c", "d"]} />);
    await act(async () => answer(refuse()));
    await waitFor(() => expect((screen.getByTestId("inspo-get-direction") as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
