import { FRAME_SETTLING_MESSAGE as settling } from "@/frame-settling";
import { createSection, addShape, createCanvasDoc, createFrame, getFrame, LOCAL, setLocked } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores, getSession, sendChat, stopChat } from "@/agent-ui/store";
import { DockShell } from "@/agent-ui/dock/DockShell";
import { CONTINUE_MESSAGE } from "@/agent-ui/thread";
import { CONV, controlledBody, json, mockFetch, ndjson } from "./helpers";

const scope = { type: "canvas", canvasId: "frames" } as const;
const B = "c_" + "b".repeat(32);
const chat = "/api/agent/chat";
const el = screen.getByTestId;
const click = (id: string) => fireEvent.click(el(id));
const input = () => el("agent-composer") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const send = () => fireEvent.keyDown(input(), { key: "Enter" });
const on = () => el("agent-parallel").getAttribute("aria-pressed");
const turn = (conversationId: string) =>
  JSON.stringify({ type: "start", conversationId, runId: "r_" + conversationId.slice(2), model: "claude-opus-5-5" });
const text = (text: string) => JSON.stringify({ type: "text", text });
const finished = (conversationId: string, answer: string) => JSON.stringify({ type: "done", conversationId, answer });
const timeout = JSON.stringify({ type: "error", code: "timeout", message: "Time limit" });

afterEach(() => {
  cleanup();
  __resetAgentStores();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function setup(reply: () => Response | Promise<Response>, google = false) {
  const http = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    ["POST " + chat]: reply,
    ["PATCH /api/agent/conversations/" + B]: () => json({ conversation: { id: B, scope: "canvas:frames", title: "Dusk", createdAt: "", updatedAt: "" } }),
  });
  const doc = createCanvasDoc();
  const a = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Dawn", x: 0, y: 0 }, LOCAL);
  const b = createFrame(doc, { makeType: "motion", presetId: "motion-wide", name: "Dusk", x: 2000, y: 0 }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const clear = vi.fn();
  const view = (ids: string[], mark = false) => (
    <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: google ? "actor" : null }}>
      <QueryClientProvider client={client}>
        <CanvasAgentLayer
          doc={doc}
          canvasId={scope.canvasId}
          nodes={[]}
          selectedNodeIds={ids}
          viewport={{ x: 0, y: 0, zoom: 1 }}
          point={
            mark
              ? {
                  armed: false,
                  clear,
                  arm: vi.fn(),
                  check: () => null,
                  mark: { kind: "box", frameId: a, x: 10, y: 10, w: 20, h: 20, width: 1080, height: 1080, layerIds: [] },
                }
              : undefined
          }
        />
      </QueryClientProvider>
    </AgentCapabilityProvider>
  );
  const { rerender } = render(view([a]));
  click("agent-dock-toggle");
  await waitFor(() => expect(getSession(scope).thread).toBe("empty"));
  return {
    a,
    b,
    doc,
    http,
    clear,
    select: (ids: string[], mark = false) => rerender(view(ids, mark)),
    requests: () => http.find("POST", chat).map((c) => c.body),
  };
}

it("leaves the ordinary single-frame body and Stop alone", async () => {
  const stream = controlledBody();
  const { a, b, select, requests } = await setup(() => ndjson(stream.body));
  type("Keep all tools");
  send();
  await waitFor(() => expect(requests()).toHaveLength(1));
  expect(JSON.stringify(requests()[0]).replace(a, "FRAME")).toMatchInlineSnapshot(
    `"{"scope":{"type":"canvas","canvasId":"frames"},"message":"Keep all tools","context":{"surface":"canvas","selectedNodeIds":["FRAME"],"itemIds":[],"viewport":{"x":0,"y":0,"zoom":1},"visible":{"x":24,"y":24,"width":976,"height":720}},"model":"claude-opus-5-5"}"`,
  );
  select([b]);
  expect(el("agent-stop")).toBeTruthy();
  expect(screen.queryByTestId("agent-send")).toBeNull();
  click("agent-stop");
});

