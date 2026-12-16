/** Browser-started jobs only. All requests, including the clicked starts, end in the fetch mock. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ChatMessage, GenEstimateRequest, GenJob } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TurnView } from "@/agent-ui/ChatPanel";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetRunAll, keyTiming } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { turnsFromMessages } from "@/agent-ui/thread";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { resetSaved } from "@/agent-ui/thread/saved";
import { estimateOf, jobOf, json, mockFetch } from "./helpers";

beforeEach(() => {
  __resetAgentStores();
  __resetRunAll();
  resetGenOptionsCache();
  resetSaved();
  keyTiming.pollMs = 5;
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const id = (prefix: string, n: number) => prefix + "_" + String(n).padStart(32, "0");
const choice = { model: "mock-image-1", resolution: "2k" };
const sent = (itemId: string) => ({ itemId, title: "Sample source", part: null, rightsUse: "owned" as const, commercialUse: false });
const request = (n: number): GenEstimateRequest => ({
  mode: "generate", prompt: `Sample ${n}`, sources: n === 1 ? [{ itemId: id("u", 8), part: null }] : [], ...choice,
});
const job = (n: number, over: Partial<GenJob> = {}) => jobOf({
  ...choice, prompt: request(n).prompt, sources: n === 1 ? [{ itemId: id("u", 8), part: null }] : [],
  id: id("g", n), approvalKey: id("a", n), itemId: id("u", n), ...over,
});

function setup({ unknown = false, reuse = false, frame = false } = {}) {
  const place = vi.fn();
  let next = 3;
  const started = new Set<number>();
  const expired = new Set<number>();
  const final = (n: number) => job(n, n === 3
    ? { status: "failure", errorCode: "provider_error", ...(unknown ? { outcome: "unknown" } : {}) }
    : { status: "success" });
  const f = mockFetch({
    "GET /api/generate/a_*": ({ url }) => {
      const n = Number(url.split("a_")[1]);
      return json({ key: started.has(n) ? { status: "job", job: final(n) } : { status: expired.has(n) ? "unknown" : "unused" } });
    },
    "POST /api/generate": ({ body }) => {
      const n = Number((body as { approved: { key: string } }).approved.key.slice(2));
      started.add(n);
      return json({ job: job(n) }, 202);
    },
    "GET /api/generate/g_*": ({ url }) => json({ job: final(Number(url.split("g_")[1])) }),
    "GET /api/items/*": ({ url }) => {
      const itemId = url.split("/").at(-1)!;
      const payload = { width: 512, height: 512, media: { root: "store", path: `uploads/${itemId}.png` } };
      return json({ item: { ...FIXTURES.image, id: itemId, title: "Sample image", summary: "", payload } });
    },
    "POST /api/generate/estimate": ({ body }) => json({ estimate: estimateOf({
      ...choice, credits: 3, approvalKey: id("a", reuse ? 3 : ++next),
      sendsMedia: (body as GenEstimateRequest).sources.map((s) => sent(s.itemId)),
    }) }),
    "GET /api/saves": () => json({ saved: [] }),
    "GET /api/boards": () => json({ boards: [] }),
    "POST /api/boards": () => json({ board: {
      id: "b_sample", slug: "sample", title: "Sample", description: null, cover: null, origin: "user", parentId: null,
      isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null,
    } }),
    "POST /api/saves": () => json({ saves: [] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mount = (conversationId = id("c", 1)) => {
    const message: ChatMessage = {
      id: "sample", role: "assistant", text: "", context: null, conversationId, createdAt: "2026-12-01T00:00:00Z",
      events: [1, 2, 3].map((n) => ({
        type: "estimate", callId: `call-${n}`,
        ...(frame ? { frameRequest: { ...request(n), canvas: { canvasId: "sample", frameId: `frame-${n}` } } } : { request: request(n) }),
        estimate: estimateOf({ ...choice, approvalKey: id("a", n), sendsMedia: request(n).sources.map((s) => sent(s.itemId)) }),
      })),
    };
    const [turn] = turnsFromMessages([message]);
    return render(
      <QueryClientProvider client={client}>
        <ResultCardActionsContext.Provider value={{ place }}><TurnView turn={turn!} /></ResultCardActionsContext.Provider>
      </QueryClientProvider>,
    );
  };
  let view = mount();
  const remount = (reload = false, conversationId?: string) => {
    view.unmount();
    if (reload) {
      __resetRunAll();
      keyTiming.pollMs = 5;
    }
    view = mount(conversationId);
  };
  return { place, remount, expired, reads: (n: number) => f.find("GET", `/api/generate/${id("a", n)}`), starts: () => f.find("POST", "/api/generate"), quotes: () => f.find("POST", "/api/generate/estimate"), saves: () => f.find("POST", "/api/saves") };
}

const cards = () => screen.getAllByTestId("agent-estimate-card");
const click = (el: HTMLElement, name: string) => fireEvent.click(within(el).getByRole("button", { name }));
const run = async (el: HTMLElement) => {
  fireEvent.click(await within(el).findByRole("button", { name: /^Run · 2 credits · / }));
};

it("settles in message order, reports two ready and one failed, and only places and saves ready items", async () => {
  const { starts, quotes, place, saves } = setup();
  expect(screen.getAllByText("Prompt only: no reference image is sent")).toHaveLength(2);
  expect(screen.getByText("Sends Sample source")).toBeTruthy();
  expect(starts()).toHaveLength(0);
  await run(cards()[1]!);
  await run(cards()[2]!);
  await screen.findByText("Failed");
  expect(screen.queryByTestId("agent-generation-summary")).toBeNull();
  expect(starts()).toHaveLength(2);
  await run(cards()[0]!);
  await screen.findByText("2 ready, 1 failed");
  const summary = screen.getByTestId("agent-generation-summary");
  expect(screen.getAllByText("Ready")).toHaveLength(2);
  for (const [index, el] of cards().slice(0, 2).entries()) {
    const result = within(el);
    expect((await result.findByRole("img")).getAttribute("src")).toContain(id("u", index + 1));
    expect(result.getByRole("link", { name: "Open" }).getAttribute("href")).toBe(`/i/${id("u", index + 1)}`);
    expect(result.getAllByRole("button").map((b) => b.textContent).sort()).toEqual(["Good", "Needs a fix", "Place on canvas", "Save to board"]);
  }
  const failed = within(cards()[2]!);
  expect(failed.getByText("The image provider failed")).toBeTruthy();
  expect(failed.getAllByRole("button").map((b) => b.textContent)).toEqual(["Try again"]);
  click(cards()[0]!, "Good");
  expect(within(cards()[0]!).getByText("Good").getAttribute("aria-pressed")).toBe("true");
  expect(within(cards()[1]!).getByText("Good").getAttribute("aria-pressed")).toBe("false");
  click(summary, "Place all");
  await waitFor(() => expect(place.mock.calls.map(([item]) => item.itemId)).toEqual([id("u", 1), id("u", 2)]));
  click(summary, "Save to board");
  fireEvent.change(await screen.findByTestId("agent-save-search"), { target: { value: "Sample" } });
  fireEvent.click(screen.getByTestId("agent-save-new"));
  await waitFor(() => expect(saves()[0]?.body).toMatchObject({ itemIds: [id("u", 1), id("u", 2)] }));
  expect(quotes()).toHaveLength(0);
  expect(starts()).toHaveLength(3);
});

it("prices a correction with only the previous result, preserving the original and waiting for a separate click", async () => {
  const { starts, quotes } = setup();
  const first = cards()[0]!;
  await run(first);
  await screen.findByText("Ready");
  click(first, "Needs a fix");
  const field = screen.getByRole("textbox", { name: "What should change?" });
  expect(document.activeElement).toBe(field);
  expect((field as HTMLTextAreaElement).value).toBe("");
  fireEvent.change(field, { target: { value: "Remove the duplicate word" } });
  fireEvent.keyDown(field, { key: "Enter" });
  const next = await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expect(quotes().map((c) => c.body)).toEqual([{ mode: "remix", prompt: "Remove the duplicate word", sources: [{ itemId: id("u", 1), part: null }], ...choice }]);
  expect(screen.getByText("Sends: the previous result")).toBeTruthy();
  expect(cards()).toHaveLength(4);
  expect(within(first).getByText("Ready")).toBeTruthy();
  expect(starts()).toHaveLength(1);
  fireEvent.click(next);
  await waitFor(() => expect(starts()[1]?.body).toMatchObject({ approved: { key: id("a", 4), credits: 3 }, sources: [{ itemId: id("u", 1), part: null }] }));
});

it("Try again prices the failed request under a fresh key without starting it", async () => {
  const { starts, quotes } = setup();
  await run(cards()[2]!);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  const next = await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expect(quotes().map((c) => c.body)).toEqual([request(3)]);
  expect(starts()).toHaveLength(1);
  fireEvent.click(next);
  await waitFor(() => expect(starts()[1]?.body).toMatchObject({ approved: { key: id("a", 4) } }));
});

it("refuses a retry quote that repeats the spent key", async () => {
  const { starts } = setup({ reuse: true });
  await run(cards()[2]!);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByText(/Could not get a new approval/);
  expect(cards()).toHaveLength(3);
  expect(starts()).toHaveLength(1);
});

it("holds an unknown outcome even when the legacy status says failure", async () => {
  const { starts, quotes } = setup({ unknown: true });
  for (const el of cards()) await run(el);
  await screen.findByText(/Generation outcome unknown/);
  expect(screen.queryByText("Try again")).toBeNull();
  expect(screen.queryByText("Failed")).toBeNull();
  expect(screen.queryByTestId("agent-generation-summary")).toBeNull();
  expect(starts()).toHaveLength(3);
  expect(quotes()).toHaveLength(0);
});

it("rebuilds a paid fix and its Good mark from a fresh message and server job, with no new start", async () => {
  const { starts, quotes, reads, remount, place, saves } = setup();
  for (const el of cards()) await run(el);
  await screen.findByText("2 ready, 1 failed");
  const reveal = vi.fn();
  Element.prototype.scrollIntoView = reveal;
  click(cards()[0]!, "Needs a fix");
  const field = screen.getByRole("textbox", { name: "What should change?" });
  // The fix form scrolls itself clear of the thread fade and the picks bar.
  expect(reveal.mock.contexts.some((el) => (el as Element).tagName === "FORM")).toBe(true);
  expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
  fireEvent.change(field, { target: { value: "Remove the duplicate word" } });
  fireEvent.keyDown(field, { key: "Enter" });
  const runFix = await screen.findByRole("button", { name: /^Run · 3 credits · / });
  const fix = within(cards()[0]!).getByRole("button", { name: "Needs a fix" });
  expect(fix.hasAttribute("disabled")).toBe(true);
  fireEvent.click(fix);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(runFix);
  await screen.findByText("2 ready, 1 failed, 1 revised");
  expect(fix.hasAttribute("disabled")).toBe(false);
  click(cards()[1]!, "Good");
  expect(starts()).toHaveLength(4);
  remount(true, id("c", 2));
  await screen.findByText("2 ready, 1 failed");
  expect(cards()).toHaveLength(3);
  remount(true);
  await screen.findByText("2 ready, 1 failed, 1 revised");
  expect(reads(4)).toHaveLength(1);
  expect(cards()).toHaveLength(4);
  const restored = within(cards()[1]!);
  expect(restored.getByText("Sends: the previous result")).toBeTruthy();
  expect(restored.getByRole("link", { name: "Open" }).getAttribute("href")).toBe(`/i/${id("u", 4)}`);
  expect(restored.getByText("Good").getAttribute("aria-pressed")).toBe("true");
  expect(restored.queryByTestId("agent-estimate-run")).toBeNull();
  const summary = screen.getByTestId("agent-generation-summary");
  click(summary, "Place all");
  const itemIds = [id("u", 1), id("u", 2), id("u", 4)];
  await waitFor(() => expect(place.mock.calls.map(([item]) => item.itemId)).toEqual(itemIds));
  click(summary, "Save to board");
  fireEvent.change(await screen.findByTestId("agent-save-search"), { target: { value: "Sample" } });
  fireEvent.click(screen.getByTestId("agent-save-new"));
  await waitFor(() => expect(saves()[0]?.body).toMatchObject({ itemIds }));
  expect(starts()).toHaveLength(4);
  expect(quotes()).toHaveLength(1);
});

it("folds an unused retry, blocks duplicates through restore, and unlocks on dismissal or completion", async () => {
  const { starts, quotes, reads, remount } = setup();
  for (const el of cards()) await run(el);
  await screen.findByText("2 ready, 1 failed");
  const retry = () => within(cards()[2]!).getByRole("button", { name: "Try again" });
  fireEvent.click(retry());
  await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expect(retry().hasAttribute("disabled")).toBe(true);
  fireEvent.click(retry());
  remount();
  expect(screen.queryByTestId("agent-estimate-run")).toBeNull();
  await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expect(reads(4)).toHaveLength(1);
  expect(retry().hasAttribute("disabled")).toBe(true);
  fireEvent.click(retry());
  expect(quotes()).toHaveLength(1);
  expect(starts()).toHaveLength(3);
  click(cards()[3]!, "Dismiss");
  expect(retry().hasAttribute("disabled")).toBe(false);
  remount(true);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Run · 3 credits · / }));
  await screen.findByText("2 ready, 1 failed, 1 retried");
  expect(retry().hasAttribute("disabled")).toBe(false);
  expect(starts()).toHaveLength(4);
  expect(quotes()).toHaveLength(2);
});

it("checks expired follow-ups on remount and tolerates corrupt browser storage", async () => {
  const { starts, expired, remount } = setup();
  expect(cards()[0]!.className).not.toContain("min-h-[222px]");
  await run(cards()[2]!);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expired.add(4);
  remount(true);
  await screen.findByText(/This estimate expired/);
  expect(within(cards()[3]!).queryByTestId("agent-estimate-run")).toBeNull();
  localStorage.setItem("stash.gen.results.v1", "{");
  remount(true);
  await screen.findByText("Failed");
  expect(cards()).toHaveLength(3);
  expect(starts()).toHaveLength(1);
});

it("explains where a frame correction will go", async () => {
  setup({ frame: true });
  await run(cards()[0]!);
  fireEvent.click(await screen.findByRole("button", { name: "Needs a fix" }));
  expect(screen.getByText(/Uses this image.*library.*frame unchanged/)).toBeTruthy();
});
