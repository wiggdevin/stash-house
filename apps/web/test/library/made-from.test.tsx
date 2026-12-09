/** Info panel sections of a made item (integrator): sources with their roles and titles, and the make's files. */
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MadeFromSections } from "@/library/MadeFrom";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

describe("MadeFromSections", () => {
  it("lists sources with role and title, and only same-origin files", async () => {
    const src = FIXTURES.image;
    vi.stubGlobal("fetch", async (url: string) => (url.includes(src.id) ? new Response(JSON.stringify({ item: src })) : new Response("{}", { status: 404 })));
    const item = {
      ...FIXTURES["design-kit"],
      links: [{ label: "DESIGN.md", url: "/media/store/makes/m_x/DESIGN.md" }, { label: "Elsewhere", url: "https://example.com" }, { label: "Sneaky", url: "//evil.example/x" }, { label: "Sneaky2", url: "/\\evil.example/x" }],
      provenance: { ...FIXTURES["design-kit"].provenance, madeFrom: [{ itemId: src.id, part: null, role: "background" as const }, { itemId: "gone-1", part: null, role: "font" as const }] },
    };
    wrap(<MadeFromSections item={item} />);
    const rows = screen.getAllByTestId("info-made-from");
    expect(rows.map((r) => r.getAttribute("href"))).toEqual([`/i/${src.id}`, "/i/gone-1"]);
    await waitFor(() => expect(rows[0]!.textContent).toBe(`${src.title}Background`));
    expect(rows[1]!.textContent).toBe("gone-1Font");
    expect(screen.getAllByTestId("info-file").map((a) => a.textContent)).toEqual(["DESIGN.md"]);
  });

  it("renders nothing for a library item", () => {
    const { container } = wrap(<MadeFromSections item={FIXTURES.image} />);
    expect(container.innerHTML).toBe("");
  });
});