it("offers a second frame, keeps both streams separate, stops only the background row and titles the new chat", async () => {
  const first = controlledBody(),
    second = controlledBody();
  let n = 0;
  const { a, b, select, http, requests } = await setup(() => ndjson(n++ ? second.body : first.body));
  expect(on()).toBe("false");
  click("agent-parallel");
  type("First");
  send();
  first.push(turn(CONV));
  first.push(text("Only A"));
  await screen.findByText("Only A");
  expect(el("agent-stop")).toBeTruthy();
  select([b]);
  expect(on()).toBe("false");
  expect(screen.getByText(/Turn Parallel on to send/)).toBeTruthy();
  type("Second");
  send();
  expect(el("agent-send").hasAttribute("disabled")).toBe(true);
  expect(requests()).toHaveLength(1);
  click("agent-parallel");
  send();
  second.push(turn(B));
  second.push(text("Only B"));
  await screen.findByText("Only B");
  expect(requests()).toMatchObject([
    { parallel: true, context: { selectedNodeIds: [a] } },
    { parallel: true, context: { selectedNodeIds: [b] } },
  ]);
  expect(requests()[1]).not.toHaveProperty("conversationId");
  expect(await sendChat(scope, "direct", { surface: "canvas", selectedNodeIds: [a], itemIds: [] })).toBe("refused");
  expect(el("agent-thread").textContent).not.toContain("Only A");
  type("Draft for Dusk");
  first.push(text("A again"));
  fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
  await screen.findByText(/A again/);
  expect(input().value).toBe("");
  expect(el("agent-thread").textContent).not.toContain("Only B");
  fireEvent.click(screen.getByRole("button", { name: "Open Dusk" }));
  expect(input().value).toBe("Draft for Dusk");
  fireEvent.click(screen.getByRole("button", { name: "Stop Dawn" }));
  await waitFor(() => expect(first.cancelled).toBe(true));
  expect(second.cancelled).toBe(false);
  expect(screen.getByText("Stopped")).toBeTruthy();
  second.push(finished(B, "Only B"));
  second.close();
  await waitFor(() => expect(getSession(scope).busy).toBe(false));
  expect(http.find("PATCH", "/api/agent/conversations/" + B)[0]?.body).toEqual({ title: "Dusk" });
  expect(on()).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
  expect(el("agent-thread").textContent).toContain("A again");
  expect(screen.queryByRole("button", { name: "Open Dawn" })).toBeNull();
});

it("keeps a New chat draft when a frame row opens and gives it back on New chat (audit 2)", async () => {
  const stream = controlledBody();
  await setup(() => ndjson(stream.body));
  click("agent-parallel");
  type("First");
  send();
  stream.push(turn(CONV));
  stream.push(text("Only A"));
  await screen.findByText("Only A");
  click("agent-new-chat");
  await waitFor(() => expect(getSession(scope).conversationId).toBeNull());
  type("Unsent idea");
  fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
  await waitFor(() => expect(getSession(scope).conversationId).toBe(CONV));
  expect(input().value).toBe("");
  click("agent-new-chat");
  expect(input().value).toBe("Unsent idea");
  fireEvent.click(screen.getByRole("button", { name: "Stop Dawn" }));
  await waitFor(() => expect(stream.cancelled).toBe(true));
});

it.each(["none", "multiple", "layer", "group", "site", "locked", "google", "library"])("does not offer parallel for %s", async (reason) => {
  if (reason === "library") {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    render(
      <DockShell
        scope={{ type: "library" }}
        title="Library"
        getContext={() => ({ surface: "library", itemIds: [], selectedNodeIds: [] })}
        bottom={{ wide: 0, narrow: 0 }}
        placeholder="Ask"
      />,
    );
    click("agent-dock-toggle");
  } else {
    const { doc, a, b, select } = await setup(() => json({}), reason === "google");
    if (reason !== "google") {
      click("agent-parallel");
      if (reason === "locked") act(() => setLocked(doc, [a], true, LOCAL));
      else if (reason === "site") select([createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL)]);
      else if (reason === "layer") select([addShape(doc, { frameId: a, shape: "ellipse", width: 100, height: 100 }, LOCAL)]);
      else select(reason === "none" ? [] : reason === "multiple" ? [a, b] : [createSection(doc, { left: 0, top: 0 }, LOCAL)]);
      expect(el("agent-send-notice").textContent).toMatch(/off/i);
      expect(getFrame(doc, a)).toBeTruthy();
    }
  }
  expect(screen.queryByTestId("agent-parallel")).toBeNull();
});

