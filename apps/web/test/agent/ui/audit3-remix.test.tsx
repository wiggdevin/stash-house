/**
 * Audit wave 3 (agent-ui): library Remix keeps a newer draft when an older remix finishes, runs exactly the prompt it
 * priced, and still refreshes the grid for a running remix whose record a new estimate replaced.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetKeys, keyTiming } from "@/agent-ui/key-state";
import { __resetAgentStores } from "@/agent-ui/store";
import type { GenEstimate, GenJob } from "@stash/schema";
import { estimateOf, jobOf, json, mockFetch } from "./helpers";

const pollMs = keyTiming.pollMs;
beforeEach(() => {
  __resetAgentStores();
  sessionStorage.clear();
  __resetKeys();
  resetGenOptionsCache();
  localStorage.clear();
  keyTiming.pollMs = 20;
});
afterEach(() => {
  cleanup();
  keyTiming.pollMs = pollMs;
  vi.unstubAllGlobals();
});

type Body = { model?: string; resolution?: string; quality?: string; prompt?: string };
let keys = 0;
const priced = (b: Body, over: Partial<GenEstimate> = {}) =>
  estimateOf({ model: b.model ?? "mock-image-1", resolution: b.resolution ?? "1k", quality: b.quality ?? null, aspect: "1:1", sourceCount: 0, credits: 2, livePrice: true, ...over });

function renderRemix(ids: string[] = ["u_a"]) {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      {ids.map((id) => (
        <div key={id} data-testid={`card-${id}`}>
          <RemixPopover sources={[{ itemId: id, part: null }]} placement="down" />
        </div>
      ))}
    </QueryClientProvider>,
  );
  const itemsRefreshed = () => invalidate.mock.calls.some(([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(["items"]));
  return { itemsRefreshed };
}
const within_ = (id: string) => within(screen.getByTestId(`card-${id}`));
async function estimate(id: string, text: string) {
  const card = within_(id);
  fireEvent.click(card.getByTestId("remix-button"));
  fireEvent.change(await card.findByTestId("remix-prompt-input"), { target: { value: text } });
  fireEvent.click(card.getByTestId("remix-continue"));
}

describe("a finished remix and the draft (astra-agent-ui-top-r1-2)", () => {
  it("keeps a new prompt typed while the remix ran, and still refreshes the grid", async () => {
    let finished = false;
    mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ mode: "remix", status: finished ? "success" : "in_progress" }) }),
    });
    const { itemsRefreshed } = renderRemix();
    await estimate("u_a", "make it blue");
    fireEvent.click(await screen.findByTestId("estimate-run"));
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
    fireEvent.click(screen.getByTestId("remix-button"));
    fireEvent.change(await screen.findByTestId("remix-prompt-input"), { target: { value: "now make it green" } });
    finished = true;
    await waitFor(() => expect(itemsRefreshed()).toBe(true), { timeout: 4000 });
    expect((screen.getByTestId("remix-prompt-input") as HTMLTextAreaElement).value).toBe("now make it green");
  });
});

describe("the priced prompt (astra-agent-ui-top-r1-1)", () => {
  it("runs the text the person saw, not an edit made while the estimate was on its way", async () => {
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    const f = mockFetch({
      "POST /api/generate/estimate": async (c) => (await gate, json({ estimate: priced(c.body as Body) })),
      "POST /api/generate": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }),
    });
    renderRemix();
    await estimate("u_a", "red background");
    const area = screen.getByTestId("remix-prompt-input") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "blue background" } });
    const shown = area.value;
    await act(async () => answer());
    fireEvent.click(await screen.findByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect((f.find("POST", "/api/generate")[0]!.body as Body).prompt).toBe(shown);
  });
});

describe("a running remix whose record a new estimate replaced (opus-agent-ui-top-r2-0)", () => {
  it("still refreshes the grid when it succeeds", async () => {
    let finished = false;
    const keyed = (b: Body) => priced(b, { approvalKey: "a_" + (++keys).toString(16).padStart(32, "0") } as Partial<GenEstimate>);
    const job = (status: GenJob["status"]) => jobOf({ mode: "remix", status });
    mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: keyed(c.body as Body) }),
      "POST /api/generate": () => json({ job: job("in_progress") }, 202),
      "GET /api/generate/*": () => json({ job: job(finished ? "success" : "in_progress") }),
    });
    const { itemsRefreshed } = renderRemix(["u_a", "u_b"]);
    await estimate("u_a", "make it blue");
    fireEvent.click(await screen.findByTestId("estimate-run"));
    await waitFor(() => expect(within_("u_b").getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
    // A second remix on another item, priced while the first one runs.
    await estimate("u_b", "make it gold");
    await within_("u_b").findByTestId("estimate-confirm");
    finished = true;
    await waitFor(() => expect(itemsRefreshed()).toBe(true), { timeout: 4000 });
  });

  it("still refreshes the grid when its polls fail three times after the record was dropped, then recover", async () => {
    const timing = { backoffMs: keyTiming.backoffMs, maxBackoffMs: keyTiming.maxBackoffMs };
    keyTiming.backoffMs = 20;
    keyTiming.maxBackoffMs = 40;
    try {
      let phase: "running" | "failing" | "done" = "running";
      let failed = 0;
      const keyed = (b: Body) => priced(b, { approvalKey: "a_" + (++keys).toString(16).padStart(32, "0") } as Partial<GenEstimate>);
      const job = (status: GenJob["status"]) => jobOf({ mode: "remix", status });
      mockFetch({
        "POST /api/generate/estimate": (c) => json({ estimate: keyed(c.body as Body) }),
        "POST /api/generate": () => json({ job: job("in_progress") }, 202),
        "GET /api/generate/*": () => {
          if (phase === "failing") return (failed++, json({ error: "unavailable" }, 503));
          return json({ job: job(phase === "done" ? "success" : "in_progress") });
        },
      });
      const { itemsRefreshed } = renderRemix(["u_a", "u_b"]);
      await estimate("u_a", "make it blue");
      fireEvent.click(await screen.findByTestId("estimate-run"));
      await waitFor(() => expect(within_("u_b").getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
      await estimate("u_b", "make it gold");
      await within_("u_b").findByTestId("estimate-confirm");
      phase = "failing";
      await waitFor(() => expect(failed).toBeGreaterThanOrEqual(keyTiming.lostAfter + 1), { timeout: 4000 });
      phase = "done";
      await waitFor(() => expect(itemsRefreshed()).toBe(true), { timeout: 4000 });
    } finally {
      Object.assign(keyTiming, timing);
    }
  });
});
