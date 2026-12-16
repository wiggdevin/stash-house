import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { AnchorHTMLAttributes } from "react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, scroll: _s, prefetch: _p, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: boolean; prefetch?: boolean }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
const { Nav } = await import("@/library/Nav");
afterEach(cleanup);

// Audit 2026-12-15 astra-library-kinds-r1-5: some New item entry is visible at every width. jsdom applies no
// media queries, so this compares the breakpoint where the direct link appears with the one where the menu hides.
it("shows the direct New item link from the breakpoint where the menu (which holds the other one) hides", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><Nav /></QueryClientProvider>);
  const shownFrom = /\b(sm|md|lg|xl):inline-flex\b/.exec(screen.getByTestId("nav-new").className)?.[1];
  const menuHiddenFrom = /\b(sm|md|lg|xl):hidden\b/.exec(screen.getByTestId("nav-menu").parentElement!.className)?.[1];
  expect(menuHiddenFrom).toBeDefined();
  expect(shownFrom).toBe(menuHiddenFrom);
});
