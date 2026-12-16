/**
 * Review round 1 (opus-web-small-r1-0): component search over a remote session is refused (403) by design. The card
 * says the search runs only on the Mac running Stash House and offers the 21st.dev link, not a bare "forbidden".
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComponentSearch } from "@/inspo/ComponentSearch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("component search refused for a remote session", () => {
  it("shows the local-only note and the 21st.dev link", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "forbidden" }, { status: 403 })));
    render(<ComponentSearch initialQuery="bento grid" />);
    fireEvent.click(screen.getByTestId("inspo-components-search"));
    const note = await screen.findByTestId("inspo-components-links");
    expect(note.textContent).toContain("Component search is only available on the Mac running Stash House.");
    expect(note.querySelector("a")?.getAttribute("href")).toBe("https://21st.dev/");
    expect(screen.queryByText("forbidden")).toBeNull();
  });

  it("still shows other failures as errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Search failed" }, { status: 500 })));
    render(<ComponentSearch initialQuery="bento grid" />);
    fireEvent.click(screen.getByTestId("inspo-components-search"));
    expect(await screen.findByText("Search failed")).toBeTruthy();
    expect(screen.queryByTestId("inspo-components-links")).toBeNull();
  });
});
