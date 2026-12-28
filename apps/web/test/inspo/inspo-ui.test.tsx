import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComponentSearch } from "@/inspo/ComponentSearch";
import { GetDirection } from "@/inspo/GetDirection";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const refuse = () => Response.json({ error: "a reference no longer exists" }, { status: 404 });

describe("GetDirection error scoping", () => {
  it("clears error on selection change and drops stale late failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => refuse()));
    const { rerender } = render(<GetDirection itemIds={["a", "b", "c"]} />);
    fireEvent.click(screen.getByTestId("inspo-get-direction"));
    expect((await screen.findByRole("alert")).textContent).toBe("a reference no longer exists");
    rerender(<GetDirection itemIds={["d", "e"]} />);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<GetDirection itemIds={["d"]} />);
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();

    let answer!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => (answer = done))));
    const second = render(<GetDirection itemIds={["a", "b"]} />);
    fireEvent.click(screen.getByTestId("inspo-get-direction"));
    second.rerender(<GetDirection itemIds={["c", "d"]} />);
    await act(async () => answer(refuse()));
    await waitFor(() => expect((screen.getByTestId("inspo-get-direction") as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("ComponentSearch errors", () => {
  it("shows local-only link note on 403 and raw error on 500", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "forbidden" }, { status: 403 })));
    render(<ComponentSearch initialQuery="bento grid" />);
    fireEvent.click(screen.getByTestId("inspo-components-search"));
    const note = await screen.findByTestId("inspo-components-links");
    expect(note.textContent).toContain("Component search is only available on the Mac running Stash House.");
    expect(note.querySelector("a")?.getAttribute("href")).toBe("https://21st.dev/");
    expect(screen.queryByText("forbidden")).toBeNull();
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Search failed" }, { status: 500 })));
    render(<ComponentSearch initialQuery="bento grid" />);
    fireEvent.click(screen.getByTestId("inspo-components-search"));
    expect((await screen.findByRole("alert")).textContent).toBe("Search failed");
    expect(screen.queryByTestId("inspo-components-links")).toBeNull();
  });
});
