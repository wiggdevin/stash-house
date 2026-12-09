/**
 * The chat grid of search_web_references: loads the set named in the tool line, shows screenshots through the local
 * thumb route, and saves only on a click ("Save to library" per pick, "Save all" one after another).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { summarize } from "@/agent-server/runner";
import { Part } from "@/agent-ui/ChatPanel";
import { setIdOfSummary } from "@/maker/web-refs/client";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SET = "wr_0123456789abcdef";
const result = (index: number, title: string, savedItemId: string | null = null) => ({
  index,
  slug: `s-${index}`,
  title,
  studio: "Studio",
  tags: ["Portfolio", "WebGL"],
  awards: [],
  pageUrl: `https://www.awwwards.com/sites/s-${index}`,
  liveUrl: null,
  savedItemId,
});
const set = (results = [result(0, "Alpha"), result(1, "Beta"), result(2, "Gamma", "u_done")]) => ({
  id: SET,
  source: "awwwards",
  q: "portfolio <b>",
  used: "facet portfolio",
  createdAt: "2026-12-10T00:00:00.000Z",
  results,
});

function mockApi(opts: { failIndex?: number } = {}) {
  const calls: string[] = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const m = /\/api\/web-references\/(wr_[0-9a-f]{16})(?:\/(\d+)\/save)?$/.exec(url);
    if (m && !m[2]) return Response.json(set());
    if (m && m[2]) {
      const i = Number(m[2]);
      if (i === opts.failIndex) return Response.json({ error: "Awwwards refused the site page (HTTP 429); try again later" }, { status: 503 });
      return Response.json({ item: { id: `u_${i}` }, already: false }, { status: 201 });
    }
    return new Response("no", { status: 404 });
  });
  vi.stubGlobal("fetch", f);
  return calls;
}

const wrap = (ui: ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

describe("tool line to grid", () => {
  it("puts only a checked set id in the summary and reads it back", () => {
    const text = `[untrusted]\n${JSON.stringify({ setId: SET, results: [{}, {}], used: "x" })}`;
    expect(summarize("search_web_references", text)).toBe(`2 web references, set ${SET}`);
    expect(setIdOfSummary(summarize("search_web_references", text))).toBe(SET);
    expect(summarize("search_web_references", JSON.stringify({ setId: "../../etc", results: [] }))).toBe("0 web references, set ?");
    expect(setIdOfSummary("0 web references, set ?")).toBeNull();
  });
});

describe("ChatPanel tool part", () => {
  const tool = (status: "ok" | "error" | "running", summary: string) =>
    ({ kind: "tool", callId: "c1", name: "search_web_references", status, summary, error: status === "error" ? "Awwwards refused the search" : null }) as const;

  it("mounts the grid only for a finished search with a checked set id", async () => {
    mockApi();
    wrap(<Part part={tool("ok", `3 web references, set ${SET}`)} live={false} />);
    expect(screen.getByTestId("agent-tool-line").dataset.tool).toBe("search_web_references");
    expect(await screen.findByTestId("webref-grid")).toBeTruthy();
    cleanup();
    for (const p of [tool("error", ""), tool("running", ""), tool("ok", "0 web references, set ?")]) {
      wrap(<Part part={p} live={false} />);
      expect(screen.getByTestId("agent-tool-line")).toBeTruthy();
      expect(screen.queryByTestId("webref-grid")).toBeNull();
      expect(screen.queryByTestId("webref-loading")).toBeNull();
      cleanup();
    }
  });
});

describe("WebRefGrid", () => {
  it("shows the picks with local thumbnails and saves nothing until a click", async () => {
    const calls = mockApi();
    wrap(<WebRefGrid setId={SET} />);
    const grid = await screen.findByTestId("webref-grid");
    expect(grid.getAttribute("aria-label")).toBe("Web references for “portfolio <b>”");
    const picks = within(grid).getAllByTestId("webref-pick");
    expect(picks).toHaveLength(3);
    expect(within(picks[0]!).getByRole("img").getAttribute("src")).toBe(`/api/web-references/${SET}/0/thumb`);
    expect(within(picks[2]!).getByTestId("webref-open").getAttribute("href")).toBe("/i/u_done");
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);

    fireEvent.click(within(picks[1]!).getByRole("button", { name: "Save Beta to library" }));
    await waitFor(() => expect(within(picks[1]!).getByTestId("webref-open").getAttribute("href")).toBe("/i/u_1"));
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([`POST /api/web-references/${SET}/1/save`]);
  });

  it("Save all saves the unsaved picks one after another and stops at a refusal", async () => {
    let calls = mockApi();
    wrap(<WebRefGrid setId={SET} />);
    fireEvent.click(await screen.findByRole("button", { name: "Save all 2 references to library" }));
    await screen.findByRole("button", { name: "All references saved" });
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([`POST /api/web-references/${SET}/0/save`, `POST /api/web-references/${SET}/1/save`]);
    cleanup();

    calls = mockApi({ failIndex: 0 });
    wrap(<WebRefGrid setId={SET} />);
    fireEvent.click(await screen.findByRole("button", { name: "Save all 2 references to library" }));
    await screen.findByTestId("webref-save-error");
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([`POST /api/web-references/${SET}/0/save`]);
    expect(screen.getByTestId("webref-save-error").textContent).toMatch(/refused/);
    expect(screen.getByRole("button", { name: "Save Alpha to library" }).textContent).toBe("Try again");
  });

  it("names the last unsaved pick in the singular", async () => {
    mockApi();
    wrap(<WebRefGrid setId={SET} />);
    fireEvent.click(await screen.findByRole("button", { name: "Save Alpha to library" }));
    expect(await screen.findByRole("button", { name: "Save the last unsaved reference to library" })).toBeTruthy();
  });

  it("says so when the set cannot be loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "unknown result set" }, { status: 404 })));
    wrap(<WebRefGrid setId={SET} />);
    expect((await screen.findByTestId("webref-error")).textContent).toBe("unknown result set");
  });
});
