/** Site frames on the canvas (S2a): the frame bar, the start card and progress and errors drawn on the frame. */
import { createCanvasDoc } from "@stash/doc";
import type { AgentContext, FrameNode, NativeNode, SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { MAKER_OVERLAYS } from "@/maker/registry";
import { Overlay } from "@/maker/site/overlay";
import { __resetFrameStarts, registerCanvasChat } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";

const MAKE = `m_${"a".repeat(32)}`;
const frame = (id: string, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ id, type: "frame", name: `Site ${id}`, orderIndex: "a0", left: 720, top: 450, width: 1440, height: 900, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, parentId: null, makeType: "site", presetId: "site-desktop", background: "#ffffff", makeId: null, ...extra }) as FrameNode;
const kid = (f: FrameNode) => ({ id: `${f.id}-t`, type: "text", parentId: f.id }) as unknown as NativeNode;
const built = (rev: number): SiteState => ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId: "f1", rev, pages: [], versions: [], spec: null, lastExport: null });
const live: AgentContext = { surface: "canvas", selectedNodeIds: ["f1"], itemIds: [], viewport: { x: 0, y: 0, zoom: 0.5 }, visible: { x: 0, y: 0, width: 2000, height: 1200 } } as AgentContext;

type Call = { url: string; method: string; body: unknown };
function mockFetch(handler: (c: Call) => { status?: number; body: unknown } | Promise<never>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      const r = await handler(call);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

function show(frames: FrameNode[], opts: { selected?: string[]; zoom?: number; kids?: Record<string, NativeNode[]>; seed?: SiteState } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
  if (opts.seed) qc.setQueryData(siteKey(opts.seed.makeId), opts.seed);
  const childrenOf = new Map(Object.entries(opts.kids ?? {}));
  const props = { canvasId: "c1", doc: createCanvasDoc(), frames, childrenOf, selected: new Set(opts.selected ?? []), zoom: opts.zoom ?? 0.5 };
  const view = render(
    <QueryClientProvider client={qc}>
      {frames.map((f) => (
        <div key={f.id} data-testid={`maker-frame-${f.id}`} tabIndex={-1} />
      ))}
      <Overlay {...props} />
    </QueryClientProvider>,
  );
  return { qc, ...view };
}

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  vi.unstubAllGlobals();
});

