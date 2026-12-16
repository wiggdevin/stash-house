/**
 * Spec 3B1: the item page's "More like this" section renders its grid when GET /api/items?similarTo= has items, and
 * is absent (heading included) when it has none. Fetch is stubbed: no library needed.
 */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ItemSummary } from "@stash/schema";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, scroll: _scroll, prefetch: _prefetch, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: boolean; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { MoreLikeThis } = await import("@/library/ItemDetail");

const summary = (id: string): ItemSummary => ({
  id,
  kind: "image",
  title: `Tile ${id}`,
  summary: null,
  tags: ["glass"],
  colors: [],
  boards: [],
  cover: null,
  playable: null,
  source: "example",
  sourceUrl: null,
  packetType: null,
  assetCount: 0,
  typefaces: [],
  hasPrompt: false,
  commercialUse: false,
  origin: "library",
});

let answer: ItemSummary[] = [];
const requests: string[] = [];

function wrap(children: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
  globalThis.IntersectionObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    requests.push(String(input));
    const reasons = Object.fromEntries(answer.map((s) => [s.id, ["tags: glass"]]));
    return Response.json({ items: answer, pageInfo: { nextCursor: null, total: answer.length }, reasons });
  });
});
afterEach(() => {
  cleanup();
  requests.length = 0;
});
afterAll(() => vi.unstubAllGlobals());

describe("MoreLikeThis", () => {
  it("renders the heading and a related grid when the answer has items", async () => {
    answer = [summary("a"), summary("b")];
    render(wrap(<MoreLikeThis itemId="seed" />));
    const section = await screen.findByTestId("more-like-this");
    expect(within(section).getByRole("heading", { name: "More like this" })).toBeTruthy();
    expect(within(section).getByTestId("related-grid")).toBeTruthy();
    await waitFor(() => expect(within(section).getAllByTestId("grid-tile").map((t) => t.dataset.itemId)).toEqual(["a", "b"]));
    expect(within(section).queryByTestId("grid-count")).toBeNull();
    // One request: the grid reads the section's query entry.
    expect(requests.filter((r) => r.startsWith("/api/items"))).toEqual(["/api/items?similarTo=seed&limit=30"]);
  });

  it("renders nothing, heading included, when the answer is empty", async () => {
    answer = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    const view = render(wrap(<MoreLikeThis itemId="seed" />, client));
    // Wait until the similarTo query holds its (empty) answer, not merely until it was sent.
    await waitFor(() => {
      const done = client.getQueryCache().findAll().filter((q) => JSON.stringify(q.queryKey).includes('"similarTo":"seed"'));
      expect(done.map((q) => [q.state.status, q.state.fetchStatus])).toEqual([["success", "idle"]]);
    });
    expect(screen.queryByTestId("more-like-this")).toBeNull();
    expect(screen.queryByText("More like this")).toBeNull();
    expect(view.container.innerHTML).toBe("");
  });
});
