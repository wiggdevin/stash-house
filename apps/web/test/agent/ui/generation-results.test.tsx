import type { ChatMessage, GenEstimateRequest, GenJob } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TurnView } from "@/agent-ui/ChatPanel";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetRunAll, keyTiming } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { turnsFromMessages } from "@/agent-ui/thread";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { resetDrafts } from "@/agent-ui/drafts";
import { resetSaved } from "@/agent-ui/thread/saved";
import { estimateOf, jobOf, json, mockFetch } from "./helpers";

beforeEach(() => { __resetAgentStores(); __resetRunAll(); resetGenOptionsCache(); resetSaved(); resetDrafts(); keyTiming.pollMs = 5; localStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const id = (prefix: string, n: number) => prefix + "_" + String(n).padStart(32, "0");
const choice = { model: "mock-image-1", resolution: "2k" };
const sent = (itemId: string) => ({ itemId, title: "Sample source", part: null, rightsUse: "owned" as const, commercialUse: false });
const request = (n: number): GenEstimateRequest => ({ mode: "generate", prompt: `Sample ${n}`, sources: n === 1 ? [{ itemId: id("u", 8), part: null }] : [], ...choice });
const job = (n: number, over: Partial<GenJob> = {}) => jobOf({ ...choice, prompt: request(n).prompt, sources: n === 1 ? [{ itemId: id("u", 8), part: null }] : [], id: id("g", n), approvalKey: id("a", n), itemId: id("u", n), ...over });

function setup({ subscription = false, unknown = false, reuse = false, frame = false, draft = false, gone = 0, broken = false, placed = false } = {}) {
  const place = vi.fn(), started = new Set<number>(), expired = new Set<number>();
  let next = 3;
  const at = placed ? { canvasId: "sample" } : {};
  const final = (n: number) => job(n, n === 3 ? { status: "failure", errorCode: "provider_error", ...(unknown ? { outcome: "unknown" } : {}) } : { status: "success", ...(subscription ? { provider: "codex" as const, credits: 0 } : {}), ...at });
  const f = mockFetch({
    "GET /api/generate/a_*": ({ url }) => { const n = Number(url.split("a_")[1]); return json({ key: started.has(n) ? { status: "job", job: final(n) } : { status: expired.has(n) ? "unknown" : "unused" } }); },
    "POST /api/generate": ({ body }) => { const n = Number((body as { approved: { key: string } }).approved.key.slice(2)); started.add(n); return json({ job: job(n) }, 202); },
    "GET /api/generate/g_*": ({ url }) => json({ job: final(Number(url.split("g_")[1])) }),
    "GET /api/items/*": ({ url }) => { if (broken) return json({ error: "try again" }, 500); const itemId = url.split("/").at(-1)!; return json({ item: { ...FIXTURES.image, ...(draft ? { provenance: { ...FIXTURES.image.provenance, generation: { jobId: "g_1", mode: "generate", provider: "mock", model: "mock-image-1", prompt: "Sample", sourceItemIds: [], canvasId: null, draft: true } } } : {}), id: itemId, title: "Sample image", summary: "", payload: { width: 512, height: 512, media: { root: "store", path: `uploads/${itemId}.png` } } } }); },
    "POST /api/generate/estimate": ({ body }) => json({ estimate: estimateOf({ ...choice, credits: 3, approvalKey: id("a", reuse ? 3 : ++next), sendsMedia: (body as GenEstimateRequest).sources.map((s) => sent(s.itemId)) }) }),
    "POST /api/items/*": ({ url }) => gone && url.split("/").at(-2) === id("u", gone) ? json({ error: "not found" }, 404) : json({ item: { ...FIXTURES.image, id: url.split("/").at(-2)! } }),
    "GET /api/saves": () => json({ saved: [] }),
    "GET /api/boards": () => json({ boards: [] }),
    "POST /api/boards": () => json({ board: { id: "b_sample", slug: "sample", title: "Sample", description: null, cover: null, origin: "user", parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null } }),
    "POST /api/saves": () => json({ saves: [] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mount = (conversationId = id("c", 1)) => {
    const message: ChatMessage = {
      id: "sample", role: "assistant", text: "", context: null, conversationId, createdAt: "2026-12-01T00:00:00Z",
      events: [1, 2, 3].map((n) => ({ type: "estimate", callId: `call-${n}`, ...(frame ? { frameRequest: { ...request(n), canvas: { canvasId: "sample", frameId: `frame-${n}` } } } : { request: request(n) }), estimate: estimateOf({ ...choice, approvalKey: id("a", n), sendsMedia: request(n).sources.map((s) => sent(s.itemId)) }) })),
    };
    const [turn] = turnsFromMessages([message]);
    return render(<QueryClientProvider client={client}><ResultCardActionsContext.Provider value={{ place }}><TurnView turn={turn!} /></ResultCardActionsContext.Provider></QueryClientProvider>);
  };
  let view = mount();
  const remount = (reload = false, conversationId?: string) => { view.unmount(); if (reload) { __resetRunAll(); keyTiming.pollMs = 5; } view = mount(conversationId); };
  return { place, remount, expired, reads: (n: number) => f.find("GET", `/api/generate/${id("a", n)}`), starts: () => f.find("POST", "/api/generate"), quotes: () => f.find("POST", "/api/generate/estimate"), saves: () => f.find("POST", "/api/saves"), kept: (n: number) => f.find("POST", `/api/items/${id("u", n)}/keep`) };
}

const cards = () => screen.getAllByTestId("agent-estimate-card");
const click = (el: HTMLElement, name: string) => fireEvent.click(within(el).getByRole("button", { name }));
const run = async (el: HTMLElement) => fireEvent.click(await within(el).findByRole("button", { name: /^Run · 2 credits · / }));

it("settles in message order, summarizes ready/failed, marks Good, places and saves only ready items", async () => {
  const { starts, quotes, place, saves } = setup();
  expect(screen.getAllByText("Prompt only: no reference image is sent")).toHaveLength(2);
  expect(screen.getByText("Sends Sample source")).toBeTruthy();
  await run(cards()[1]!); await run(cards()[2]!); await screen.findByText("Failed");
  expect(screen.queryByTestId("agent-generation-summary")).toBeNull();
  await run(cards()[0]!); await screen.findByText("2 ready, 1 failed");
  const summary = screen.getByTestId("agent-generation-summary");
  for (const [i, el] of cards().slice(0, 2).entries()) {
    expect((await within(el).findByRole("img")).getAttribute("src")).toContain(id("u", i + 1));
    expect(within(el).getByRole("link", { name: "Open" }).getAttribute("href")).toBe(`/i/${id("u", i + 1)}`);
    expect(within(el).getAllByRole("button").map((b) => b.textContent).sort()).toEqual(["Good", "Needs a fix", "Place on canvas", "Save to board"]);
  }
  expect(within(cards()[2]!).getAllByRole("button").map((b) => b.textContent)).toEqual(["Try again"]);
  click(cards()[0]!, "Good");
  expect(within(cards()[0]!).getByText("Good").getAttribute("aria-pressed")).toBe("true");
  click(summary, "Place all");
  await waitFor(() => expect(place.mock.calls.map(([item]) => item.itemId)).toEqual([id("u", 1), id("u", 2)]));
  click(summary, "Save to board");
  fireEvent.change(await screen.findByTestId("agent-save-search"), { target: { value: "Sample" } });
  fireEvent.click(screen.getByTestId("agent-save-new"));
  await waitFor(() => expect(saves()[0]?.body).toMatchObject({ itemIds: [id("u", 1), id("u", 2)] }));
  expect(quotes()).toHaveLength(0); expect(starts()).toHaveLength(3);
});

it("prices fix with previous result, restores paid fix & Good mark across reload, handles frame copy", async () => {
  const { starts, quotes, reads, remount, place, saves } = setup();
  for (const el of cards()) await run(el);
  await screen.findByText("2 ready, 1 failed");
  const reveal = vi.fn(); Element.prototype.scrollIntoView = reveal;
  click(cards()[0]!, "Needs a fix");
  const field = screen.getByRole("textbox", { name: "What should change?" });
  expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
  fireEvent.change(field, { target: { value: "Remove duplicate word" } });
  fireEvent.keyDown(field, { key: "Enter" });
  const runFix = await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expect(quotes().map((c) => c.body)).toEqual([{ mode: "remix", prompt: "Remove duplicate word", sources: [{ itemId: id("u", 1), part: null }], ...choice }]);
  expect(within(cards()[0]!).getByRole("button", { name: "Needs a fix" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(runFix);
  await screen.findByText("2 ready, 1 failed, 1 revised");
  click(cards()[1]!, "Good");
  remount(true, id("c", 2)); await screen.findByText("2 ready, 1 failed"); expect(cards()).toHaveLength(3);
  remount(true); await screen.findByText("2 ready, 1 failed, 1 revised");
  expect(reads(4)).toHaveLength(1); expect(cards()).toHaveLength(4);
  expect(within(cards()[1]!).getByText("Good").getAttribute("aria-pressed")).toBe("true");
  click(screen.getByTestId("agent-generation-summary"), "Place all");
  await waitFor(() => expect(place.mock.calls.map(([item]) => item.itemId)).toEqual([id("u", 1), id("u", 2), id("u", 4)]));
  click(screen.getByTestId("agent-generation-summary"), "Save to board");
  fireEvent.change(await screen.findByTestId("agent-save-search"), { target: { value: "Sample" } });
  fireEvent.click(screen.getByTestId("agent-save-new"));
  await waitFor(() => expect(saves()[0]?.body).toMatchObject({ itemIds: [id("u", 1), id("u", 2), id("u", 4)] }));
  expect(starts()).toHaveLength(4);

  cleanup(); __resetRunAll(); keyTiming.pollMs = 5; resetGenOptionsCache(); localStorage.clear();
  setup({ frame: true }); await run(cards()[0]!);
  fireEvent.click(await screen.findByRole("button", { name: "Needs a fix" }));
  expect(screen.getByText(/Uses this image.*Frame unchanged/)).toBeTruthy();
});

it("handles Try again, reused key refusal, unknown outcome hold, dismiss/restore, expired follow-up & corrupt storage", async () => {
  const { starts, quotes, reads, remount } = setup();
  for (const el of cards()) await run(el);
  await screen.findByText("2 ready, 1 failed");
  const retry = () => within(cards()[2]!).getByRole("button", { name: "Try again" });
  fireEvent.click(retry());
  await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expect(retry().hasAttribute("disabled")).toBe(true);
  remount(); await screen.findByRole("button", { name: /^Run · 3 credits · / });
  expect(reads(4)).toHaveLength(1); expect(retry().hasAttribute("disabled")).toBe(true);
  click(cards()[3]!, "Dismiss");
  expect(retry().hasAttribute("disabled")).toBe(false);
  remount(true);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Run · 3 credits · / }));
  await screen.findByText("2 ready, 1 failed, 1 retried");
  expect(quotes()).toHaveLength(2); expect(starts()).toHaveLength(4);

  // Reused key refused; unknown outcome held; expired follow-up & corrupt localStorage tolerated
  cleanup(); __resetRunAll(); keyTiming.pollMs = 5; localStorage.clear();
  const r2 = setup({ reuse: true });
  await run(cards()[2]!); fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByText(/Could not get a new approval/); expect(r2.starts()).toHaveLength(1);

  cleanup(); __resetRunAll(); keyTiming.pollMs = 5; localStorage.clear();
  const r3 = setup({ unknown: true });
  for (const el of cards()) await run(el);
  await screen.findByText(/Generation outcome unknown/);
  expect(screen.queryByText("Try again")).toBeNull(); expect(screen.queryByTestId("agent-generation-summary")).toBeNull();
  expect(r3.quotes()).toHaveLength(0);

  cleanup(); __resetRunAll(); keyTiming.pollMs = 5; localStorage.clear();
  const r4 = setup();
  await run(cards()[2]!); fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: /^Run · 3 credits · / });
  r4.expired.add(4); r4.remount(true);
  await screen.findByText(/This estimate expired/);
  localStorage.setItem("stash.gen.results.v1", "{");
  r4.remount(true); await screen.findByText("Failed"); expect(cards()).toHaveLength(3);
});

it("offers Save on a picture that is not in the library yet, and saves nothing by itself", async () => {
  const { kept } = setup({ draft: true });
  await run(cards()[0]!); await run(cards()[1]!);
  await waitFor(() => expect(screen.getAllByText(/Not in your library yet/)).toHaveLength(2));
  expect([kept(1).length, kept(2).length]).toEqual([0, 0]);
  click(cards()[0]!, "Save to library");
  expect(await within(cards()[0]!).findByText(/In your library/)).toBeTruthy();
  expect(within(cards()[0]!).queryByRole("button", { name: "Save to library" })).toBeNull();
  expect(within(cards()[1]!).getByText(/Not in your library yet/)).toBeTruthy();
  expect([kept(1).length, kept(2).length]).toEqual([1, 0]);
});

it("saves a picture that is placed on the canvas", async () => {
  const { kept, place } = setup({ draft: true });
  await run(cards()[0]!);
  await within(cards()[0]!).findByRole("button", { name: "Save to library" });
  click(cards()[0]!, "Place on canvas");
  await waitFor(() => expect(kept(1)).toHaveLength(1));
  expect(place).toHaveBeenCalledTimes(1);
});

it("saves the rest when one picture was deleted", async () => {
  const { kept } = setup({ draft: true, gone: 1 });
  for (const card of cards()) await run(card);
  fireEvent.click(await screen.findByRole("button", { name: "Save all to library" }));
  await waitFor(() => expect(kept(2)).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("button", { name: /Save (all )?to library/ })).toBeNull());
  expect(kept(1)).toHaveLength(1);
});

it("offers Save when a picture cannot be read, but not for one already on a canvas", async () => {
  setup({ broken: true });
  await run(cards()[0]!);
  expect(await within(cards()[0]!).findByRole("button", { name: "Save to library" })).toBeTruthy();

  cleanup(); __resetRunAll(); keyTiming.pollMs = 5; resetDrafts(); localStorage.clear();
  setup({ broken: true, placed: true });
  await run(cards()[0]!);
  expect(await within(cards()[0]!).findByLabelText("Preview unavailable")).toBeTruthy();
  expect(within(cards()[0]!).queryByRole("button", { name: "Save to library" })).toBeNull();
});

it("requests a new angle from the completed Codex shot without starting another run", async () => {
  const { starts, quotes } = setup({ subscription: true });
  await run(cards()[0]!);
  Element.prototype.scrollIntoView = vi.fn();
  fireEvent.click(await screen.findByRole("button", { name: "New angle or edit" }));
  fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), { target: { value: "From the deck" } });
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await waitFor(() => expect(quotes()).toHaveLength(1));
  expect(quotes()[0]?.body).toMatchObject({ mode: "remix", prompt: "From the deck", sources: [{ itemId: id("u", 1), part: null }] });
  expect(starts()).toHaveLength(1);
});
