/**
 * Review 1z integrator note: the item view (/i/<id>, a z-50 modal) opened under the open dock (z 60). The dock now
 * collapses to its capsule while the item view is open and comes back as it was when it closes, with focus on the
 * result card that opened the item (else the composer).
 */
import { FIXTURES } from "@stash/schema/fixtures";
import type { ChatEvent, ToolResultItem } from "@stash/schema";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";
import { renderLayer } from "./layer";

const nav = vi.hoisted(() => {
  let path = "/canvas/main";
  const subs = new Set<() => void>();
  return {
    get: () => path,
    set(p: string) {
      path = p;
      subs.forEach((f) => f());
    },
    sub(f: () => void) {
      subs.add(f);
      return () => void subs.delete(f);
    },
  };
});
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useRouter: () => ({ push: (p: string) => nav.set(p), back: () => nav.set("/canvas/main") }),
    usePathname: () => useSyncExternalStore(nav.sub, nav.get, nav.get),
  };
});

const img = FIXTURES.image;
const items: ToolResultItem[] = [{ itemId: img.id, title: "Blue hour", cover: null }];
const call: ChatEvent = { type: "tool_call", callId: "k1", name: "search_library", input: { q: "blue" } };
const result: ChatEvent = { type: "tool_result", callId: "k1", name: "search_library", ok: true, summary: "1 item", error: null, items };

beforeEach(() => {
  __resetAgentStores();
  nav.set("/canvas/main");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function threadWithCard() {
  const body = controlledBody();
  mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
  renderLayer();
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  const box = await screen.findByTestId("agent-composer");
  fireEvent.change(box, { target: { value: "find blue" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await act(async () => {
    body.push(JSON.stringify(call));
    body.push(JSON.stringify(result));
    body.push('{"type":"done","conversationId":"c_0123456789abcdef0123456789abcdef","answer":"One."}');
    body.close();
  });
  await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread"));
  return within(await screen.findByTestId("agent-result-cards")).getByTestId("agent-result-card");
}

describe("the dock and the item view", () => {
  it("Open collapses the dock to its capsule; closing restores the thread and focuses the card", async () => {
    const card = await threadWithCard();
    fireEvent.click(within(card).getByTestId("agent-result-open"));
    expect(nav.get()).toBe(`/i/${encodeURIComponent(img.id)}`);
    await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
    expect(screen.getByTestId("agent-dock-toggle")).toBeTruthy(); // the capsule stays
    act(() => nav.set("/canvas/main"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread"));
    await waitFor(() => expect((document.activeElement as HTMLElement | null)?.dataset.itemId).toBe(img.id));
  });

  it("a pinned dock steps aside too and comes back pinned", async () => {
    await threadWithCard();
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    act(() => nav.set(`/i/${encodeURIComponent(img.id)}`));
    await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
    act(() => nav.set("/canvas/main"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
  });

  it("the capsule steps out under the item view (inert, faded) and comes back after it (review BLOCK 1)", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    const toggle = screen.getByTestId("agent-dock-toggle");
    expect(toggle.closest("[inert]")).toBeNull();
    act(() => nav.set(`/i/${encodeURIComponent(img.id)}`));
    expect(toggle.closest("[inert]")).not.toBeNull();
    act(() => nav.set("/canvas/main"));
    expect(screen.getByTestId("agent-dock-toggle").closest("[inert]")).toBeNull();
  });

  it("a closed dock stays closed across the item view", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    act(() => nav.set(`/i/${encodeURIComponent(img.id)}`));
    act(() => nav.set("/canvas/main"));
    expect(screen.queryByTestId("agent-dock")).toBeNull();
  });
});
