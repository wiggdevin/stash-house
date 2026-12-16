/** Audit 2026-12-15: an edit that returns after a new pick never writes its text into the new selection. */
import type { SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SiteEditor } from "@/maker/site/SiteEditor";
import { getSiteSelectionEntry } from "@/maker/site/selection-store";

const MAKE = `m_${"a".repeat(32)}`;
const PAGE = { path: "index", title: "Home", file: "index.html" };
const HTML = `<!doctype html><html><body><h1 data-stash-id="sh1">Hello there</h1><p data-stash-id="sp1">Body copy</p></body></html>`;
const version = (rev: number, kind: SiteVersion["kind"]): SiteVersion => ({
  rev, kind, createdAt: new Date(Date.now() - rev * 60_000).toISOString(), note: "", pages: [PAGE], bytes: 1000, fromRev: null, warnings: [], source: kind === "build" ? "canvas" : null,
});
const state = (rev: number, versions: SiteVersion[]): SiteState => ({ makeId: MAKE, title: "Spring drop", canvasId: "c1", frameId: "f1", rev, pages: [PAGE], versions, spec: null, lastExport: null });

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("drops a pick made while an edit was in flight instead of giving it the edited text", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const before = state(1, [version(1, "build")]);
  const after = state(2, [version(2, "edit"), version(1, "build")]);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let edited = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.endsWith(".html")) return new Response(HTML, { status: 200, headers: { "content-type": "text/html" } });
    if (init?.method === "POST") {
      await held;
      edited = true;
      return json({ state: after, version: after.versions[0] });
    }
    return json(edited ? after : before);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SiteEditor makeId={MAKE} variant="panel" /></QueryClientProvider>);
  const frame = (await screen.findByTitle(/Home/)) as HTMLIFrameElement;
  const post = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow })));
  const pick = (stashId: string, tag: string, text: string) => post({ type: "stash-site-select", stashId, rect: { x: 0, y: 0, width: 1, height: 1 }, text, tag, editable: true, href: null, alt: null });

  pick("sh1", "h1", "Hello there");
  fireEvent.change(await screen.findByTestId("site-inspector-text"), { target: { value: "New headline" } });
  fireEvent.click(screen.getByTestId("site-inspector-apply"));
  // Before the edit returns, the person picks the paragraph.
  pick("sp1", "p", "Body copy");
  expect((screen.getByTestId("site-inspector-text") as HTMLTextAreaElement).value).toBe("Body copy");
  await act(async () => release());
  await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 2"));
  // The paragraph was picked on rev 1: never shown or published with the heading's new text.
  const inspector = screen.queryByTestId("site-inspector-text") as HTMLTextAreaElement | null;
  expect(inspector?.value).not.toBe("New headline");
  expect(getSiteSelectionEntry()?.selection.text).not.toBe("New headline");
  await waitFor(() => expect(screen.queryByTestId("site-inspector")).toBeNull());
});
