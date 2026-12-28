import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { summarize } from "@/agent-server/runner";
import { Part } from "@/agent-ui/ChatPanel";
import { setIdOfSummary } from "@/maker/web-refs/client";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const SET = "wr_0123456789abcdef";
const pick = (index: number, title: string, savedItemId: string | null = null) => ({
  index, slug: `s-${index}`, title, studio: "Studio", tags: ["Portfolio", "WebGL"], awards: [],
  pageUrl: `https://www.awwwards.com/sites/s-${index}`, liveUrl: null, savedItemId,
});
const awwSet = (extra: Record<string, unknown> = {}) => ({
  id: SET, source: "awwwards", q: "portfolio <b>", used: "facet portfolio", createdAt: "2026-12-10T00:00:00.000Z",
  results: [pick(0, "Alpha"), pick(1, "Beta"), pick(2, "Gamma", "u_done")], ...extra,
});
const wrap = (ui: ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

function mockApi(opts: { failIndex?: number; payload?: unknown } = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const m = /\/api\/web-references\/(wr_[0-9a-f]{16})(?:\/(\d+)\/save)?$/.exec(url);
    if (m && !m[2]) return Response.json(opts.payload ?? awwSet());
    if (m && m[2]) {
      const i = Number(m[2]);
      return i === opts.failIndex ? Response.json({ error: "Awwwards refused (HTTP 429)" }, { status: 503 }) : Response.json({ item: { id: `u_${i}` }, already: false }, { status: 201 });
    }
    return new Response("no", { status: 404 });
  }));
  return calls;
}

