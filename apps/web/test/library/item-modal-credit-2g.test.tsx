/**
 * The item modal's credit line (slice 2G; Neon review NIT: the modal showed the data's literal "Credit the maker named
 * in sourceUrl."). The placeholder becomes "Credit the maker on <host>", a trailing licence clause stays, owner-written
 * credits stay as they are, and the dialog name never falls back to the raw item id.
 */
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InfoPanel } from "@/library/InfoPanel";
import { creditLine, ItemModal, sourceHost } from "@/library/ItemModal";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/i/x",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a> }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("creditLine", () => {
  it("names the source host instead of the placeholder", () => {
    expect(creditLine("Credit the maker named in sourceUrl.", "https://savee.com/i/abc")).toBe("Credit the maker on savee.com.");
    expect(creditLine("Credit the maker named in sourceUrl.", "https://www.rebrand.gallery/x")).toBe("Credit the maker on rebrand.gallery.");
    expect(creditLine("Credit the maker named in the source.", "https://x.com/someone/status/1")).toBe("Credit the maker on x.com.");
  });

  it("keeps the licence clause", () => {
    expect(creditLine("Credit the maker named in sourceUrl; keep the licence text with the files.", "https://fonts.google.com/specimen/Geist")).toBe(
      "Credit the maker on fonts.google.com; keep the licence text with the files.",
    );
  });

  it("never prints the word sourceUrl, even with no usable URL", () => {
    for (const url of [null, undefined, "", "not a url", "javascript:alert(1)", "file:///etc/passwd"]) {
      const line = creditLine("Credit the maker named in sourceUrl.", url);
      expect(line).toBe("Credit the maker named at the source.");
      expect(line).not.toMatch(/sourceUrl/);
    }
  });

  it("leaves owner-written credits alone", () => {
    expect(creditLine("Stash owner (generated).", "https://savee.com/i/abc")).toBe("Stash owner (generated).");
    expect(creditLine("Photo by Ana Ruiz, CC BY 4.0.", null)).toBe("Photo by Ana Ruiz, CC BY 4.0.");
  });

  it("sourceHost reads http(s) hosts only", () => {
    expect(sourceHost("http://www.cta.gallery/a")).toBe("cta.gallery");
    expect(sourceHost("ftp://x.org")).toBeNull();
  });
});

describe("ItemModal credit", () => {
  it("shows the real host and names the dialog without the raw id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ boards: [] }), { status: 200 })));
    const item = {
      ...FIXTURES.image,
      title: "",
      provenance: { ...FIXTURES.image.provenance, sourceUrl: "https://savee.com/i/abc" },
      rights: { ...FIXTURES.image.rights, attribution: "Credit the maker named in sourceUrl." },
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ItemModal item={item} boards={[]} />
      </QueryClientProvider>,
    );
    const modal = screen.getByTestId("item-modal");
    expect(modal.textContent).toContain("Credit the maker on savee.com.");
    expect(modal.textContent).not.toContain("sourceUrl");
    expect(modal.getAttribute("aria-label")).toBe("Save details: Untitled item");
    expect(modal.getAttribute("aria-label")).not.toContain(item.id);
  });
});

describe("InfoPanel credit (slice 2x, request 7d)", () => {
  it("shows the source host, not the placeholder, when rendered on its own", () => {
    const item = {
      ...FIXTURES.image,
      provenance: { ...FIXTURES.image.provenance, sourceUrl: "https://upload.wikimedia.org/x.jpg" },
      rights: { ...FIXTURES.image.rights, attribution: "Credit the maker named in sourceUrl." },
    };
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <InfoPanel item={item} boards={[]} />
      </QueryClientProvider>,
    );
    expect(container.textContent).toContain("Credit the maker on upload.wikimedia.org.");
    expect(container.textContent).not.toContain("sourceUrl");
  });
});
