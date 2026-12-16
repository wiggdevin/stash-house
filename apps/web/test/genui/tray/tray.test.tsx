/**
 * The `tray` panel (slice 2F): the checked source, the arrival tray (extension saves newest first in day groups, the
 * Unreviewed mark, Place through ResultCardActionsContext, Open), and its empty and error states.
 */
import { FIXTURES } from "@stash/schema/fixtures";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { TrayBlock } from "@/genui/lib/tray/TrayBlock";
import { groupByDay, trayEntry } from "@/genui/lib/tray/model";
import { asksForArrivalTray, TRAY_SOURCE, trayProgram } from "@/genui/lib/tray/source";

// Noon today: with the real clock, "half an hour ago" is yesterday in the first half hour after midnight (Gate 1 check, 00:02).
const now = new Date(new Date().setHours(12, 0, 0, 0));
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();
const ext = (id: string, title: string, createdAt: string, basis: string, method: string) => ({
  ...FIXTURES.image,
  id,
  title,
  createdAt,
  cover: { media: { root: "store" as const, path: `uploads/${id}.png` }, width: 400, height: 300 },
  rights: { ...FIXTURES.image.rights, basis },
  provenance: { ...FIXTURES.image.provenance, origin: "user" as const, source: "extension", sourceUrl: "https://cdn.example.com/a.png", sourceMeta: { pageUrl: "https://www.example.com/gallery", method } },
});
const old = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 12).toISOString();
const items = [ext("s-old", "Old poster", old, "unreviewed", "panel"), ext("s-new", "Tide <b>poster</b>", hoursAgo(0), "unreviewed", "hover"), ext("s-ok", "Cleared shot", hoursAgo(0.5), "owned", "capture-full")];
let listCalls: string[] = [];

function stub(list: unknown, ok = true) {
  listCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) {
        listCalls.push(url);
        return ok ? Response.json(list) : new Response("{}", { status: 500 });
      }
      const id = decodeURIComponent(url.replace("/api/items/", ""));
      const item = items.find((i) => i.id === id);
      return item ? Response.json({ item }) : new Response("{}", { status: 404 });
    }),
  );
}
// The list endpoint answers full ItemSummary rows (ItemsPageSchema checks them); the tray reads only their ids.
const summaries = () => ({
  items: items.map((i) => ({ id: i.id, kind: i.kind, title: i.title, summary: null, tags: [], colors: [], boards: [], cover: i.cover, playable: null, source: "extension", sourceUrl: i.provenance.sourceUrl, packetType: null, assetCount: 1, typefaces: [], hasPrompt: false, commercialUse: false, origin: "user" })),
  pageInfo: { nextCursor: null, total: items.length },
});

beforeEach(() => stub(summaries()));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("tray source", () => {
  it("admits only root = ArrivalTray(), never while streaming", () => {
    expect(trayProgram(TRAY_SOURCE, false)).toBe(TRAY_SOURCE);
    expect(trayProgram("  root =ArrivalTray( )  ", false)).toBe(TRAY_SOURCE);
    expect(trayProgram(TRAY_SOURCE, true)).toBeNull();
    for (const bad of ['root = ArrivalTray("x")', "root = ArrivalTray()\nroot = Palette()", "root = Palette()", ""]) expect(trayProgram(bad, false)).toBeNull();
  });
  it("matches the dock chip and close wordings only", () => {
    for (const m of ["Sort recent saves", "sort my recent saves.", "Show new saves", "review recent saves"]) expect(asksForArrivalTray(m)).toBe(true);
    for (const m of ["Sort recent saves by colour and delete them", "recent saves", "make a palette"]) expect(asksForArrivalTray(m)).toBe(false);
  });
});

describe("tray model", () => {
  it("groups newest first by day and reads the rights mark, site and method", () => {
    const entries = items.map((i) => trayEntry(i as never));
    const groups = groupByDay(entries, now, "en-US");
    expect(groups[0]!.label).toBe("Today");
    expect(groups[0]!.entries.map((e) => e.id)).toEqual(["s-new", "s-ok"]);
    expect(groups[1]!.entries.map((e) => e.id)).toEqual(["s-old"]);
    expect(groups[1]!.label).not.toMatch(/Today|Yesterday/);
    const e = entries.find((x) => x.id === "s-new")!;
    expect(e).toMatchObject({ unreviewed: true, site: "example.com", how: "Hover" });
    expect(entries.find((x) => x.id === "s-ok")!.unreviewed).toBe(false);
  });
});

