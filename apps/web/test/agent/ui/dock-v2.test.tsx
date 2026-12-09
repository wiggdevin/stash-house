import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardMotion, panelMotion, sheetMotion, shellLayout, stubMotion, swapMotion, growLayout, pinLayout } from "@/agent-ui/dock/motion";
import { dot } from "@/agent-ui/dock/MatrixMark";
import { shouldDismiss } from "@/agent-ui/dock/Sheet";
import { __resetAgentStores } from "@/agent-ui/store";
import { ResultCards } from "@/agent-ui/thread/index";
import { node, renderLayer } from "./layer";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";

const openDock = () => fireEvent.click(screen.getByTestId("agent-dock-toggle"));
const send = (text: string) => {
  const box = screen.getByTestId("agent-composer");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};
const esc = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;

function running() {
  const body = controlledBody();
  const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
  return { body, f };
}

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Dock v2: Esc ladder and focus targets (§12 items 1, 9)", () => {
  it("opens on the composer; Esc with an empty draft goes back to the capsule and focuses it", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    await waitFor(() => expect(focused()).toBe("agent-composer"));
    esc();
    await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
    await waitFor(() => expect(focused()).toBe("agent-dock-toggle"));
  });

  it("thread → focus → rest, with the composer focused in between", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    await screen.findByTestId("agent-messages");
    esc();
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("composer"));
    await waitFor(() => expect(focused()).toBe("agent-composer"));
    expect(screen.getByTestId("agent-expand")).toBeTruthy();
    esc();
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("capsule"));
  });

  it("Esc during a run shows the working capsule with Stop enabled, the run continues, and focus lands on Open", async () => {
    const { body, f } = running();
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    send("Long task");
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    await screen.findByText("Working");
    esc();
    const pill = await screen.findByTestId("agent-working");
    expect(pill.getAttribute("role")).toBe("status");
    const stop = within(screen.getByTestId("agent-pill")).getByTestId("agent-stop") as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    expect(f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(false);
    expect(body.cancelled).toBe(false);
    await waitFor(() => expect(focused()).toBe("agent-open"));
    // The run ends while the working capsule shows: the done capsule takes focus on View.
    await act(async () => {
      body.push('{"type":"done","conversationId":"c_0123456789abcdef0123456789abcdef","answer":"Working"}');
      body.close();
    });
    await screen.findByTestId("agent-done");
    await waitFor(() => expect(focused()).toBe("agent-view"));
    fireEvent.click(screen.getByTestId("agent-view"));
    await screen.findByTestId("agent-messages");
    await waitFor(() => expect(focused()).toBe("agent-composer"));
  });

  it("Stop in the working capsule stops the run", async () => {
    const { body, f } = running();
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    send("Long task");
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    await screen.findByText("Working");
    esc();
    await screen.findByTestId("agent-working");
    fireEvent.click(screen.getByTestId("agent-stop"));
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(true));
  });

  it("Mod+. stops the run without unpinning; Esc while pinned only blurs", async () => {
    const { body, f } = running();
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    send("Long task");
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    await screen.findByText("Working");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: ".", metaKey: true });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(true));
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true");
    screen.getByTestId("agent-composer").focus();
    esc();
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true");
    expect(focused()).not.toBe("agent-composer");
  });
});

describe("Dock v2: a pinned dock resized below 640 (review 1z W14)", () => {
  const setWidth = (w: number) =>
    act(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: w });
      window.dispatchEvent(new Event("resize"));
    });
  afterEach(() => setWidth(1024));

  it("becomes an unpinned sheet that Esc dismisses", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    setWidth(390);
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBeUndefined());
    expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread");
    // The sheet's drag handle (grab bar + header) does not select its title text on a mouse drag, and holds no text field.
    const handle = screen.getByTestId("agent-new-chat").closest(".touch-none") as HTMLElement | null;
    expect(handle?.className).toContain("select-none");
    expect(handle?.querySelector("input, textarea")).toBeNull();
    screen.getByTestId("agent-composer").focus();
    esc();
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("focus"));
    // Back at full width the dock stays unpinned: the person pins again if they want the column.
    setWidth(1024);
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBeUndefined();
  });
});

describe("Dock v2: context stubs (§12 item 12)", () => {
  it("× leaves one item out of this message only", async () => {
    const { body, f } = running();
    renderLayer({ nodes: [node("a"), node("b")], selectedNodeIds: ["a", "b"] });
    openDock();
    await screen.findByTestId("agent-dock");
    expect(screen.getAllByTestId("agent-stub").map((s) => s.textContent)).toEqual(["Title a", "Title b"]);
    fireEvent.click(screen.getAllByTestId("agent-stub-remove")[0]!);
    await waitFor(() => expect(screen.getAllByTestId("agent-stub")).toHaveLength(1));
    send("Like these");
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    const ctx = (f.find("POST", "/api/agent/chat")[0]!.body as { context: { itemIds: string[]; selectedNodeIds: string[] } }).context;
    expect(ctx.itemIds).toEqual(["item-b"]);
    expect(ctx.selectedNodeIds).toEqual(["b"]);
    body.close();
  });
});

describe("Dock v2: reduced motion is opacity only with no delay", () => {
  const keys = (o: object | false) => (o ? Object.keys(o) : []);
  it("every enter and exit variant animates opacity only", () => {
    for (const v of [panelMotion(true), panelMotion(true, "key"), sheetMotion(true), swapMotion(true), stubMotion(true, 4), cardMotion(true, 5)]) {
      expect(keys(v.initial)).toEqual(["opacity"]);
      expect(keys(v.animate)).toEqual(["opacity"]);
      expect(keys(v.exit)).toEqual(["opacity"]);
      expect(JSON.stringify([v.transition, v.exitTransition])).not.toContain("delay");
    }
    for (const t of [shellLayout(true), growLayout(true), pinLayout(true)]) expect(t).toEqual({ duration: 0 });
  });
  it("full motion keeps the springs and the stagger", () => {
    expect(keys(panelMotion(false).initial)).toEqual(["opacity", "scale", "y"]);
    expect(JSON.stringify(stubMotion(false, 2).transition)).toContain("delay");
  });
  it("the mark holds still under reduced motion", () => {
    for (const f of [0, 3, 7, 11]) expect(dot("think", 1, 1, f, true)).toBe(dot("think", 1, 1, 0, true));
  });
});

describe("Dock v2: sheet and result cards", () => {
  it("the 390 sheet dismisses past 40% or on a flick, not after resting", () => {
    expect(shouldDismiss(0.41 * 600, 600, 0, 0)).toBe(true);
    expect(shouldDismiss(100, 600, 0.2, 10)).toBe(true);
    expect(shouldDismiss(100, 600, 0.2, 200)).toBe(false);
    expect(shouldDismiss(100, 600, 0.05, 0)).toBe(false);
  });
  it("result cards render one shared card per item in a 3-column grid", () => {
    const items = ["a", "b", "c"].map((id) => ({ itemId: id, title: `T ${id}`, cover: "/media/x.png" }));
    const onOpen = vi.fn();
    render(<ResultCards items={items} reduced onOpen={onOpen} />);
    const cards = screen.getAllByTestId("agent-result-card");
    expect(cards).toHaveLength(3);
    cards[0]!.focus();
    fireEvent.keyDown(cards[0]!, { key: "ArrowRight" });
    expect(focused()).toBe("agent-result-card");
    expect(document.activeElement).toBe(cards[1]);
    fireEvent.keyDown(cards[1]!, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ itemId: "b" }));
  });
});
