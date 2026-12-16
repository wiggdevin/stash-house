/** Audit 3 (2026-12-15), site plan panel: Escape cancels a section rename. */
import type { SitePlan, SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SitePlanner } from "@/maker/site/SitePlanner";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-5" },
  sendChat: vi.fn(),
}));
vi.mock("@/agent-ui/store", () => ({ useChatSession: () => chat.session, getSession: () => chat.session, sendChat: chat.sendChat }));

const MAKE = `m_${"c".repeat(32)}`;
const siteState: SiteState = { makeId: MAKE, title: "Shop", canvasId: "c1", frameId: "f1", rev: 0, pages: [], versions: [], spec: null, lastExport: null };
let plan: SitePlan;
const puts: SitePlan[] = [];

beforeEach(() => {
  puts.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/site/plan")) {
        if (init?.method === "PUT") puts.push((plan = JSON.parse(String(init.body))));
        return json({ plan });
      }
      if (url.endsWith("/site")) return json(siteState);
      if (url.startsWith("/api/fonts")) return json({ fonts: [{ itemId: "font-a", family: "Alpha Sans", url: "/media/library/a.woff2", weight: "400", style: "normal" }, { itemId: "font-b", family: "Beta Serif", url: "/media/library/b.woff2", weight: "400", style: "normal" }] });
      if (url.startsWith("/api/items")) return json({ items: [], pageInfo: { nextCursor: null, total: 0 } });
      return new Response("{}", { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["site", MAKE], siteState);
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("SitePlanner (audit 3)", () => {
  it("Escape in a section name field discards the edit and saves nothing (astra-maker-site-r1-4)", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
    wrap(<SitePlanner makeId={MAKE} state={siteState} busy={false} pendingEdits={0} />);
    const name = (await screen.findByTestId("site-plan-name-hero")) as HTMLInputElement;
    act(() => name.focus());
    fireEvent.change(name, { target: { value: "Discard me" } });
    fireEvent.keyDown(name, { key: "Escape" });
    // Give a queued save time to go out.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(puts.map((p) => p.sections[0]!.name)).not.toContain("Discard me");
    expect(plan.sections[0]!.name).toBe("Hero");
    expect(name.value).toBe("Hero");

    // Enter still saves.
    act(() => name.focus());
    fireEvent.change(name, { target: { value: "Opening" } });
    fireEvent.keyDown(name, { key: "Enter" });
    await waitFor(() => expect(plan.sections[0]!.name).toBe("Opening"));
  });
});
