/** WARN 15 (2Y): the element list skips a scroll stage's poster, and an empty plan next to a built site says so. */
import type { SitePlan, SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outlineOf } from "@/maker/site/outline";
import { SitePlanner } from "@/maker/site/SitePlanner";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-5" },
  sendChat: vi.fn(),
}));
vi.mock("@/agent-ui/store", () => ({ useChatSession: () => chat.session, getSession: () => chat.session, sendChat: chat.sendChat }));

const MAKE = `m_${"c".repeat(32)}`;
const siteState = (rev: number): SiteState => ({ makeId: MAKE, title: "Night Drive", canvasId: "c1", frameId: "f1", rev, pages: [], versions: [], spec: null, lastExport: null });
const plan: SitePlan = { sections: [], palette: null, fontItemIds: [], mode: "scroll" };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (url.endsWith("/site/plan")) return json({ plan });
    if (url.startsWith("/api/fonts")) return json({ fonts: [] });
    if (url.startsWith("/api/items?")) return json({ items: [], pageInfo: { nextCursor: null, total: 0 } });
    return new Response("{}", { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = (rev: number) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><SitePlanner makeId={MAKE} state={siteState(rev)} busy={false} pendingEdits={0} /></QueryClientProvider>);
};

describe("outlineOf", () => {
  it("lists placed images but not a scroll stage's poster", () => {
    const html = `<main><h1 data-stash-id="s0001">A drive</h1><img data-stash-id="s0007" class="sc-stage__poster" src="a.jpg" alt=""><img data-stash-id="s000m" src="b.jpg" alt="Bars"><img data-stash-id="s000n" src="c.jpg"></main>`;
    expect(outlineOf(html).map((r) => r.stashId)).toEqual(["s0001", "s000m", "s000n"]);
  });
});

describe("SitePlanner empty plan", () => {
  it("says the site is built from frames once it is built", async () => {
    mount(1);
    expect((await screen.findByTestId("site-plan-empty")).textContent).toBe("This site is built from your frames. To plan it by sections instead, add one with the + button.");
  });
  it("keeps No sections yet before the first build", async () => {
    mount(0);
    expect((await screen.findByTestId("site-plan-empty")).textContent).toMatch(/^No sections yet\./);
  });
});