describe("site overlay", () => {
  it("is registered with the canvas overlays", () => {
    expect(MAKER_OVERLAYS.find((o) => o.id === "site")?.Overlay).toBe(Overlay);
  });

  it("shows the bar above one selected built frame, and none for two or for an unselected frame", () => {
    mockFetch(() => ({ body: built(1) }));
    const a = frame("f1", { makeId: MAKE });
    const b = frame("f2", { left: 2400 });
    const { rerender, qc } = show([a, b], { selected: ["f1"], seed: built(1), kids: { f1: [kid(a)] } });
    const bar = screen.getByRole("toolbar", { name: "Site Site f1" });
    expect(bar.hasAttribute("data-hotkey-boundary")).toBe(true);
    expect(screen.getByTestId("site-bar-build-f1").textContent).toBe("Build again");
    expect(screen.getByTestId("site-bar-open-f1").getAttribute("href")).toContain(`/makes/site/${MAKE}`);
    expect(screen.getByTestId("site-bar-export-f1")).toBeTruthy();
    expect(screen.getByTestId("site-bar-ask-f1")).toBeTruthy();
    expect(screen.getByTestId("site-bar-built-f1").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByTestId("site-bar-built-f1"));
    expect(screen.getByTestId("site-bar-built-f1").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("site-bar-f2")).toBeNull();

    rerender(
      <QueryClientProvider client={qc}>
        <Overlay canvasId="c1" doc={createCanvasDoc()} frames={[a, b]} childrenOf={new Map()} selected={new Set(["f1", "f2"])} zoom={0.5} />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("gives a locked frame no Build and no Ask, and no start card", () => {
    mockFetch(() => ({ body: built(1) }));
    show([frame("f1", { makeId: MAKE, locked: true })], { selected: ["f1"], seed: built(1) });
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
    expect(screen.queryByTestId("site-bar-ask-f1")).toBeNull();
    expect(screen.getByTestId("site-bar-locked-f1").textContent).toBe("Locked");
    expect(screen.getByTestId("site-bar-open-f1")).toBeTruthy();

    cleanup();
    show([frame("f3", { locked: true })], { selected: ["f3"] });
    expect(screen.queryByTestId("site-start-card-f3")).toBeNull();
  });

  it("folds the bar into one control when the frame is small on screen", () => {
    mockFetch(() => ({ body: built(1) }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: built(1), zoom: 0.25 });
    const more = screen.getByTestId("site-bar-more-f1");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("site-bar-build-f1")).toBeTruthy();
    // Ask hands focus to the chat, so the menu closes behind it.
    fireEvent.click(screen.getByTestId("site-bar-ask-f1"));
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("Escape in the bar puts focus back on the frame and closes the menu", () => {
    mockFetch(() => ({ body: built(1) }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: built(1), zoom: 0.25 });
    fireEvent.click(screen.getByTestId("site-bar-more-f1"));
    fireEvent.keyDown(screen.getByTestId("site-bar-build-f1"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));
    expect(screen.getByTestId("site-bar-more-f1").getAttribute("aria-expanded")).toBe("false");
  });

  it("starts an empty frame through the one canvas chat with the frame as the target and the person's words", async () => {
    const chats: { message: string; context: AgentContext }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (String(url).endsWith("/api/agent/chat")) chats.push(JSON.parse(String(init!.body)));
        return new Promise<Response>(() => {});
      }),
    );
    const stop = registerCanvasChat("c1", () => ({ ...live, selectedNodeIds: ["f1"] }));
    show([frame("f1")], { selected: ["f1"] });
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull(); // nothing to build from yet
    fireEvent.click(screen.getByTestId("site-start-starter-1"));
    const field = screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement;
    expect(field.value).toBe("A portfolio home page with a short intro and a grid of projects");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(chats).toHaveLength(1);
    expect(chats[0]!.message).toBe("A portfolio home page with a short intro and a grid of projects");
    expect(chats[0]!.context.selectedNodeIds).toEqual(["f1"]);
    // While the start runs, the card gives way to progress on the frame.
    await waitFor(() => expect(screen.queryByTestId("site-start-card-f1")).toBeNull());
    expect(screen.getByTestId("site-frame-progress-f1")).toBeTruthy();
    stop();
  });

  it("shows a small on-screen empty frame a hint instead of the card", () => {
    show([frame("f1")], { selected: ["f1"], zoom: 0.15 });
    expect(screen.queryByTestId("site-start-card-f1")).toBeNull();
    expect(screen.getByTestId("site-start-hint-f1")).toBeTruthy();
  });

  it("a fitted desktop frame on a phone (344 x 215 on screen) gets the compact card: field and Start, no starters", () => {
    show([frame("f1")], { selected: ["f1"], zoom: 0.239 });
    const card = screen.getByTestId("site-start-card-f1");
    expect(card.dataset.compact).toBe("true");
    expect(screen.getByTestId("site-start-field-f1")).toBeTruthy();
    expect(screen.getByTestId("site-start-send-f1")).toBeTruthy();
    expect(screen.queryByTestId("site-start-starter-0")).toBeNull();
    expect(screen.queryByTestId("site-start-hint-f1")).toBeNull();
  });

  it("draws a refused build on the frame in plain words with the next step, and dismisses it", async () => {
    mockFetch((c) =>
      c.method === "POST" ? { status: 409, body: { error: "Someone changed this site first" } } : { body: built(1) },
    );
    const seed = { ...built(1), versions: [{ rev: 1, kind: "build" as const, createdAt: "2026-12-09", note: "Built", pages: [], bytes: 0, fromRev: null, source: null, warnings: [] }] };
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed, kids: { f1: [kid(frame("f1"))] } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("site-bar-build-f1"));
    });
    const alert = await screen.findByTestId("site-frame-error-f1");
    expect(alert.getAttribute("role")).toBe("alert");
    // A 409 reads the same on the bar and the panel (review W4), then names the refreshed version.
    await waitFor(() => expect(alert.textContent).toContain("The site changed. The newest version (rev 1) is loaded now"));
    expect(alert.textContent).toContain("Press Build again on the frame bar");
    fireEvent.click(screen.getByTestId("site-frame-error-dismiss-f1"));
    expect(screen.queryByTestId("site-frame-error-f1")).toBeNull();
  });

  it("leaves frames of other make types alone", () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <Overlay canvasId="c1" doc={createCanvasDoc()} frames={[frame("f1", { makeType: "ad", presetId: "ad-square" })]} childrenOf={new Map()} selected={new Set(["f1"])} zoom={1} />
      </QueryClientProvider>,
    );
    expect(container.innerHTML).toBe("");
  });
});
