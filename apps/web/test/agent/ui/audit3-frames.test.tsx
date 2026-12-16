/**
 * Audit wave 3 (agent-ui): a frame row clicked while a thread operation is pending changes nothing, and the done
 * capsule after a background frame run reports that run's own outcome.
 */
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores, getSession, renameThread } from "@/agent-ui/store";
import { CONV, controlledBody, json, mockFetch, ndjson } from "./helpers";

const scope = { type: "canvas", canvasId: "frames" } as const;
const chat = "/api/agent/chat";
const el = screen.getByTestId;
const click = (id: string) => fireEvent.click(el(id));
const input = () => el("agent-composer") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const send = () => fireEvent.keyDown(input(), { key: "Enter" });
const start = (conversationId: string) => JSON.stringify({ type: "start", conversationId, runId: "r_" + conversationId.slice(2), model: "claude-opus-5-5" });
const text = (t: string) => JSON.stringify({ type: "text", text: t });
const finished = (conversationId: string, answer: string) => JSON.stringify({ type: "done", conversationId, answer });

afterEach(() => {
  cleanup();
  __resetAgentStores();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function setup(stream: ReturnType<typeof controlledBody>, extra: Parameters<typeof mockFetch>[0] = {}) {
  mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    ["POST " + chat]: () => ndjson(stream.body),
    ...extra,
  });
  const doc = createCanvasDoc();
  const a = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Dawn", x: 0, y: 0 }, LOCAL);
  const clear = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
      <QueryClientProvider client={client}>
        <CanvasAgentLayer doc={doc} canvasId={scope.canvasId} nodes={[]} selectedNodeIds={[a]} viewport={{ x: 0, y: 0, zoom: 1 }}
          point={{ armed: false, clear, arm: vi.fn(), check: () => null, mark: { kind: "box", frameId: a, x: 10, y: 10, w: 20, h: 20, width: 1080, height: 1080, layerIds: [] } }} />
      </QueryClientProvider>
    </AgentCapabilityProvider>,
  );
  click("agent-dock-toggle");
  await waitFor(() => expect(getSession(scope).thread).toBe("empty"));
  return { clear };
}

/** A Parallel run on Dawn in thread CONV, then New chat while it runs. */
async function backgroundRun(stream: ReturnType<typeof controlledBody>) {
  click("agent-parallel");
  type("First");
  send();
  stream.push(start(CONV));
  stream.push(text("Only A"));
  await screen.findByText("Only A");
  click("agent-new-chat");
  await waitFor(() => expect(getSession(scope).conversationId).toBeNull());
}

it("a frame row clicked while a thread operation is pending keeps the draft, the mark and the open thread (astra-agent-ui-sub-r1-1)", async () => {
  const stream = controlledBody();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { clear } = await setup(stream, {
    ["PATCH /api/agent/conversations/" + CONV]: async () => (await gate, json({ conversation: { id: CONV, scope: "canvas:frames", title: "Renamed", createdAt: "", updatedAt: "" } })),
  });
  await backgroundRun(stream);
  await act(async () => {
    stream.push(finished(CONV, "Only A"));
    stream.close();
  });
  await waitFor(() => expect(getSession(scope).busy).toBe(false));
  type("Unsent idea");
  clear.mockClear();
  const renaming = renameThread(scope, CONV, "Renamed");
  await waitFor(() => expect(getSession(scope).op).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
  expect(getSession(scope).conversationId).toBeNull();
  expect(input().value).toBe("Unsent idea");
  expect(clear).not.toHaveBeenCalled();
  await act(async () => {
    release();
    await renaming;
  });
});

it("the done capsule after a background frame run says the run's own outcome (neon-agent-ui-sub-r1-0)", async () => {
  const stream = controlledBody();
  await setup(stream);
  await backgroundRun(stream);
  fireEvent.click(await screen.findByTestId("agent-dock-close"));
  await act(async () => {
    stream.push(finished(CONV, "Only A"));
    stream.close();
  });
  const view = await screen.findByTestId("agent-view");
  expect(view.textContent).toBe("Answer ready · View");
});