const refusal = (status: number, message: string) =>
  ndjson(JSON.stringify({ type: "error", code: status === 409 ? "busy" : "bad_input", message }), status);
it.each([
  [409, "another run is already working on this frame"],
  [409, "a run that may change the whole canvas is working: a parallel run waits for it"],
  [409, "this conversation already has a live run: one run per conversation"],
  [409, "2 runs are already working on this canvas"],
  [409, "another run would resume the same CLI session: one writer per session"],
  [409, settling],
  [400, "the selected frame is locked"],
  [400, "this request opens a panel, which needs the whole canvas"],
  [400, "a parallel run takes no site selection, picks or picked references"],
] as const)(
  "keeps the draft, box and choice on %s %s",
  async (status, message) => {
    const { a, select, clear, requests } = await setup(() => refusal(status, message));
    select([a], true);
    type("Keep this");
    click("agent-parallel");
    send();
    await waitFor(() => expect(getSession(scope).busy).toBe(false), { timeout: 6000 });
    expect(el("agent-send-notice").textContent).toBe(message);
    expect(on()).toBe("true");
    expect(input().value).toBe("Keep this");
    expect(clear).not.toHaveBeenCalled();
    expect(el("agent-point-chip")).toBeTruthy();
    expect(requests()).toHaveLength(message === settling ? 5 : 1);
    expect(requests()[0]).toMatchObject({ parallel: true, mark: { frameId: a, kind: "box" } });
    expect(getSession(scope).turns).toHaveLength(0);
  },
  8000,
);

it("retries only a settling frame without a second send and consumes its mark on acceptance", async () => {
  let n = 0;
  const { a, select, clear, requests } = await setup(() => (n++ ? ndjson([turn(CONV), finished(CONV, "Ready")].join("\n")) : refusal(409, settling)));
  select([a], true);
  type("Edit");
  click("agent-parallel");
  send();
  await screen.findByText(/finishing up/i);
  await waitFor(() => expect(el("agent-thread").textContent).toContain("Ready"), { timeout: 3000 });
  expect(requests()).toHaveLength(2);
  expect(requests()[1]).toEqual(requests()[0]);
  expect(clear).toHaveBeenCalled();
  expect(input().value).toBe("");
});

it.each([true, false])("Continue reuses the fence only on its original selected frame (same %s)", async (same) => {
  const { b, select, requests } = await setup(() => ndjson([turn(CONV), timeout].join("\n")));
  type("Adjust");
  click("agent-parallel");
  send();
  await screen.findByTestId("agent-continue");
  if (!same) {
    select([b]);
    expect(screen.getByText(/Continue will use all tools/)).toBeTruthy();
  }
  click("agent-continue");
  await waitFor(() => expect(requests()).toHaveLength(2));
  expect(requests()[1]).toMatchObject({ message: CONTINUE_MESSAGE, conversationId: CONV });
  expect(Object.hasOwn(requests()[1] as object, "parallel")).toBe(same);
});

