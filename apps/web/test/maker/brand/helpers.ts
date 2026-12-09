/** Shared fixtures for the brand-kit and ad panel tests: fixture items with local covers and a mocked fetch. */
import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { vi } from "vitest";

const cover = { media: { root: "library" as const, path: "fixtures/cover.jpg" }, width: 1200, height: 800 };
export const PHOTO: StashItem = { ...FIXTURES.image, id: "fx-photo", title: "Dune photo", colors: ["#E8E1D4", "#C2703D", "#2B2118"], cover };
export const LOGO: StashItem = { ...FIXTURES.image, id: "fx-logo", title: "Mark", colors: ["#111111"], cover };
export const KIT: StashItem = FIXTURES["design-kit"];
export const ITEMS = [PHOTO, LOGO, KIT];

export type Call = { method: string; url: string; body: unknown };

/** fetch for the panels: items by id, an empty font list, and POST /api/makes answering 501 (this build). */
export function mockFetch(extra: (c: Call) => Response | null = () => null) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const call = { method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const over = extra(call);
    if (over) return over;
    if (url.startsWith("/api/items?")) return Response.json({ items: [], pageInfo: { nextCursor: null, total: 0 } });
    const m = /^\/api\/items\/(.+)$/.exec(url);
    if (m) {
      const item = ITEMS.find((i) => i.id === decodeURIComponent(m[1]!));
      return item ? Response.json({ item }) : Response.json({ error: "not found" }, { status: 404 });
    }
    if (url === "/api/makes") return Response.json({ error: "not built" }, { status: 501 });
    return Response.json({ error: "unexpected" }, { status: 500 });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}
