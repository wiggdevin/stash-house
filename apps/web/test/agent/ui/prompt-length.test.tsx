// @vitest-environment jsdom
import { AGENT_MESSAGE_MAX, ChatRequestSchema, GenOptionsResponseSchema, type GenEstimateRequest, type GenJob, type GenOptions } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MANAGE } from "@/agent-server/connect/broker";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { GenerationResultActions } from "@/agent-ui/GenerationResultActions";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { Composer } from "@/agent-ui/dock/Composer";
import { ImageForm } from "@/agent-ui/dock/ImageForm";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetAgentStores } from "@/agent-ui/store";
import { jobOf, json, mockFetch, ndjson } from "./helpers";
import { renderLayer } from "./layer";

const MODEL_PROMPT_MAX = 1200;
const CATALOG: GenOptions = {
  provider: "mock", livePrice: true, paidRun: false, defaults: { generate: "alpha", remix: "alpha" },
  models: [{
    id: "alpha", label: "Alpha", kind: "image", modes: ["generate", "remix"], resolution: { values: ["1k"], default: "1k" }, quality: null, maxSources: 4,
    settings: [{ id: "resolution", label: "Level", values: ["1k"], default: "1k", level: true }],
    slots: [{ id: "prompt", label: "Prompt", max: 1, requiredIn: ["generate", "remix"] }, { id: "sources", label: "Source images", max: 4, requiredIn: ["remix"] }],
    limits: { promptMax: MODEL_PROMPT_MAX, sourcesMax: 4, sideMin: 256, sideMax: 4096 },
  }],
};
const OPTIONS_RESPONSE = { options: CATALOG };

