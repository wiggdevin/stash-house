import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemAgentActions, itemIsRemixable } from "@/agent-ui/ItemAgentActions";
import { LibraryAgentDock } from "@/agent-ui/LibraryAgentDock";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { __resetKeys } from "@/agent-ui/key-state";
import { __resetAgentStores } from "@/agent-ui/store";
import { clearSelection, selection } from "@/library/stores";
import { estimateOf, fixture, ITEM_ID, jobOf, json, mockFetch, ndjson } from "./helpers";

beforeEach(() => {
  __resetAgentStores();
  sessionStorage.clear();
  __resetKeys();
  clearSelection();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  act(() => selection.set({ active: false, ids: [] }));
});

const IMAGE = FIXTURES.image;
const VIDEO = FIXTURES.video; // has a poster
const BARE_VIDEO: StashItem = { ...FIXTURES.video, id: "fx-video-bare", payload: { ...FIXTURES.video.payload, poster: null } };
const FONT = FIXTURES["font-family"];

function setup(items: StashItem[], ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const it of items) client.setQueryData(["item", it.id], it);
  render(
    <QueryClientProvider client={client}>
      {ui}
      <LibraryAgentDock />
    </QueryClientProvider>,
  );
  return client;
}

const chatRoutes = () => ({
  "GET /api/agent/conversations": () => json({ conversations: [] }),
  "POST /api/agent/chat": () => ndjson(fixture("chat-run.ndjson")),
});

describe("library item actions", () => {
  it("Ask opens the library dock with that item as context", async () => {
    const f = mockFetch(chatRoutes());
    setup([IMAGE], <ItemAgentActions item={IMAGE} />);
    expect(screen.queryByTestId("agent-dock")).toBeNull();
    fireEvent.click(screen.getByTestId("item-ask"));
    const dock = await screen.findByTestId("agent-dock");
    expect(within(dock).getByTestId("agent-context").textContent).toMatch(/item/i);
    fireEvent.change(within(dock).getByTestId("agent-composer"), { target: { value: "What font is this?" } });
    fireEvent.keyDown(within(dock).getByTestId("agent-composer"), { key: "Enter" });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    const body = f.find("POST", "/api/agent/chat")[0]!.body as { scope: unknown; context: { surface: string; itemIds: string[] } };
    expect(body.context).toMatchObject({ surface: "item", itemIds: [IMAGE.id] });
  });

  it("shows Remix only for images and videos with a poster", () => {
    expect([IMAGE, VIDEO, BARE_VIDEO, FONT].map(itemIsRemixable)).toEqual([true, true, false, false]);
    mockFetch({});
    setup([FONT], <ItemAgentActions item={FONT} />);
    expect(screen.getByTestId("item-ask")).toBeTruthy();
    expect(screen.queryByTestId("remix-button")).toBeNull();
  });

  it("Remix: prompt, estimate, run, then a link to the new item", async () => {
    let polls = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ sendsMedia: [{ itemId: IMAGE.id, part: null, title: IMAGE.title, rightsUse: "educational", commercialUse: false }] }) }),
      "POST /api/generate": () => json({ job: jobOf({ mode: "remix" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ mode: "remix", status: polls++ ? "success" : "in_progress" }) }),
    });
    setup([IMAGE], <ItemAgentActions item={IMAGE} />);
    fireEvent.click(screen.getByTestId("remix-button"));
    fireEvent.change(screen.getByTestId("remix-prompt-input"), { target: { value: "at dusk" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    const confirm = await screen.findByTestId("estimate-confirm");
    expect(within(confirm).getAllByTestId("estimate-media")).toHaveLength(1);
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    const est = f.find("POST", "/api/generate/estimate")[0]!.body as Record<string, unknown>;
    expect(est).toMatchObject({ mode: "remix", prompt: "at dusk", sources: [{ itemId: IMAGE.id, part: null }] });
    expect(est.canvas ?? null).toBeNull();
    fireEvent.click(within(confirm).getByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect((f.find("POST", "/api/generate")[0]!.body as { maxCredits: number }).maxCredits).toBe(2);
    const link = await screen.findByTestId("generation-open", {}, { timeout: 4000 });
    expect(link.getAttribute("href")).toBe(`/i/${ITEM_ID}`);
  });
});