it.each(["done", "error", "limit"])("keeps the background %s row until opened", async (status) => {
  const first = controlledBody(),
    second = controlledBody();
  let n = 0;
  const { b, select } = await setup(() => ndjson(n++ ? second.body : first.body));
  type("First");
  click("agent-parallel");
  send();
  first.push(turn(CONV));
  first.push(text("Alpha"));
  await screen.findByText("Alpha");
  select([b]);
  type("Second");
  click("agent-parallel");
  send();
  second.push(turn(B));
  second.push(text("Beta"));
  await screen.findByText("Beta");
  first.push(
    status === "done" ? finished(CONV, "Alpha") : status === "limit" ? timeout : JSON.stringify({ type: "error", code: "agent_error", message: "Failed" }),
  );
  first.close();
  const row = screen.getByRole("button", { name: "Open Dawn" });
  await waitFor(() => expect(row.textContent?.toLowerCase()).toContain(status));
  expect(el("agent-thread").textContent).not.toContain("Alpha");
  fireEvent.click(row);
  expect(el("agent-thread").textContent).toContain("Alpha");
  expect(el("agent-thread").getAttribute("aria-busy")).toBeNull();
  expect(screen.queryByRole("button", { name: "Open Dawn" })).toBeNull();
  expect(screen.queryByTestId("agent-continue")).toBeNull();
  click("agent-stop");
  await waitFor(() => expect(second.cancelled).toBe(true));
});

it("refuses a second turn in place without attaching it to the running thread", async () => {
  const first = controlledBody();
  let n = 0;
  const { b, select } = await setup(() => (n++ ? refusal(409, "Frame taken") : ndjson(first.body)));
  type("First");
  click("agent-parallel");
  send();
  first.push(turn(CONV));
  first.push(text("Alpha"));
  await screen.findByText("Alpha");
  select([b]);
  type("Second");
  click("agent-parallel");
  send();
  await screen.findByText("Frame taken");
  expect(input().value).toBe("Second");
  expect(getSession(scope).conversationId).toBe(CONV);
  expect(el("agent-thread").textContent).not.toContain("Second");
  expect(on()).toBe("true");
  expect(first.cancelled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Stop Dawn" }));
  await waitFor(() => expect(first.cancelled).toBe(true));
});

it("does not broaden or retarget a refused second send when the first reply ends", async () => {
  const first = controlledBody();
  let n = 0;
  const { b, select, requests } = await setup(() => {
    if (!n++) return ndjson(first.body);
    if (n === 2) return refusal(400, "Remove picks");
    return ndjson([turn(B), finished(B, "Accepted")].join("\n"));
  });
  type("First");
  click("agent-parallel");
  send();
  first.push(turn(CONV));
  first.push(text("Alpha"));
  await screen.findByText("Alpha");
  select([b]);
  type("Second");
  click("agent-parallel");
  send();
  await screen.findByText("Remove picks");
  first.push(finished(CONV, "Alpha"));
  first.close();
  await waitFor(() => expect(getSession(scope).busy).toBe(false));
  expect(on()).toBe("true");
  send();
  await waitFor(() => expect(requests()).toHaveLength(3));
  expect(requests()[2]).toEqual(requests()[1]);
});

it("Stop during settling cancels the retry and keeps the unsent draft", async () => {
  const { requests } = await setup(() => refusal(409, settling));
  type("Wait");
  click("agent-parallel");
  send();
  await screen.findByText(/finishing up/i);
  click("agent-stop");
  await waitFor(() => expect(getSession(scope).busy).toBe(false));
  expect(requests()).toHaveLength(1);
  expect(input().value).toBe("Wait");
  expect(on()).toBe("true");
});

async function workingFirst(next: () => Response) {
  const first = controlledBody();
  let n = 0;
  const dock = await setup(() => (n++ ? next() : ndjson(first.body)));
  type("First");
  click("agent-parallel");
  send();
  first.push(turn(CONV));
  first.push(text("Alpha"));
  await screen.findByText("Alpha");
  dock.select([dock.b]);
  return { ...dock, first };
}

it.each(["never pressed", "pressed", "emptied", "empty at end"])("requires an explicit choice for a second draft (%s)", async (action) => {
  const id = action === "pressed" ? B : CONV;
  const { first, requests } = await workingFirst(() => ndjson([turn(id), finished(id, "Done")].join("\n")));
  type("Second");
  expect(on()).toBe("false");
  if (action !== "never pressed") click("agent-parallel");
  if (action === "empty at end") type("");
  first.push(finished(CONV, "Alpha"));
  first.close();
  await waitFor(() => expect(getSession(scope).busy).toBe(false));
  if (action === "emptied") {
    expect(on()).toBe("true");
    type("");
  }
  expect(on()).toBe(action === "pressed" ? "true" : "false");
  if (!input().value) type("Unrelated");
  send();
  await waitFor(() => expect(requests()).toHaveLength(2));
  if (action === "pressed") {
    expect(requests()[1]).not.toHaveProperty("conversationId");
    expect(requests()[1]).toMatchObject({ parallel: true, message: "Second" });
  } else {
    expect(requests()[1]).not.toHaveProperty("parallel");
    expect(requests()[1]).toMatchObject({ conversationId: CONV });
  }
});

it("keeps an idle frame's history and conversation id on a parallel follow-up", async () => {
  let n = 0;
  const { requests } = await workingFirst(() => ndjson([turn(B), finished(B, n++ ? "Revised" : "Beta")].join("\n")));
  for (const message of ["Second", "Revise"]) {
    type(message);
    click("agent-parallel");
    send();
    await waitFor(() => expect(getSession(scope).frames).toHaveLength(1));
  }
  expect(requests()[2]).toMatchObject({ message: "Revise", conversationId: B, parallel: true });
  expect(getSession(scope).conversationId).toBe(B);
  expect(el("agent-thread").textContent).toContain("Beta");
  expect(el("agent-thread").textContent).toContain("Revised");
  expect(el("agent-thread").textContent).not.toContain("Alpha");
});

it.each(["none", "third"])("leaves Stop to the two live rows in New chat with selection %s", async (selection) => {
  const second = controlledBody();
  const { first, doc, select, requests } = await workingFirst(() => ndjson(second.body));
  type("Second");
  click("agent-parallel");
  send();
  second.push(turn(B));
  second.push(text("Beta"));
  await screen.findByText("Beta");
  click("agent-new-chat");
  select(selection === "none" ? [] : [createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 4000, y: 0 }, LOCAL)]);
  type("Third");
  expect(screen.queryByTestId("agent-stop")).toBeNull();
  expect(el("agent-send").hasAttribute("disabled")).toBe(true);
  expect(screen.getByText(/Two frames are working/)).toBeTruthy();
  send();
  expect(requests()).toHaveLength(2);
  act(() => stopChat(scope));
  expect(first.cancelled || second.cancelled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Stop Dusk" }));
  await waitFor(() => expect(second.cancelled).toBe(true));
  expect(first.cancelled).toBe(false);
});