describe("WebRefGrid & ChatPanel integration", () => {
  it("parses checked set ids from summaries and only mounts grid for ok runs with valid ids", async () => {
    const text = `[untrusted]\n${JSON.stringify({ setId: SET, results: [{}, {}], used: "x" })}`;
    expect(summarize("search_web_references", text)).toBe(`2 web references, set ${SET}`);
    expect(setIdOfSummary(summarize("search_web_references", text))).toBe(SET);
    expect(summarize("search_web_references", JSON.stringify({ setId: "../../etc", results: [] }))).toBe("0 web references, set ?");
    expect(setIdOfSummary("0 web references, set ?")).toBeNull();

    const tool = (status: "ok" | "error" | "running", summary: string) =>
      ({ kind: "tool", callId: "c1", name: "search_web_references", status, summary, error: status === "error" ? "refused" : null }) as const;
    mockApi();
    wrap(<Part part={tool("ok", `3 web references, set ${SET}`)} live={false} />);
    expect(screen.getByTestId("agent-tool-line").dataset.tool).toBe("search_web_references");
    expect(await screen.findByTestId("webref-grid")).toBeTruthy();
    cleanup();
    for (const p of [tool("error", ""), tool("running", ""), tool("ok", "0 web references, set ?")]) {
      wrap(<Part part={p} live={false} />);
      expect(screen.queryByTestId("webref-grid")).toBeNull();
      cleanup();
    }
  });

  it("renders thumbs, saves individually, saves all sequentially, stops on refusal, and reports load errors", async () => {
    const calls = mockApi();
    wrap(<WebRefGrid setId={SET} />);
    const grid = await screen.findByTestId("webref-grid"), picks = within(grid).getAllByTestId("webref-pick");
    expect(grid.getAttribute("aria-label")).toBe("Web references for “portfolio <b>”");
    expect(within(picks[0]!).getByRole("img").getAttribute("src")).toBe(`/api/web-references/${SET}/0/thumb`);
    expect(within(picks[2]!).getByTestId("webref-open").getAttribute("href")).toBe("/i/u_done");
    expect(within(picks[2]!).getByRole("link", { name: "Open Gamma in the library" })).toBe(within(picks[2]!).getByTestId("webref-open"));
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);

    fireEvent.click(within(picks[1]!).getByRole("button", { name: "Save Beta to library" }));
    await waitFor(() => expect(within(picks[1]!).getByTestId("webref-open").getAttribute("href")).toBe("/i/u_1"));
    expect(await screen.findByRole("button", { name: "Save the last unsaved reference to library" })).toBeTruthy();
    cleanup();

    const allCalls = mockApi();
    wrap(<WebRefGrid setId={SET} />);
    fireEvent.click(await screen.findByRole("button", { name: "Save all 2 references to library" }));
    await screen.findByRole("button", { name: "All references saved" });
    expect(allCalls.filter((c) => c.startsWith("POST"))).toEqual([`POST /api/web-references/${SET}/0/save`, `POST /api/web-references/${SET}/1/save`]);
    cleanup();

    const failCalls = mockApi({ failIndex: 0 });
    wrap(<WebRefGrid setId={SET} />);
    fireEvent.click(await screen.findByRole("button", { name: "Save all 2 references to library" }));
    expect((await screen.findByTestId("webref-save-error")).textContent).toMatch(/refused/);
    expect(failCalls.filter((c) => c.startsWith("POST"))).toEqual([`POST /api/web-references/${SET}/0/save`]);
    expect(screen.queryByRole("button", { name: "Save Alpha to library" })).toBeNull();
    const retry = screen.getByRole("button", { name: "Try saving Alpha again" });
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(failCalls.filter((c) => c === `POST /api/web-references/${SET}/0/save`)).toHaveLength(2));
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "unknown result set" }, { status: 404 })));
    wrap(<WebRefGrid setId={SET} />);
    expect((await screen.findByTestId("webref-error")).textContent).toBe("unknown result set");
  });

  it("renders local inspo rows without screenshots/save and empty awwwards coverage", async () => {
    const base = { slug: "s", studio: null, awards: [], savedItemId: null };
    const calls = mockApi({
      payload: {
        id: SET, source: "inspo", q: "editorial portfolio", used: "inspo catalogue", createdAt: "2026-12-10T00:00:00.000Z", coverage: "approximate",
        results: [
          { ...base, index: 0, title: "Cooking Nytimes", tags: ["editorial"], pageUrl: "https://cooking.nytimes.com", liveUrl: "https://cooking.nytimes.com", kind: "site" },
          { ...base, index: 1, title: "Banded cta", tags: ["cta"], pageUrl: "inspo:component/banded", liveUrl: null, kind: "component" },
          { ...base, index: 2, title: "Odd", tags: [], pageUrl: "x", liveUrl: "javascript:alert(1)", kind: "site" },
        ],
      },
    });
    wrap(<WebRefGrid setId={SET} />);
    const grid = await screen.findByTestId("webref-grid");
    expect([screen.getByTestId("webref-source").textContent, screen.getByTestId("webref-rights").textContent, screen.getByTestId("webref-coverage").dataset.coverage])
      .toEqual(["Inspo catalogue", "inspo catalogue · Reference only, no commercial use", "approximate"]);
    expect([within(grid).queryByRole("img"), within(grid).queryByTestId("webref-save-all"), within(grid).getByTestId("webref-results").dataset.layout]).toEqual([null, null, "rows"]);
    expect(within(grid).getAllByTestId("webref-no-shot").map((s) => s.textContent))
      .toEqual(["Site · no screenshot", "Component pattern · no screenshot", "Site · no screenshot"]);
    expect(within(grid).getAllByTestId("webref-site").map((a) => a.getAttribute("href"))).toEqual(["https://cooking.nytimes.com"]);
    expect(calls).toEqual([`GET /api/web-references/${SET}`]);
    cleanup();

    mockApi({ payload: awwSet({ used: "award sotd · checks tag webgl", coverage: "none", results: [] }) });
    wrap(<WebRefGrid setId={SET} />);
    await screen.findByTestId("webref-grid");
    expect(screen.getByTestId("webref-source").textContent).toBe("Awwwards");
    expect(screen.getByTestId("webref-coverage").textContent).toContain("no match");
    expect(screen.getByTestId("webref-empty")).toBeTruthy();
  });
});