describe("grid selection actions", () => {
  it("Ask pins the selection as the dock's context", async () => {
    const f = mockFetch(chatRoutes());
    setup([IMAGE, FONT], <SelectionAgentActions itemIds={[IMAGE.id, FONT.id]} />);
    fireEvent.click(screen.getByTestId("selection-ask"));
    const dock = await screen.findByTestId("agent-dock");
    fireEvent.change(within(dock).getByTestId("agent-composer"), { target: { value: "Compare these" } });
    fireEvent.keyDown(within(dock).getByTestId("agent-composer"), { key: "Enter" });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f.find("POST", "/api/agent/chat")[0]!.body as { context: unknown }).context).toMatchObject({
      surface: "library",
      itemIds: [IMAGE.id, FONT.id],
    });
  });

  it.each([
    [[IMAGE], true],
    [[IMAGE, VIDEO], true],
    [[IMAGE, FONT], false],
    [[BARE_VIDEO], false],
  ] as const)("Remix shown only when every selected item is an image or video with a poster (%#)", (items, shown) => {
    mockFetch({});
    setup([...items], <SelectionAgentActions itemIds={items.map((i) => i.id)} />);
    expect(!!screen.queryByTestId("remix-button")).toBe(shown);
  });

  it("hides Remix for an id the cache does not know", () => {
    mockFetch({});
    setup([], <SelectionAgentActions itemIds={["u_unknown"]} />);
    expect(screen.queryByTestId("remix-button")).toBeNull();
  });
});

describe("every control has a testid and an accessible name", () => {
  const CONTROLS = "button,a[href],input,textarea,select,[role=switch]";
  const unnamed = (el: Element) => {
    const label = el.getAttribute("aria-label") || el.getAttribute("title") || (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest("label")?.textContent || el.textContent;
    return !label?.trim();
  };

  it("item actions, open remix popover and the library dock", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ allowed: false, reason: "Cap reached." }) }),
    });
    setup([IMAGE], <ItemAgentActions item={IMAGE} />);
    fireEvent.click(screen.getByTestId("remix-button"));
    let controls = [...document.body.querySelectorAll(CONTROLS)];
    expect(controls.length).toBeGreaterThan(3);
    expect(controls.filter((el) => !el.getAttribute("data-testid")).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
    expect(controls.filter(unnamed).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);

    fireEvent.change(screen.getByTestId("remix-prompt-input"), { target: { value: "x" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("item-ask"));
    await screen.findByTestId("agent-dock");
    controls = [...document.body.querySelectorAll(CONTROLS)];
    expect(controls.filter((el) => !el.getAttribute("data-testid")).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
    expect(controls.filter(unnamed).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
  });
});

it("audit 3: a library Remix resumes from the dock after reload clears the selection", async () => {
  const key = "a_" + "5".repeat(32);
  let reloaded = false;
  const f = mockFetch({
    "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
    "POST /api/generate": () => Promise.reject(new Error("lost response")),
    [`GET /api/generate/${key}`]: () => json({ key: reloaded
      ? { status: "job", job: jobOf({ approvalKey: key, status: "success", mode: "remix" }) }
      : { status: "unknown" } }),
  });
  selection.set({ active: true, ids: [IMAGE.id] });
  setup([IMAGE], <SelectionAgentActions itemIds={[IMAGE.id]} />);
  fireEvent.click(screen.getByTestId("remix-button"));
  fireEvent.change(screen.getByTestId("remix-prompt-input"), { target: { value: "at dusk" } });
  fireEvent.click(screen.getByTestId("remix-continue"));
  await screen.findByTestId("estimate-confirm");
  fireEvent.click(screen.getByTestId("estimate-run"));
  await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("held"));

  cleanup();
  __resetKeys();
  clearSelection();
  reloaded = true;
  setup([IMAGE], null);
  const link = await screen.findByTestId("generation-open");
  expect(link.getAttribute("href")).toBe(`/i/${ITEM_ID}`);
  expect(f.find("GET", `/api/generate/${key}`).length).toBeGreaterThan(0);
  expect(f.find("POST", "/api/generate")).toHaveLength(1);
});