it("refreshes the chat list after stopping before the frame response headers", async () => {
  let reply!: (response: Response) => void;
  const { http } = await setup(() => new Promise<Response>((resolve) => { reply = resolve; }));
  const reads = () => http.find("GET", "/api/agent/conversations").length;
  const before = reads();
  type("First");
  click("agent-parallel");
  send();
  click("agent-stop");
  reply(ndjson(""));
  await waitFor(() => expect(getSession(scope).busy).toBe(false));
  expect(reads()).toBe(before + 1);
});

it("retries an ordinary send refused as busy just after stopping the last frame", async () => {
  const first = controlledBody();
  let n = 0;
  const { requests } = await setup(() => {
    if (!n++) return ndjson(first.body);
    if (n === 2) return refusal(409, "Still stopping");
    return ndjson([turn(CONV), finished(CONV, "Retried")].join("\n"));
  });
  type("First");
  click("agent-parallel");
  send();
  first.push(turn(CONV));
  first.push(text("Alpha"));
  await screen.findByText("Alpha");
  click("agent-stop");
  await screen.findByTestId("agent-send");
  type("Ordinary");
  send();
  await waitFor(() => expect(getSession(scope).busy).toBe(false), { timeout: 5000 });
  expect(requests()).toHaveLength(3);
  expect(requests()[1]).not.toHaveProperty("parallel");
  expect(requests()[2]).toEqual(requests()[1]);
  expect(el("agent-thread").textContent).toContain("Retried");
}, 7000);