describe("arrival tray panel", () => {
  it("lists extension saves newest first with the Unreviewed mark, and Place goes through the result-card actions", async () => {
    const place = vi.fn(async () => undefined);
    render(
      <ResultCardActionsContext.Provider value={{ place }}>
        <TrayBlock source={TRAY_SOURCE} />
      </ResultCardActionsContext.Provider>,
    );
    const rows = await screen.findAllByTestId("tray-row");
    expect(listCalls[0]).toBe("/api/items?sources=extension&sort=newest&limit=24");
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Tide <b>poster</b>"), expect.stringContaining("Cleared shot"), expect.stringContaining("Old poster")]);
    expect(rows.map((r) => r.dataset.unreviewed)).toEqual(["1", "0", "1"]);
    expect(within(rows[0]!).getByTestId("tray-unreviewed").textContent).toBe("Unreviewed");
    expect(within(rows[1]!).queryByTestId("tray-unreviewed")).toBeNull();
    expect(rows[0]!.querySelector("b")).toBeNull();
    expect(rows[0]!.textContent).toContain("example.com · Hover");
    expect(screen.getByRole("status").textContent).toBe("3 from the browser · 2 unreviewed");
    expect(screen.getByText("Today")).toBeTruthy();
    fireEvent.click(within(rows[0]!).getByTestId("tray-place"));
    await waitFor(() => expect(place).toHaveBeenCalledWith({ itemId: "s-new", title: "Tide <b>poster</b>", cover: { root: "store", path: "uploads/s-new.png" } }));
    // design/2y WARN 10: placed is its own done state, not the Place button relabelled.
    await waitFor(() => expect(within(rows[0]!).getByTestId("tray-placed").textContent).toBe("Placed"));
    expect(within(rows[0]!).queryByTestId("tray-place")).toBeNull();
    expect(screen.getByTestId("genui-made-by").textContent).toBe("Made by the agent · Recent saves");
    expect(within(rows[0]!).getByText("Open").getAttribute("href")).toBe("/i/s-new");
  });
  it("without a place action there is no Place button; a failed place shows its message", async () => {
    render(<TrayBlock source={TRAY_SOURCE} />);
    const rows = await screen.findAllByTestId("tray-row");
    expect(within(rows[0]!).queryByTestId("tray-place")).toBeNull();
    cleanup();
    render(
      <ResultCardActionsContext.Provider value={{ place: async () => Promise.reject(new Error("no canvas")) }}>
        <TrayBlock source={TRAY_SOURCE} />
      </ResultCardActionsContext.Provider>,
    );
    const again = await screen.findAllByTestId("tray-row");
    fireEvent.click(within(again[0]!).getByTestId("tray-place"));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not place: no canvas");
  });
  it.each(["remote", "google"])("hides assistant setup for %s access", async (mode) => {
    stub({ items: [], pageInfo: { nextCursor: null, total: 0 } });
    const dom = (globalThis as unknown as { jsdom: { reconfigure(options: { url: string }): void } }).jsdom;
    const url = window.location.href;
    try {
      if (mode === "remote") dom.reconfigure({ url: "https://stash.example.org/" });
      render(
        <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: mode === "google" ? "workspace" : null }}>
          <TrayBlock source={TRAY_SOURCE} />
        </AgentCapabilityProvider>,
      );
      await screen.findByText(/Nothing saved from the browser yet/);
      expect(screen.queryByRole("link", { name: "Connect an assistant" })).toBeNull();
    } finally {
      if (mode === "remote") dom.reconfigure({ url });
    }
  });
  it("empty: points to Connect extension; error: Try again reloads", async () => {
    stub({ items: [], pageInfo: { nextCursor: null, total: 0 } });
    render(<TrayBlock source={TRAY_SOURCE} />);
    expect((await screen.findByText(/Nothing saved from the browser yet/)).querySelector("a")!.getAttribute("href")).toBe("/connect-extension");
    expect(screen.getByRole("link", { name: "Connect an assistant" }).getAttribute("href")).toBe("/connect-assistant");
    cleanup();
    stub(undefined, false);
    render(<TrayBlock source={TRAY_SOURCE} />);
    fireEvent.click(await screen.findByText("Try again"));
    await waitFor(() => expect(listCalls.length).toBe(2));
  });
  it("an unchecked source renders one muted line, no tray", () => {
    render(<TrayBlock source='root = ArrivalTray("x")' />);
    expect(screen.getByText("Recent saves unavailable.")).toBeTruthy();
    expect(screen.queryByTestId("arrival-tray")).toBeNull();
  });
});
