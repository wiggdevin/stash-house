// @vitest-environment jsdom
/**
 * Regression tests for P1 (review item 4): the site start prompt never sends over AGENT_MESSAGE_MAX
 * (counted in code points), warns and keeps text when over limit, and never clears the box on any refusal.
 */
import { createCanvasDoc } from "@stash/doc";
import { AGENT_MESSAGE_MAX, type AgentContext, type FrameNode } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { Overlay } from "@/maker/site/overlay";
import { __resetFrameStarts, registerCanvasChat, startInFrame } from "@/maker/site/start";
import { controlledBody, ndjson } from "../../agent/ui/helpers";

const CONV = `c_${"0".repeat(32)}`;
const frame = (id: string, extra: Partial<FrameNode> = {}): FrameNode =>
  ({
    id,
    type: "frame",
    name: `Site ${id}`,
    orderIndex: "a0",
    left: 720,
    top: 450,
    width: 1440,
    height: 900,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    visible: true,
    locked: false,
    parentId: null,
    makeType: "site",
    presetId: "site-desktop",
    background: "#ffffff",
    makeId: null,
    ...extra,
  }) as FrameNode;

const live: AgentContext = {
  surface: "canvas",
  selectedNodeIds: ["f1"],
  itemIds: [],
  viewport: { x: 0, y: 0, zoom: 0.5 },
  visible: { x: 0, y: 0, width: 2000, height: 1200 },
} as AgentContext;

function show(frames: FrameNode[] = [frame("f1")]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
  return render(
    <QueryClientProvider client={qc}>
      {frames.map((f) => (
        <div key={f.id} data-testid={`maker-frame-${f.id}`} tabIndex={-1} />
      ))}
      <Overlay canvasId="c1" doc={createCanvasDoc()} frames={frames} childrenOf={new Map()} selected={new Set(["f1"])} zoom={0.5} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("site start prompt length and refusal preservation", () => {
  it("counts code points, shows warning over 100,000, blocks Enter and Start, and keeps the text", () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    const off = registerCanvasChat("c1", () => live);
    show();

    const field = screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement;
    const sendBtn = screen.getByTestId("site-start-send-f1") as HTMLButtonElement;

    // Exactly at 100,000 code points with an emoji (100,001 UTF-16 code units): allowed, Start enabled.
    const atLimit = "s".repeat(AGENT_MESSAGE_MAX - 1) + "😀";
    fireEvent.change(field, { target: { value: atLimit } });
    expect(field.value).toBe(atLimit);
    const near = screen.getByTestId("site-start-limit-f1");
    expect(near.getAttribute("role")).toBe("status");
    expect(near.textContent).toContain("100,000 / 100,000");
    expect(sendBtn.disabled).toBe(false);

    // One over with an emoji (100,001 code points): warning shown, Start disabled, Enter & submit do nothing.
    const overLimit = "s".repeat(AGENT_MESSAGE_MAX) + "😀";
    fireEvent.change(field, { target: { value: overLimit } });
    expect(field.value).toBe(overLimit);
    const warn = screen.getByTestId("site-start-limit-f1");
    expect(warn.getAttribute("role")).toBe("alert");
    expect(warn.textContent).toContain("1 character over");
    expect(warn.textContent).toContain("100,000");
    expect(sendBtn.disabled).toBe(true);

    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.submit(screen.getByTestId("site-start-card-f1"));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(field.value).toBe(overLimit);

    // Direct call to startInFrame also refuses over-limit text without hitting fetch.
    expect(startInFrame({ canvasId: "c1", frameId: "f1", text: overLimit })).toBe("too-long");
    expect(fetchSpy).not.toHaveBeenCalled();
    off();
  });

  it("keeps the text in the box when the server refuses the chat send (400, 409 busy, 500)", async () => {
    const cases = [
      { label: "400 bad_input", status: 400, body: { type: "error", code: "bad_input", message: "bad chat request" }, prompt: "A site for a seasonal archive" },
      { label: "409 busy", status: 409, body: { type: "error", code: "busy", message: "The agent is still answering here." }, prompt: "A site for a print studio" },
      { label: "500 error", status: 500, body: { type: "error", code: "agent_error", message: "the agent could not start" }, prompt: "A site for an exhibition" },
    ];

    for (const c of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(`${JSON.stringify(c.body)}\n`, { status: c.status, headers: { "content-type": "application/x-ndjson" } })),
      );
      const off = registerCanvasChat("c1", () => live);
      show();

      const field = screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement;
      fireEvent.change(field, { target: { value: c.prompt } });
      fireEvent.click(screen.getByTestId("site-start-send-f1"));

      // After the refusal settles, the start card reappears with the person's text still intact.
      const restored = (await screen.findByTestId("site-start-field-f1")) as HTMLTextAreaElement;
      expect(restored.value, c.label).toBe(c.prompt);

      off();
      cleanup();
      __resetAgentStores();
      __resetFrameStarts();
      vi.unstubAllGlobals();
    }

    // Local refusal (no canvas chat registered): keeps the text and shows the note.
    show();
    const field = screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Keep me on local refusal" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    expect(screen.getByTestId("site-start-note-f1").textContent).toContain("not available");
    expect(field.value).toBe("Keep me on local refusal");
  });

  it("clears the box once the server accepts and finishes the start", async () => {
    const chat = controlledBody();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/api/agent/chat")) return ndjson(chat.body);
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const off = registerCanvasChat("c1", () => live);
    show();

    const field = screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "A site for a summer pop-up" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    await waitFor(() => expect(screen.queryByTestId("site-start-card-f1")).toBeNull());

    await act(async () => {
      chat.push(`{"type":"done","conversationId":"${CONV}","answer":"Planned"}`);
      chat.close();
    });

    const reopened = (await screen.findByTestId("site-start-field-f1")) as HTMLTextAreaElement;
    expect(reopened.value).toBe("");
    off();
  });
});
