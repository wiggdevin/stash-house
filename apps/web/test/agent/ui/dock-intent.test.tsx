/**
 * Dock intent (brief 2026-12-08, decisions 1 and 2): one composer that always talks to the agent, one explicit image
 * control with its own field and Generate button, and mock results labelled as placeholders.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenerationCard, Part } from "@/agent-ui/ChatPanel";
import { GenerationStatus } from "@/agent-ui/GenerationStatus";
import { __resetAgentStores } from "@/agent-ui/store";
import { toolSummaryText } from "@/agent-ui/thread";
import { node, renderLayer } from "./layer";
import { estimateOf, fixture, jobOf, json, mockFetch, ndjson } from "./helpers";

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SENTENCES = [
  "design me a landing page for a coffee brand, to look at on a mobile phone. Is there a prompt you would give me for that?",
  "Okay, use the proper create more video, please.",
  "No, use the prompt you created and make it. Make the scroll website on mobile view.",
  "Make the mobile site now of the prompt you created.",
];

function routes() {
  return mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "POST /api/agent/chat": () => ndjson(fixture("chat-run.ndjson")),
    "POST /api/generate/estimate": () => json({ estimate: estimateOf() }),
    "POST /api/generate": () => json({ job: jobOf() }, 202),
  });
}

describe("one composer, no Ask/Make switch (decision 1)", () => {
  it("has no mode switch in the dock", async () => {
    routes();
    renderLayer({ nodes: [node("img")], selectedNodeIds: ["img"] });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    expect(document.querySelector('[data-testid^="agent-mode-"]')).toBeNull();
    expect(screen.queryByRole("group", { name: "Mode" })).toBeNull();
    expect(screen.getByTestId("agent-composer")).toBeTruthy();
  });

  it.each(SENTENCES.map((s, i) => [i + 1, s] as const))("sentence %i + Enter sends 1 chat request and 0 generate requests", async (_n, text) => {
    const f = routes();
    // A remixable selection is on the canvas: free text must still never become an image prompt.
    renderLayer({ nodes: [node("img")], selectedNodeIds: ["img"] });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const box = await screen.findByTestId("agent-composer");
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f.find("POST", "/api/agent/chat")[0]!.body as { message: string }).message).toBe(text);
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
  });
});

describe("the explicit image control (decision 1)", () => {
  it("opens the image form with its own field; Generate estimates first, then generates with the mock provider", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ credits: 3 }) }),
      "POST /api/generate": () => json({ job: jobOf({ credits: 3, canvasId: "main", nodeId: "n_ph", status: "success" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success" }) }),
    });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    const toggle = screen.getByTestId("agent-image-toggle");
    expect(toggle.getAttribute("aria-label")).toBe("Make an image");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const bar = screen.getByTestId("prompt-bar");
    // The chat composer stays: the image field is a separate field.
    expect(screen.getByTestId("agent-composer")).toBeTruthy();
    expect(within(bar).queryByTestId("agent-composer")).toBeNull();
    fireEvent.change(within(bar).getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(within(bar).getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ mode: "generate", prompt: "a red chair" });
  });

  it("Enter in the image field does not send a chat message", async () => {
    const f = routes();
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    const input = screen.getByTestId("prompt-input");
    fireEvent.change(input, { target: { value: "a red chair" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByTestId("estimate-confirm");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
  });
});

describe("image form safety (decision 1, Neon audit D7)", () => {
  it("Esc in the image field closes the image form, not the dock", async () => {
    routes();
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    const input = screen.getByTestId("prompt-input");
    input.focus();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    expect(screen.getByTestId("agent-dock")).toBeTruthy();
    expect(screen.getByTestId("agent-image-toggle").getAttribute("aria-expanded")).toBe("false");
  });

  // Neon review WARN 7: Esc closes the image form wherever focus is in the dock; closing the dock resets it.
  it("Esc with focus in the chat composer closes the open image form first, not the dock", async () => {
    routes();
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    const composer = screen.getByTestId("agent-composer");
    composer.focus();
    fireEvent.keyDown(composer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    expect(screen.getByTestId("agent-dock")).toBeTruthy();
  });

  it("closing the dock resets the image form, so reopening shows the chat composer only", async () => {
    routes();
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    expect(screen.getByTestId("prompt-bar")).toBeTruthy();
    // A click outside an empty dock closes it (S1 → S0) with the image form still open.
    fireEvent.pointerDown(document.body);
    await screen.findByTestId("agent-dock-toggle");
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-composer");
    expect(screen.queryByTestId("prompt-bar")).toBeNull();
    expect(screen.getByTestId("agent-image-toggle").getAttribute("aria-expanded")).toBe("false");
  });

  // Neon review NIT 3.
  it("Cancel on the cost confirm puts focus back in the image field", async () => {
    routes();
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    // Safari does not focus a clicked button: the field blurs and nothing in the dock holds focus, so the confirm's
    // focus trap has no opener to give focus back to and the Cancel handler decides.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const cancel = await screen.findByTestId("estimate-cancel");
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("prompt-input")));
  });

  it("a double click on Run sends one generation request", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ credits: 3 }) }),
      "POST /api/generate": () => json({ job: jobOf({ credits: 3, canvasId: "main", nodeId: "n_ph", status: "success" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success" }) }),
    });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const run = await screen.findByTestId("estimate-run");
    fireEvent.click(run);
    fireEvent.click(run);
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });
});

describe("a mock result says it is a placeholder (decision 2)", () => {
  it("audit 12: a frame job reports its target and the unplaced result's library link", () => {
    const reason = "made, not placed: the frame changed";
    const job = jobOf({ provider: "higgsfield", canvasId: "main", frameId: "frame" });
    const onDismiss = () => {};
    const { rerender } = render(<GenerationStatus flow={{ phase: "running", job }} where="canvas" onDismiss={onDismiss} />);
    const pill = screen.getByTestId("generation-status");
    expect.soft(pill.textContent).toBe("Generating for the frame…");
    rerender(<GenerationStatus flow={{ phase: "done", job: { ...job, status: "success", landing: { placed: false, reason } } }} where="canvas" onDismiss={onDismiss} />);
    expect(pill.textContent).toContain(reason);
    expect(screen.getByTestId("generation-open").getAttribute("href")).toBe(`/i/${job.itemId}`);
  });

  it("the chat card names a mock image as a placeholder", () => {
    render(<GenerationCard job={jobOf({ status: "success", provider: "mock" })} />);
    const card = screen.getByTestId("agent-generation-card");
    expect(card.dataset.placeholder).toBe("true");
    expect(card.textContent).toContain("Placeholder");
    expect(card.textContent).toContain("mock");
  });

  it("a real provider's card has no placeholder label", () => {
    render(<GenerationCard job={jobOf({ status: "success", provider: "higgsfield" })} />);
    const card = screen.getByTestId("agent-generation-card");
    expect(card.dataset.placeholder).toBe("false");
    expect(card.textContent).not.toContain("Placeholder");
  });

  it("the status pill says the mock result is a placeholder, not a ready image", () => {
    render(<GenerationStatus flow={{ phase: "done", job: jobOf({ status: "success", provider: "mock" }) } as never} where="canvas" onDismiss={() => {}} onClearHeld={() => {}} />);
    const pill = screen.getByTestId("generation-status");
    expect(pill.textContent).toContain("Placeholder");
    expect(pill.textContent).not.toContain("Ready on the canvas");
  });
});

it("audit 16: Tab wraps inside the 390 px sheet and its cost confirm", async () => {
  vi.stubGlobal("innerWidth", 390);
  routes();
  renderLayer();
  const toggle = screen.getByTestId("agent-dock-toggle");
  toggle.focus();
  fireEvent.click(toggle);
  const expand = await screen.findByTestId("agent-expand");
  expand.focus();
  fireEvent.click(expand);
  const sheet = await screen.findByRole("dialog", { name: "Agent chat" });
  const wrap = (root: HTMLElement) => {
    const controls = [...root.querySelectorAll<HTMLElement>("button:not([disabled]), textarea, select:not([disabled])")].filter((el) => !el.closest("[inert]"));
    const first = controls[0]!;
    const last = controls.at(-1)!;
    last.focus();
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(first);
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);
  };
  wrap(sheet);
  fireEvent.click(screen.getByTestId("agent-image-toggle"));
  const prompt = await screen.findByTestId("prompt-input");
  fireEvent.change(prompt, { target: { value: "a red chair" } });
  const generate = screen.getByTestId("prompt-generate");
  generate.focus();
  fireEvent.click(generate);
  const confirm = await screen.findByTestId("estimate-confirm");
  wrap(confirm);
  fireEvent.click(screen.getByTestId("estimate-cancel"));
  expect(sheet.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).toBe(generate);
  fireEvent.keyDown(generate, { key: "Escape" });
  fireEvent.click(screen.getByTestId("agent-dock-close"));
  const reopened = await screen.findByTestId("agent-expand");
  await waitFor(() => expect(document.activeElement).toBe(reopened));
  fireEvent.keyDown(reopened, { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("agent-dock-toggle")));
});

describe("the built make is recorded in the tool line, not shown (decision 4)", () => {
  it("strips the make id from site tool lines", () => {
    for (const name of ["build_site", "edit_site", "rebuild_site_section"] as const) {
      expect(toolSummaryText({ name, summary: "site rev 2, make m_0123abcd", error: null })).toBe("site rev 2");
    }
  });
});

// Neon review BLOCK 2 (F6, lead decision): no Spend switch; an image is made only after a Run click on an estimate.
describe("the agent never starts a generation by itself (decision 1, no exception)", () => {
  const REQ = { mode: "generate" as const, prompt: "a blue lamp", sources: [], canvas: { canvasId: "main" } };
  const MEDIA = [{ itemId: "img_1", part: null, title: "Blue hour", rightsUse: "educational" as const, commercialUse: false }];

  it("the dock has no Spend switch and a message never asks for generation", async () => {
    const f = routes();
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    expect(screen.queryByTestId("agent-allow-generation")).toBeNull();
    const box = screen.getByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "make a lamp" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).not.toHaveProperty("allowGeneration");
  });

  it("the estimate card shows provider, credits, cap headroom and rights, and Run posts that estimate once", async () => {
    const f = mockFetch({
      "POST /api/generate": () => json({ job: jobOf({ credits: 3, prompt: "a blue lamp" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success", prompt: "a blue lamp" }) }),
    });
    // A card that streams in this session (live at mount) runs on its own estimate.
    render(<Part part={{ kind: "estimate", callId: "call_1", estimate: estimateOf({ credits: 3, spentToday: 5, dailyCap: 20, sendsMedia: MEDIA }), request: REQ }} live />);
    const card = screen.getByTestId("agent-estimate-card");
    expect(card.textContent).toContain("mock · mock-image");
    expect(card.textContent).toContain("3 credits");
    expect(card.textContent).toContain("5 of 20 spent today, 15 left");
    expect(within(card).getByTestId("rights-chip").dataset.rights).toBe("educational");
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    const run = within(card).getByTestId("agent-estimate-run");
    fireEvent.click(run);
    fireEvent.click(run);
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-status").textContent).toMatch(/placeholder/i), { timeout: 4000 });
    const posts = f.find("POST", "/api/generate");
    expect(posts).toHaveLength(1);
    // Run sends the priced provider and model (G-A3) and the whole approved tuple (Sol review WARN 1).
    const approved = { provider: "mock", model: "mock-image", resolution: null, quality: null, aspect: "1:1", sourceCount: 0, credits: 3 };
    expect(posts[0]!.body).toEqual({ ...REQ, model: "mock-image", provider: "mock", maxCredits: 3, approved });
  });

  it("Run is disabled past the cap, and a card without its request has no Run", () => {
    // A live card's Run is held back by the cap (a history card's "Check price" is not: Sol review WARN 2).
    render(<Part part={{ kind: "estimate", callId: "a", estimate: estimateOf({ allowed: false, reason: "over the cap" }), request: REQ }} live />);
    expect((screen.getByTestId("agent-estimate-run") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    render(<Part part={{ kind: "estimate", callId: "b", estimate: estimateOf() }} live={false} />);
    expect(screen.queryByTestId("agent-estimate-run")).toBeNull();
  });
});
