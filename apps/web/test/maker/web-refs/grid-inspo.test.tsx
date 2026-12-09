/** The existing WebRefGrid on a local-catalogue set and on a filtered Awwwards set: labels, coverage, no save, no image request. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SET = "wr_0123456789abcdef";
const base = { slug: "s", studio: null, awards: [], savedItemId: null };
function mock(set: unknown) {
  const f = vi.fn(async (..._args: unknown[]) => Response.json(set));
  vi.stubGlobal("fetch", f);
  return f;
}
const show = () => render(<QueryClientProvider client={new QueryClient()}>{<WebRefGrid setId={SET} />}</QueryClientProvider>);

describe("WebRefGrid, local catalogue set", () => {
  it("labels the source and coverage, loads no screenshot, and offers no save", async () => {
    const f = mock({
      id: SET,
      source: "inspo",
      q: "editorial portfolio",
      used: "inspo catalogue",
      createdAt: "2026-12-10T00:00:00.000Z",
      coverage: "approximate",
      results: [
        { ...base, index: 0, title: "Cooking Nytimes", tags: ["editorial", "media"], pageUrl: "https://cooking.nytimes.com", liveUrl: "https://cooking.nytimes.com", kind: "site" },
        { ...base, index: 1, title: "Banded cta", tags: ["cta", "Accent Band"], pageUrl: "inspo:component/banded", liveUrl: null, kind: "component" },
        { ...base, index: 2, title: "Odd", tags: [], pageUrl: "x", liveUrl: "javascript:alert(1)", kind: "site" },
      ],
    });
    show();
    const grid = await screen.findByTestId("webref-grid");
    // Review BLOCK 4: the source sits on line one, the filters used and the rights on line two (no truncation).
    expect(screen.getByTestId("webref-source").textContent).toBe("Inspo catalogue");
    expect(screen.getByTestId("webref-rights").textContent).toBe("inspo catalogue · Reference only, no commercial use");
    expect(grid.querySelector(".truncate header, header .truncate")).toBeNull();
    expect(screen.getByTestId("webref-coverage").dataset.coverage).toBe("approximate");
    expect(screen.getByTestId("webref-coverage").textContent).toContain("some filters not applied");
    expect(within(grid).queryByRole("img")).toBeNull();
    expect(within(grid).queryByTestId("webref-save")).toBeNull();
    expect(within(grid).queryByTestId("webref-save-all")).toBeNull();
    // Review design/1d NIT 21: compact rows, no empty 4:3 screenshot boxes.
    expect(within(grid).getByTestId("webref-results").dataset.layout).toBe("rows");
    expect(grid.querySelector('[class*="aspect-[4/3]"]')).toBeNull();
    const shots = within(grid).getAllByTestId("webref-no-shot");
    expect(shots.map((s) => s.textContent)).toEqual([
      "Site · no screenshot in the local catalogue",
      "Component pattern · no screenshot in the local catalogue",
      "Site · no screenshot in the local catalogue",
    ]);
    // Only a plain web address becomes a link.
    const links = within(grid).getAllByTestId("webref-site");
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("https://cooking.nytimes.com");
    expect(links[0]!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(f.mock.calls.map((c) => String(c[0]))).toEqual([`/api/web-references/${SET}`]);
  });
});

describe("WebRefGrid, Awwwards set with a coverage", () => {
  it("keeps the Awwwards label and shows the coverage next to it", async () => {
    mock({ id: SET, source: "awwwards", q: "x", used: "award sotd · checks tag webgl", createdAt: "2026-12-10T00:00:00.000Z", coverage: "none", results: [] });
    show();
    const grid = await screen.findByTestId("webref-grid");
    expect(screen.getByTestId("webref-source").textContent).toBe("Awwwards");
    expect(screen.getByTestId("webref-rights").textContent).toBe("award sotd · checks tag webgl · Reference only, no commercial use");
    expect(screen.getByTestId("webref-coverage").textContent).toContain("no match");
    expect(screen.getByTestId("webref-empty")).toBeTruthy();
    expect(grid.querySelector('[data-testid="webref-no-shot"]')).toBeNull();
  });
});
