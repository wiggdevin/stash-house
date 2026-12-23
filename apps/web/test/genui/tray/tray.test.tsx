import { FIXTURES } from "@stash/schema/fixtures";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { TrayBlock } from "@/genui/lib/tray/TrayBlock";
import { groupByDay, trayEntry } from "@/genui/lib/tray/library";
import { asksForArrivalTray, TRAY_SOURCE, trayProgram } from "@/genui/lib/tray/source";

const now = new Date(new Date().setHours(12, 0, 0, 0)), hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();
const ext = (id: string, title: string, createdAt: string, basis: string, method: string) => ({
  ...FIXTURES.image, id, title, createdAt, cover: { media: { root: "store" as const, path: `uploads/${id}.png` }, width: 400, height: 300 },
  rights: { ...FIXTURES.image.rights, basis }, provenance: { ...FIXTURES.image.provenance, origin: "user" as const, source: "extension", sourceUrl: "https://cdn.example.com/a.png", sourceMeta: { pageUrl: "https://www.example.com/gallery", method } },
});
const old = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 12).toISOString();
const items = [ext("s-old", "Old poster", old, "unreviewed", "panel"), ext("s-new", "Tide <b>poster</b>", hoursAgo(0), "unreviewed", "hover"), ext("s-ok", "Cleared shot", hoursAgo(0.5), "owned", "capture-full")];
let listCalls: string[] = [];
const summaryRow = (i: (typeof items)[number]) => ({ id: i.id, kind: i.kind, title: i.title, summary: null, tags: [], colors: [], boards: [], cover: i.cover, playable: null, source: "extension", sourceUrl: i.provenance.sourceUrl, packetType: null, assetCount: 1, typefaces: [], hasPrompt: false, commercialUse: false, origin: "user" });
function stub(list: unknown, ok = true, itemOk = true) {
  listCalls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/items?")) { listCalls.push(url); return ok ? Response.json(list) : new Response("{}", { status: 500 }); }
    if (!itemOk) return new Response("{}", { status: 500 });
    const item = items.find((i) => i.id === decodeURIComponent(url.replace("/api/items/", "")));
    return item ? Response.json({ item }) : new Response("{}", { status: 404 });
  }));
}
beforeEach(() => stub({ items: items.map(summaryRow), pageInfo: { nextCursor: null, total: items.length } }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("tray source, model & ArrivalTray panel", () => {
  it("source gate, phrasing match & day grouping", () => {
    expect([trayProgram(TRAY_SOURCE, false), trayProgram("  root =ArrivalTray( )  ", false), trayProgram(TRAY_SOURCE, true)]).toEqual([TRAY_SOURCE, TRAY_SOURCE, null]);
    for (const bad of ['root = ArrivalTray("x")', "root = ArrivalTray()\nroot = Palette()", "root = Palette()", ""]) expect(trayProgram(bad, false)).toBeNull();
    for (const m of ["Sort recent saves", "sort my recent saves.", "Show new saves", "review recent saves"]) expect(asksForArrivalTray(m)).toBe(true);
    for (const m of ["Sort recent saves by colour and delete them", "recent saves", "make a palette"]) expect(asksForArrivalTray(m)).toBe(false);
    const entries = items.map((i) => trayEntry(i as never)), groups = groupByDay(entries, now, "en-US");
    expect([groups[0]!.label, groups[0]!.entries.map((e) => e.id), groups[1]!.entries.map((e) => e.id)]).toEqual(["Today", ["s-new", "s-ok"], ["s-old"]]);
    expect(entries.find((x) => x.id === "s-new")).toMatchObject({ unreviewed: true, site: "example.com", how: "Hover" });
    expect(entries.find((x) => x.id === "s-ok")!.unreviewed).toBe(false);
  });

  it("renders saves newest first with Unreviewed mark, Place, Open and handles place errors", async () => {
    const place = vi.fn(async () => undefined);
    render(<ResultCardActionsContext.Provider value={{ place }}><TrayBlock source={TRAY_SOURCE} /></ResultCardActionsContext.Provider>);
    const rows = await screen.findAllByTestId("tray-row");
    expect(listCalls[0]).toBe("/api/items?sources=extension&sort=newest&limit=24");
    expect(rows.map((r) => r.dataset.unreviewed)).toEqual(["1", "0", "1"]);
    expect(within(rows[0]!).getByTestId("tray-unreviewed").textContent).toBe("Unreviewed");
    expect(within(rows[1]!).queryByTestId("tray-unreviewed")).toBeNull();
    expect(rows[0]!.querySelector("b")).toBeNull();
    expect(rows[0]!.textContent).toContain("example.com · Hover");
    expect(screen.getByRole("status").textContent).toBe("3 from the browser · 2 unreviewed");
    fireEvent.click(within(rows[0]!).getByTestId("tray-place"));
    await waitFor(() => expect(place).toHaveBeenCalledWith({ itemId: "s-new", title: "Tide <b>poster</b>", cover: { root: "store", path: "uploads/s-new.png" } }));
    await waitFor(() => expect(within(rows[0]!).getByTestId("tray-placed").textContent).toBe("Placed"));
    expect(within(rows[0]!).queryByTestId("tray-place")).toBeNull();
    expect(within(rows[0]!).getByText("Open").getAttribute("href")).toBe("/i/s-new");
    cleanup();
    render(<TrayBlock source={TRAY_SOURCE} />);
    expect(within((await screen.findAllByTestId("tray-row"))[0]!).queryByTestId("tray-place")).toBeNull();
    cleanup();
    render(<ResultCardActionsContext.Provider value={{ place: async () => Promise.reject(new Error("no canvas")) }}><TrayBlock source={TRAY_SOURCE} /></ResultCardActionsContext.Provider>);
    fireEvent.click(within((await screen.findAllByTestId("tray-row"))[0]!).getByTestId("tray-place"));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not place: no canvas");
  });

  it("shows the newest six first and the rest on request", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ext(`m${i}`, `Save ${i}`, hoursAgo(i * 0.1), "owned", "hover"));
    stub({ items: many.map(summaryRow), pageInfo: { nextCursor: null, total: many.length } });
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      return Response.json(url.startsWith("/api/items?") ? { items: many.map(summaryRow), pageInfo: { nextCursor: null, total: 8 } } : { item: many.find((i) => url.endsWith(i.id)) });
    });
    render(<TrayBlock source={TRAY_SOURCE} />);
    expect(await screen.findAllByTestId("tray-row")).toHaveLength(6);
    expect(screen.getByRole("status").textContent).toBe("8 from the browser");
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getAllByTestId("tray-row")).toHaveLength(8);
    expect(screen.queryByTestId("tray-show-all")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Open Save 6" }));
  });

  it("handles empty, remote/google access, list/item failures and unchecked source", async () => {
    stub({ items: [], pageInfo: { nextCursor: null, total: 0 } });
    render(<TrayBlock source={TRAY_SOURCE} />);
    expect((await screen.findByText(/Nothing saved from the browser yet/)).querySelector("a")!.getAttribute("href")).toBe("/connect-extension");
    expect(screen.getByRole("link", { name: "Connect an assistant" }).getAttribute("href")).toBe("/connect-assistant");
    cleanup();
    const dom = (globalThis as unknown as { jsdom: { reconfigure(o: { url: string }): void } }).jsdom, origUrl = window.location.href;
    for (const mode of ["remote", "google"] as const) {
      try {
        if (mode === "remote") dom.reconfigure({ url: "https://stash.example.org/" });
        render(<AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: mode === "google" ? "workspace" : null }}><TrayBlock source={TRAY_SOURCE} /></AgentCapabilityProvider>);
        await screen.findByText(/Nothing saved from the browser yet/);
        expect(screen.queryByRole("link", { name: "Connect an assistant" })).toBeNull();
      } finally { if (mode === "remote") dom.reconfigure({ url: origUrl }); cleanup(); }
    }
    stub(undefined, false);
    render(<TrayBlock source={TRAY_SOURCE} />);
    fireEvent.click(await screen.findByText("Try again"));
    await waitFor(() => expect(listCalls.length).toBe(2));
    cleanup();
    stub({ items: [summaryRow(items[0]!)], pageInfo: { nextCursor: null, total: 1 } }, true, false);
    render(<TrayBlock source={TRAY_SOURCE} />);
    expect(await screen.findByText(/Recent saves did not load/)).toBeTruthy();
    expect(screen.queryByText(/Nothing saved from the browser yet/)).toBeNull();
    cleanup();
    render(<TrayBlock source='root = ArrivalTray("x")' />);
    expect(screen.getByText("Recent saves unavailable.")).toBeTruthy();
    expect(screen.queryByTestId("arrival-tray")).toBeNull();
  });
});
