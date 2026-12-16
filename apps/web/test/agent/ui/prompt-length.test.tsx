// @vitest-environment jsdom
/**
 * Regression tests for P1: prompt length limits never silently cut text in chat, generation forms, or companion chat,
 * count Unicode code points to match Zod schemas, and enforce model-specific promptMax from the options catalog.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_MESSAGE_MAX,
  ChatRequestSchema,
  GenOptionsResponseSchema,
  type GenEstimateRequest,
  type GenJob,
  type GenOptions,
} from "@stash/schema";
import { MANAGE } from "@/agent-server/connect/broker";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { Composer } from "@/agent-ui/dock/Composer";
import { ImageForm, type MakeConfig } from "@/agent-ui/dock/ImageForm";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { GenerationResultActions } from "@/agent-ui/GenerationResultActions";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { __resetAgentStores } from "@/agent-ui/store";
import { renderLayer } from "./layer";

const MODEL_PROMPT_MAX = 1200;

const CATALOG: GenOptions = {
  provider: "mock",
  livePrice: true,
  paidRun: false,
  defaults: { generate: "alpha", remix: "alpha" },
  models: [
    {
      id: "alpha",
      label: "Alpha",
      kind: "image",
      modes: ["generate", "remix"],
      resolution: { values: ["1k"], default: "1k" },
      quality: null,
      maxSources: 4,
      settings: [{ id: "resolution", label: "Level", values: ["1k"], default: "1k", level: true }],
      slots: [
        { id: "prompt", label: "Prompt", max: 1, requiredIn: ["generate", "remix"] },
        { id: "sources", label: "Source images", max: 4, requiredIn: ["remix"] },
      ],
      limits: { promptMax: MODEL_PROMPT_MAX, sourcesMax: 4, sideMin: 256, sideMax: 4096 },
    },
  ],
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

function StatefulComposer({ onSend }: { onSend: () => void }) {
  const [value, setValue] = useState("");
  return (
    <Composer
      value={value}
      setValue={setValue}
      busy={false}
      placeholder="Ask anything"
      inputRef={createRef<HTMLTextAreaElement>()}
      onSend={onSend}
      onStop={() => {}}
      onEmptyBackspace={() => {}}
      onRecall={() => {}}
      reduced={true}
    />
  );
}

function StatefulImageForm({ onGenerate, onRemix }: { onGenerate: (n: number) => void; onRemix: () => void }) {
  const [value, setValue] = useState("");
  const make: MakeConfig = {
    value,
    setValue,
    canRemix: false,
    remixCount: 0,
    busyMode: null,
    onGenerate,
    onRemix,
  };
  return <ImageForm make={make} />;
}

describe("P1: prompt length without silent truncation", () => {
  it("options fixture passes GenOptionsResponseSchema with a model promptMax lower than 4,000", () => {
    const parsed = GenOptionsResponseSchema.safeParse(OPTIONS_RESPONSE);
    expect(parsed.success).toBe(true);
    expect(MODEL_PROMPT_MAX).toBeLessThan(4000);
  });

  it("composer removes maxLength, counts code points (emoji at/over 100,000), shows count in last 10%, and disables Send", () => {
    const onSend = vi.fn();
    render(<StatefulComposer onSend={onSend} />);
    const area = screen.getByTestId("agent-composer") as HTMLTextAreaElement;
    const send = screen.getByTestId("agent-send") as HTMLButtonElement;

    expect(area.getAttribute("maxlength")).toBeNull();
    expect(area.maxLength).toBe(-1);

    // 4,303 characters: below 90% threshold, no warning, Send enabled
    const longOk = "a".repeat(4300) + "END";
    fireEvent.change(area, { target: { value: longOk } });
    expect(area.value).toBe(longOk);
    expect(screen.queryByTestId("agent-composer-limit")).toBeNull();
    expect(send.disabled).toBe(false);

    // Near limit (last 10% of 100,000 -> 92,000): shows count, Send enabled
    const nearText = "n".repeat(92_000);
    fireEvent.change(area, { target: { value: nearText } });
    expect(area.value.length).toBe(92_000);
    const nearLine = screen.getByTestId("agent-composer-limit");
    expect(nearLine.textContent).toContain("92,000");
    expect(nearLine.textContent).toContain("100,000");
    expect(send.disabled).toBe(false);

    // Exactly at limit with an emoji (99,999 + "😀" = 100,000 code points, 100,001 UTF-16 units): Send enabled
    const atLimitEmoji = "a".repeat(AGENT_MESSAGE_MAX - 1) + "😀";
    expect(atLimitEmoji.length).toBe(AGENT_MESSAGE_MAX + 1);
    fireEvent.change(area, { target: { value: atLimitEmoji } });
    expect(area.value).toBe(atLimitEmoji);
    const atLimitLine = screen.getByTestId("agent-composer-limit");
    expect(atLimitLine.getAttribute("role")).toBe("status");
    expect(atLimitLine.textContent).toContain("100,000 / 100,000");
    expect(send.disabled).toBe(false);
    fireEvent.keyDown(area, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);

    // One over limit with an emoji (100,000 + "😀" = 100,001 code points): warning, Send disabled
    const oneOverEmoji = "a".repeat(AGENT_MESSAGE_MAX) + "😀";
    fireEvent.change(area, { target: { value: oneOverEmoji } });
    expect(area.value).toBe(oneOverEmoji);
    const oneOverLine = screen.getByTestId("agent-composer-limit");
    expect(oneOverLine.getAttribute("role")).toBe("alert");
    expect(oneOverLine.textContent).toContain("1 character over");
    expect(oneOverLine.textContent).toContain("100,000");
    expect(send.disabled).toBe(true);

    // Over limit (100,500): keeps all text, warns with overage and limit, disables Send + Enter
    const overText = "x".repeat(100_497) + "END";
    fireEvent.change(area, { target: { value: overText } });
    expect(area.value.length).toBe(100_500);
    expect(area.value.endsWith("END")).toBe(true);
    const overLine = screen.getByTestId("agent-composer-limit");
    expect(overLine.textContent).toContain("500");
    expect(overLine.textContent).toContain("100,000");
    expect(send.disabled).toBe(true);

    fireEvent.keyDown(area, { key: "Enter" });
    fireEvent.submit(screen.getByTestId("agent-form"));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("DockShell send guard counts code points: sends 100,000 code points with emoji and blocks 100,001", async () => {
    const chatBodies: { message: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/agent/conversations")) {
          return new Response(JSON.stringify({ conversations: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/agent/models")) {
          return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/agent/chat")) {
          chatBodies.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(`{"type":"done","conversationId":"c_${"0".repeat(32)}","answer":"ok"}\n`, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          });
        }
        return new Response(JSON.stringify(OPTIONS_RESPONSE), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const area = (await screen.findByTestId("agent-composer")) as HTMLTextAreaElement;
    // Wait for initial thread restore so Send is not blocked.
    await waitFor(() => expect(screen.queryByTestId("agent-thread-pending")).toBeNull());

    // One over with emoji: blocked, nothing posted.
    const oneOver = "d".repeat(AGENT_MESSAGE_MAX) + "😀";
    fireEvent.change(area, { target: { value: oneOver } });
    fireEvent.submit(screen.getByTestId("agent-form"));
    expect(chatBodies).toHaveLength(0);

    // Exactly at 100,000 code points with emoji: allowed and posted untouched.
    const atLimit = "d".repeat(AGENT_MESSAGE_MAX - 1) + "😀";
    fireEvent.change(area, { target: { value: atLimit } });
    fireEvent.submit(screen.getByTestId("agent-form"));
    await waitFor(() => expect(chatBodies).toHaveLength(1));
    expect(chatBodies[0]!.message).toBe(atLimit);
  });

  it("ChatRequestSchema raises AGENT_MESSAGE_MAX to 100,000 and counts code points (emoji at/over limit)", () => {
    expect(AGENT_MESSAGE_MAX).toBe(100_000);
    const detailedPrompt = "Detailed brief section. ".repeat(220); // > 5000 chars
    expect(
      ChatRequestSchema.safeParse({
        scope: { type: "library" },
        message: detailedPrompt,
        context: { surface: "library", selectedNodeIds: [], itemIds: [] },
      }).success,
    ).toBe(true);
    expect(
      ChatRequestSchema.safeParse({
        scope: { type: "library" },
        message: "a".repeat(AGENT_MESSAGE_MAX - 1) + "😀",
        context: { surface: "library", selectedNodeIds: [], itemIds: [] },
      }).success,
    ).toBe(true);
    expect(
      ChatRequestSchema.safeParse({
        scope: { type: "library" },
        message: "a".repeat(AGENT_MESSAGE_MAX) + "😀",
        context: { surface: "library", selectedNodeIds: [], itemIds: [] },
      }).success,
    ).toBe(false);
  });

  it("ImageForm loads model promptMax (1,200) from catalog, counts code points with emoji, and blocks over-limit submit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/generate/options")) {
          return new Response(JSON.stringify(OPTIONS_RESPONSE), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ error: "preview skipped" }), { status: 400, headers: { "content-type": "application/json" } });
      }),
    );
    const onGenerate = vi.fn();
    const onRemix = vi.fn();
    render(<StatefulImageForm onGenerate={onGenerate} onRemix={onRemix} />);
    const area = screen.getByTestId("prompt-input") as HTMLTextAreaElement;
    const generateBtn = screen.getByTestId("prompt-generate") as HTMLButtonElement;

    // Wait for the valid options catalog (promptMax 1,200) to load.
    const limitsLine = await screen.findByTestId("make-limits");
    expect(limitsLine.textContent).toContain("1,200");

    expect(area.getAttribute("maxlength")).toBeNull();
    expect(area.maxLength).toBe(-1);

    // Exactly at 1,200 code points with an emoji (1,201 UTF-16 units): allowed, Generate enabled.
    const atLimit = "p".repeat(MODEL_PROMPT_MAX - 1) + "😀";
    fireEvent.change(area, { target: { value: atLimit } });
    expect(area.value).toBe(atLimit);
    const near = screen.getByTestId("prompt-limit");
    expect(near.getAttribute("role")).toBe("status");
    expect(near.textContent).toContain("1,200 / 1,200");
    expect(generateBtn.disabled).toBe(false);

    // One over 1,200 with an emoji (1,201 code points): keeps text, warns, disables Generate, blocks Enter/submit.
    const oneOver = "p".repeat(MODEL_PROMPT_MAX) + "😀";
    fireEvent.change(area, { target: { value: oneOver } });
    expect(area.value).toBe(oneOver);
    const warn = screen.getByTestId("prompt-limit");
    expect(warn.getAttribute("role")).toBe("alert");
    expect(warn.textContent).toContain("1 character over");
    expect(warn.textContent).toContain("1,200");
    expect(generateBtn.disabled).toBe(true);

    fireEvent.keyDown(area, { key: "Enter" });
    fireEvent.submit(screen.getByTestId("prompt-bar"));
    expect(onGenerate).not.toHaveBeenCalled();
    expect(onRemix).not.toHaveBeenCalled();
  });

  it("RemixPopover loads model promptMax (1,200) from catalog, counts code points with emoji, and blocks over-limit submit", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/generate/options")) {
        return new Response(JSON.stringify(OPTIONS_RESPONSE), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("remix-button"));
    const area = (await screen.findByTestId("remix-prompt-input")) as HTMLTextAreaElement;
    const submitBtn = screen.getByTestId("remix-continue") as HTMLButtonElement;

    expect(area.getAttribute("maxlength")).toBeNull();
    expect(area.maxLength).toBe(-1);

    // Type 1,201 code points (with emoji) and wait for the catalog's 1,200 limit to load.
    const oneOver = "r".repeat(MODEL_PROMPT_MAX) + "😀";
    fireEvent.change(area, { target: { value: oneOver } });
    const warn = await screen.findByTestId("remix-prompt-limit");
    await waitFor(() => expect(warn.textContent).toContain("1,200"));
    expect(area.value).toBe(oneOver);
    expect(warn.getAttribute("role")).toBe("alert");
    expect(warn.textContent).toContain("1 character over");
    expect(submitBtn.disabled).toBe(true);

    fireEvent.submit(screen.getByTestId("remix-prompt"));
    const estimateCalls = fetchSpy.mock.calls.filter(([u]) => String(u).includes("/api/generate/estimate"));
    expect(estimateCalls).toHaveLength(0);

    // Exactly at 1,200 code points with an emoji (1,201 UTF-16 units): allowed, Estimate enabled.
    const atLimit = "r".repeat(MODEL_PROMPT_MAX - 1) + "😀";
    fireEvent.change(area, { target: { value: atLimit } });
    expect(area.value).toBe(atLimit);
    const near = screen.getByTestId("remix-prompt-limit");
    expect(near.getAttribute("role")).toBe("status");
    expect(near.textContent).toContain("1,200 / 1,200");
    expect(submitBtn.disabled).toBe(false);
  });

  it("GenerationResultActions fix form loads model promptMax (1,200), counts code points with emoji, and blocks over-limit submit", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/generate/options")) {
        return new Response(JSON.stringify(OPTIONS_RESPONSE), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const now = new Date().toISOString();
    const job: GenJob = {
      id: "g_" + "a".repeat(32),
      mode: "generate",
      provider: "mock",
      model: "alpha",
      prompt: "a blue vase",
      sources: [],
      status: "success",
      itemId: "u_" + "b".repeat(32),
      canvasId: null,
      nodeId: null,
      credits: 1,
      requestedBy: "user",
      errorCode: null,
      createdAt: now,
      updatedAt: now,
    };
    const request: GenEstimateRequest = { mode: "generate", prompt: "a blue vase", sources: [] };
    render(
      <GenerationResultActions
        job={job}
        request={request}
        status="Saved"
        marked={false}
        onMark={() => {}}
        pendingQuote={false}
        onEstimate={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Needs a fix" }));
    const area = screen.getByLabelText("What should change?") as HTMLTextAreaElement;
    const submitBtn = screen.getByRole("button", { name: "Estimate" }) as HTMLButtonElement;

    expect(area.getAttribute("maxlength")).toBeNull();
    expect(area.maxLength).toBe(-1);

    // Type 1,201 code points (with emoji) and wait for the catalog's 1,200 limit to load.
    const oneOver = "f".repeat(MODEL_PROMPT_MAX) + "😀";
    fireEvent.change(area, { target: { value: oneOver } });
    const warn = await screen.findByTestId("agent-fix-limit");
    await waitFor(() => expect(warn.textContent).toContain("1,200"));
    expect(area.value).toBe(oneOver);
    expect(warn.getAttribute("role")).toBe("alert");
    expect(warn.textContent).toContain("1 character over");
    expect(submitBtn.disabled).toBe(true);

    fireEvent.submit(screen.getByTestId("agent-fix-form"));
    const estimateCalls = fetchSpy.mock.calls.filter(([u]) => String(u).includes("/api/generate/estimate"));
    expect(estimateCalls).toHaveLength(0);

    // Exactly at 1,200 code points with an emoji (1,201 UTF-16 units): allowed, Estimate enabled.
    const atLimit = "f".repeat(MODEL_PROMPT_MAX - 1) + "😀";
    fireEvent.change(area, { target: { value: atLimit } });
    expect(area.value).toBe(atLimit);
    const near = screen.getByTestId("agent-fix-limit");
    expect(near.getAttribute("role")).toBe("status");
    expect(near.textContent).toContain("1,200 / 1,200");
    expect(submitBtn.disabled).toBe(false);
  });

  it("AgentConnections companion chat matches broker 4,000 code-point limit with emoji", async () => {
    const connId = "a".repeat(32);
    const atLimit = "c".repeat(3999) + "😀";
    const oneOver = "c".repeat(4000) + "😀";
    // Broker schema counts Unicode code points: 4,000 passes, 4,001 fails.
    expect(MANAGE.safeParse({ action: "send", id: connId, message: atLimit }).success).toBe(true);
    expect(MANAGE.safeParse({ action: "send", id: connId, message: oneOver }).success).toBe(false);

    const sent: unknown[] = [];
    const connections = [
      {
        id: connId,
        name: "Companion",
        kind: "companion",
        scope: { type: "canvas", canvasId: "main" },
        expires: Date.now() + 3600_000,
        lastSeen: null,
        history: [],
        job: null,
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          sent.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ connections }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    render(<AgentConnections initialCanvas="main" />);
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
    const area = screen.getByLabelText("Message") as HTMLTextAreaElement;
    const sendBtn = screen.getByRole("button", { name: "Send to my agent" }) as HTMLButtonElement;

    // One over with emoji (4,001 code points): warning, disabled, does not submit.
    fireEvent.change(area, { target: { value: oneOver } });
    expect(area.value).toBe(oneOver);
    expect(screen.getByRole("alert").textContent).toContain("1 character over");
    expect(screen.getByRole("alert").textContent).toContain("4,000");
    expect(sendBtn.disabled).toBe(true);
    fireEvent.submit(area.form!);
    expect(sent).toHaveLength(0);

    // Exactly at 4,000 code points with emoji (4,001 UTF-16 units): enabled and submits.
    fireEvent.change(area, { target: { value: atLimit } });
    expect(area.value).toBe(atLimit);
    expect(screen.getByRole("status").textContent).toContain("4,000 / 4,000");
    expect(sendBtn.disabled).toBe(false);
    fireEvent.click(sendBtn);
    await waitFor(() => expect(sent).toHaveLength(1));
  });
});