afterEach(() => {
  cleanup();
  resetGenOptionsCache();
  __resetAgentStores();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function assertLimit(area: HTMLTextAreaElement, submitBtn: HTMLButtonElement, limitEl: () => Promise<HTMLElement>, max: number, ch: string, label: string, onBlockedSubmit: () => void) {
  expect([area.getAttribute("maxlength"), area.maxLength]).toEqual([null, -1]);
  const oneOver = ch.repeat(max) + "😀";
  fireEvent.change(area, { target: { value: oneOver } });
  const warn = await limitEl();
  await waitFor(() => expect(warn.textContent).toContain(label));
  expect([area.value, warn.getAttribute("role"), submitBtn.disabled]).toEqual([oneOver, "alert", true]);
  expect(warn.textContent).toContain("1 character over");
  onBlockedSubmit();

  const atLimit = ch.repeat(max - 1) + "😀";
  fireEvent.change(area, { target: { value: atLimit } });
  const near = await limitEl();
  expect([area.value, near.getAttribute("role"), submitBtn.disabled]).toEqual([atLimit, "status", false]);
  expect(near.textContent).toContain(`${label} / ${label}`);
  return atLimit;
}

describe("prompt length limits without silent truncation", () => {
  it("validates schemas, Composer thresholds, and DockShell code-point send guard", async () => {
    expect([GenOptionsResponseSchema.safeParse(OPTIONS_RESPONSE).success, AGENT_MESSAGE_MAX]).toEqual([true, 100_000]);
    const ctx = { surface: "library" as const, selectedNodeIds: [], itemIds: [] };
    expect(ChatRequestSchema.safeParse({ scope: { type: "library" }, message: "Detailed brief. ".repeat(350), context: ctx }).success).toBe(true);
    expect(ChatRequestSchema.safeParse({ scope: { type: "library" }, message: "a".repeat(AGENT_MESSAGE_MAX - 1) + "😀", context: ctx }).success).toBe(true);
    expect(ChatRequestSchema.safeParse({ scope: { type: "library" }, message: "a".repeat(AGENT_MESSAGE_MAX) + "😀", context: ctx }).success).toBe(false);

    const onSend = vi.fn();
    const Comp = () => {
      const [v, setV] = useState("");
      return <Composer value={v} setValue={setV} busy={false} placeholder="Ask" inputRef={createRef<HTMLTextAreaElement>()} onSend={onSend} onStop={() => {}} onEmptyBackspace={() => {}} onRecall={() => {}} reduced />;
    };
    render(<Comp />);
    const area = screen.getByTestId("agent-composer") as HTMLTextAreaElement;
    const sendBtn = screen.getByTestId("agent-send") as HTMLButtonElement;
    fireEvent.change(area, { target: { value: "a".repeat(4300) + "END" } });
    expect([screen.queryByTestId("agent-composer-limit"), sendBtn.disabled]).toEqual([null, false]);
    fireEvent.change(area, { target: { value: "n".repeat(92_000) } });
    expect(screen.getByTestId("agent-composer-limit").textContent).toContain("92,000");
    await assertLimit(area, sendBtn, () => screen.findByTestId("agent-composer-limit"), AGENT_MESSAGE_MAX, "a", "100,000", () => {
      fireEvent.keyDown(area, { key: "Enter" });
      fireEvent.submit(screen.getByTestId("agent-form"));
      expect(onSend).toHaveBeenCalledTimes(0);
    });
    fireEvent.keyDown(area, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    cleanup();

    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "GET /api/agent/models": () => json({ models: [] }),
      "POST /api/agent/chat": () => ndjson(`{"type":"done","conversationId":"c_${"0".repeat(32)}","answer":"ok"}\n`),
      "GET /api/generate/options": () => json(OPTIONS_RESPONSE),
    });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const dockArea = (await screen.findByTestId("agent-composer")) as HTMLTextAreaElement;
    await waitFor(() => expect(screen.queryByTestId("agent-thread-pending")).toBeNull());
    fireEvent.change(dockArea, { target: { value: "d".repeat(AGENT_MESSAGE_MAX) + "😀" } });
    fireEvent.submit(screen.getByTestId("agent-form"));
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    const atLimit = "d".repeat(AGENT_MESSAGE_MAX - 1) + "😀";
    fireEvent.change(dockArea, { target: { value: atLimit } });
    fireEvent.submit(screen.getByTestId("agent-form"));
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f.find("POST", "/api/agent/chat")[0]!.body as { message: string }).message).toBe(atLimit);
  });

  it("enforces model promptMax (1,200) across ImageForm, RemixPopover, and GenerationResultActions", async () => {
    const f = mockFetch({ "GET /api/generate/options": () => json(OPTIONS_RESPONSE), "POST /api/generate/preview": () => json({ error: "skip" }, 400) });
    const onGenerate = vi.fn(), onRemix = vi.fn();
    const Form = () => {
      const [value, setValue] = useState("");
      return <ImageForm make={{ value, setValue, canRemix: false, remixCount: 0, busyMode: null, onGenerate, onRemix }} />;
    };
    render(<Form />);
    expect((await screen.findByTestId("make-limits")).textContent).toContain("1,200");
    await assertLimit(screen.getByTestId("prompt-input") as HTMLTextAreaElement, screen.getByTestId("prompt-generate") as HTMLButtonElement, () => screen.findByTestId("prompt-limit"), MODEL_PROMPT_MAX, "p", "1,200", () => {
      fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
      fireEvent.submit(screen.getByTestId("prompt-bar"));
      expect([onGenerate.mock.calls.length, onRemix.mock.calls.length]).toEqual([0, 0]);
    });
    cleanup(); resetGenOptionsCache();

    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" /></QueryClientProvider>);
    fireEvent.click(screen.getByTestId("remix-button"));
    await assertLimit((await screen.findByTestId("remix-prompt-input")) as HTMLTextAreaElement, screen.getByTestId("remix-continue") as HTMLButtonElement, () => screen.findByTestId("remix-prompt-limit"), MODEL_PROMPT_MAX, "r", "1,200", () => {
      fireEvent.submit(screen.getByTestId("remix-prompt"));
      expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
    });
    cleanup(); resetGenOptionsCache();

    const job: GenJob = jobOf({ model: "alpha", prompt: "a blue vase", status: "success", credits: 1 });
    const req: GenEstimateRequest = { mode: "generate", prompt: "a blue vase", sources: [] };
    render(<GenerationResultActions job={job} request={req} status="Saved" marked={false} onMark={() => {}} pendingQuote={false} onEstimate={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Needs a fix" }));
    await assertLimit(screen.getByLabelText("What should change?") as HTMLTextAreaElement, screen.getByRole("button", { name: "Estimate" }) as HTMLButtonElement, () => screen.findByTestId("agent-fix-limit"), MODEL_PROMPT_MAX, "f", "1,200", () => {
      fireEvent.submit(screen.getByTestId("agent-fix-form"));
      expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
    });
  });

  it("AgentConnections companion chat matches broker 4,000 code-point limit with emoji", async () => {
    const connId = "a".repeat(32);
    expect([MANAGE.safeParse({ action: "send", id: connId, message: "c".repeat(3999) + "😀" }).success, MANAGE.safeParse({ action: "send", id: connId, message: "c".repeat(4000) + "😀" }).success]).toEqual([true, false]);
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") { sent.push(JSON.parse(String(init.body))); return json({}); }
      return json({ connections: [{ id: connId, name: "Companion", kind: "companion", scope: { type: "canvas", canvasId: "main" }, expires: Date.now() + 3600_000, lastSeen: null, history: [], job: null }] });
    }));
    render(<AgentConnections initialCanvas="main" />);
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
    const area = screen.getByLabelText("Message") as HTMLTextAreaElement;
    const sendBtn = screen.getByRole("button", { name: "Send to my agent" }) as HTMLButtonElement;
    await assertLimit(area, sendBtn, async () => screen.queryByRole("alert") ?? screen.getByRole("status"), 4000, "c", "4,000", () => {
      fireEvent.submit(area.form!);
      expect(sent).toHaveLength(0);
    });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(sent).toHaveLength(1));
  });
});
