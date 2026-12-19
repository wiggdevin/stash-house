import { AGENT_MODEL_REGISTRY, LOOP_ROUNDS_MAX, LOOP_SEATS_MAX } from "@stash/schema";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { addCard, createCanvasDoc, createFrame, LOCAL, remove } from "@stash/doc";
import { requestRecipe } from "@/agent-ui/RecipeMenu";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";
import { node, renderLayer } from "./layer";

vi.mock("@stash/schema", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@stash/schema")>()),
  LOOP_SEATS_MAX: 3,
}));

const path = "/api/agent/loop";
const id = "l_" + "a".repeat(32);
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const type = (value: string) => fireEvent.change(screen.getByTestId("agent-composer"), { target: { value } });
const seats = () => screen.getAllByRole("combobox", { name: /^Seat/ }) as HTMLSelectElement[];

afterEach(() => {
  cleanup();
  __resetAgentStores();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const stopPath = `${path}/${id}/stop`;
async function setup(
  options: {
    unavailable?: string;
    reply?: (body: ReadableStream<Uint8Array>, signal: AbortSignal | null) => Response | Promise<Response>;
    stop?: () => Response;
    selectedImage?: boolean;
  } = {},
) {
  const { unavailable = "gemini" } = options;
  const stream = controlledBody();
  const focusNodes = vi.fn();
  const http = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "GET /api/agent/models": () =>
      json({
        models: AGENT_MODEL_REGISTRY.map((m) => ({
          ...m,
          default: false,
          available: !m.id.includes(unavailable),
          reason: null,
        })),
      }),
    ["POST " + path]: ({ signal }) => (options.reply ? options.reply(stream.body, signal) : ndjson(stream.body)),
    ["POST " + stopPath]: options.stop ?? (() => json({ stopped: true })),
  });
  const doc = createCanvasDoc();
  const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gallery", x: 0, y: 0 }, LOCAL);
  const notes = addCard(doc, { cardKind: "checklist", title: "Notes", x: 0, y: 0 }, LOCAL);
  const { unmount } = renderLayer({ focusNodes, doc, ...(options.selectedImage ? { nodes: [node("pic")], selectedNodeIds: ["pic"] } : {}) });
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  type("Build a gallery");
  click("Design loop");
  await screen.findAllByText(/unavailable/);
  const push = (event: object) => stream.push(JSON.stringify(event));
  function run() {
    click("Run");
    push({ type: "loop_start", loopId: id });
  }
  return { http, focusNodes, push, run, stream, unmount, site, notes, doc };
}

it("shares the draft, bounds seats and rounds, and disables unavailable models", async () => {
  await setup();
  expect(seats().map((s) => s.value)).toEqual(["claude-opus-5-5", "gpt-6.3-astra"]);
  const rounds = within(screen.getByRole("radiogroup", { name: "Rounds" }));
  expect(rounds.getAllByRole("radio")).toHaveLength(LOOP_ROUNDS_MAX);
  expect(rounds.getByRole("radio", { checked: true })).toHaveProperty("value", "2");
  fireEvent.click(rounds.getByRole("radio", { name: "3" }));
  expect(rounds.getByRole("radio", { checked: true })).toHaveProperty("value", "3");
  expect(Array.from(seats()[0]!.options).find((o) => o.text.includes("unavailable"))?.disabled).toBe(true);
  expect(screen.queryByLabelText(/Remove seat/)).toBeNull();
  for (let i = 2; i < LOOP_SEATS_MAX; i++) click("Add seat");
  expect(seats()).toHaveLength(LOOP_SEATS_MAX);
  expect(screen.queryByText("Add seat")).toBeNull();
  expect(seats()[2]!.value).toBe("claude-sonnet-5-5");
  expect(document.activeElement).toBe(seats()[2]);
  click("Remove seat 2");
  expect(document.activeElement).toBe(button("Add seat"));
  expect(seats().map((s) => s.value)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  button("Chat").focus();
  click("Chat");
  expect(document.activeElement).toBe(screen.getByTestId("agent-composer"));
  expect((screen.getByTestId("agent-composer") as HTMLTextAreaElement).value).toBe("Build a gallery");
  expect(button("Send")).toBeTruthy();
});

it("shows decorative seat marks and sends the selected number of rounds", async () => {
  const { run, http } = await setup();
  const logos = () => seats().map((select) => select.parentElement!.querySelector(":scope > img"));
  expect(logos().map((img) => img?.getAttribute("src"))).toEqual(["/brand/models/anthropic-claude.svg", "/brand/models/openai.svg"]);
  expect(logos().every((img) => img?.getAttribute("alt") === "")).toBe(true);
  fireEvent.click(within(screen.getByTestId("agent-loop-rounds")).getByRole("radio", { name: "1" }));
  run();
  expect(http.find("POST", path)[0]?.body).toMatchObject({ rounds: 1 });
});

it("requires an available replacement for an unavailable default", async () => {
  const { http } = await setup({ unavailable: "astra" });
  expect(seats()[1]!.value).toBe("");
  expect((button("Run") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
  expect(http.find("POST", path)).toHaveLength(0);
  fireEvent.change(seats()[1]!, { target: { value: "claude-sonnet-5-5" } });
  expect((button("Run") as HTMLButtonElement).disabled).toBe(false);
});

it("streams tools into the right seat, keeps sites across rounds and jumps to results", async () => {
  const { run, push, http, focusNodes, stream, site, notes } = await setup();
  fireEvent.change(seats()[1]!, { target: { value: "claude-sonnet-5-5" } });
  run();
  expect(http.find("POST", path)[0]?.body).toEqual({
    canvasId: "main",
    brief: "Build a gallery",
    rounds: 2,
    seats: [{ model: "claude-opus-5-5" }, { model: "claude-sonnet-5-5" }],
  });
  push({ type: "tool_call", round: 1, seat: 1, name: "build_site" });
  push({ type: "tool_result", round: 1, seat: 2, name: "read_site", summary: "Read three pages" });
  expect((await screen.findByText("Round 1 · Build site")).parentElement?.textContent).toContain("Opus");
  expect(screen.getByText("Round 1 · Read three pages").parentElement?.textContent).toContain("Sonnet");
  push({ type: "seat_done", round: 1, seat: 1, ok: true, frameIds: ["first", site] });
  push({ type: "seat_start", round: 2, seat: 1 });
  await screen.findByText("Running · Round 2 of 2");
  expect(button("Seat 1 site 2")).toBeTruthy();
  push({ type: "seat_done", round: 2, seat: 1, ok: true, frameIds: ["first", site] });
  push({ type: "seat_done", round: 2, seat: 2, ok: false, frameIds: [] });
  push({ type: "loop_done", status: "partial", notesCardId: notes });
  stream.close();
  await screen.findByText("Partial · Round 2 of 2");
  expect(screen.getByText("Round 2 · Failed")).toBeTruthy();
  type("Compare the sites");
  expect((button("Send") as HTMLButtonElement).disabled).toBe(false);
  click("Seat 1 site 2");
  expect(focusNodes).toHaveBeenCalledWith([site]);
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  click("Notes card");
  expect(focusNodes).toHaveBeenCalledWith([notes]);
});

it.each([
  ["stopped", "Stopped"],
  ["partial", "Failed"],
])("labels unfinished seats correctly when a loop ends as %s", async (status, label) => {
  const { run, push, stream, site, focusNodes } = await setup();
  click("Add seat");
  run();
  push({ type: "seat_done", round: 1, seat: 1, ok: false, frameIds: [site] });
  push({ type: "seat_done", round: 1, seat: 2, ok: true, frameIds: [] });
  push({ type: "seat_done", round: 1, seat: 3, ok: false, frameIds: [] });
  push({ type: "loop_done", status, notesCardId: null });
  stream.close();
  await screen.findByTestId("agent-loop-new");
  expect(screen.queryAllByText(`Round 1 · ${label}`)).toHaveLength(2);
  expect(screen.getByText("Round 1 · Done")).toBeTruthy();
  click("Seat 1 site 1");
  expect(focusNodes).toHaveBeenCalledWith([site]);
});

it.each(["Stop", "Mod+."])("folds on Escape and stops through %s", async (method) => {
  const { run, push, http, stream } = await setup();
  run();
  push({ type: "seat_start", round: 1, seat: 1 });
  await screen.findByText("Round 1 · Working");
  screen.getByTestId("agent-composer").focus();
  fireEvent.keyDown(document, { key: "Escape" });
  await screen.findByTestId("agent-working");
  expect(http.find("POST", path + "/" + id + "/stop")).toHaveLength(0);
  if (method === "Stop") fireEvent.click(screen.getByTestId("agent-working").querySelector('[data-testid="agent-stop"]')!);
  else fireEvent.keyDown(document, { key: ".", metaKey: true });
  expect(http.find("POST", path + "/" + id + "/stop")).toHaveLength(1);
  push({ type: "loop_done", status: "stopped", notesCardId: null });
  stream.close();
  await waitFor(() => expect(screen.getByTestId("agent-done").textContent).toContain("Stopped"));
});

it("keeps a refused brief and lets the user return to chat", async () => {
  await setup({ reply: () => ndjson(JSON.stringify({ type: "error", code: "busy", message: "Another loop has this canvas." }), 409) });
  click("Run");
  await screen.findByText("Another loop has this canvas.");
  click("Chat");
  expect((button("Send") as HTMLButtonElement).disabled).toBe(false);
});

it.each([
  ["JSON", () => json({ error: "No seats available" }, 503), "No seats available"],
  ["HTML", () => new Response("<html>Unavailable</html>", { status: 502, headers: { "content-type": "text/html" } }), "Request failed (HTTP 502)."],
  ["network", () => Promise.reject(new TypeError("fetch failed")), "The loop connection was lost."],
] as const)("keeps the brief in loop mode after a %s start failure", async (_, reply, message) => {
  const { http } = await setup({ reply });
  click("Run");
  await screen.findByText(message);
  expect(seats()).toHaveLength(2);
  const brief = screen.getByLabelText("Design brief") as HTMLTextAreaElement;
  expect(brief.value).toBe("Build a gallery");
  fireEvent.keyDown(brief, { key: "Enter" });
  await screen.findByText(message);
  expect(http.find("POST", path)).toHaveLength(2);
  expect(http.find("POST", "/api/agent/chat")).toHaveLength(0);
});

it("aborts the active stream on unmount", async () => {
  const { run, push, http, unmount, stream } = await setup();
  run();
  push({ type: "seat_start", seat: 1, round: 1 });
  await screen.findByText("Round 1 · Working");
  unmount();
  expect(http.find("POST", path)[0]!.signal?.aborted).toBe(true);
  expect(stream.cancelled).toBe(true);
});

it("aborts a pending fetch before a loop ID exists without posting Stop", async () => {
  const { http } = await setup({
    reply: (_, signal) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
  });
  click("Run");
  click("Stop");
  expect(http.find("POST", path)[0]!.signal?.aborted).toBe(true);
  expect(http.calls.filter((c) => c.url.endsWith("/stop"))).toHaveLength(0);
  await screen.findByText("Stopped");
  expect((screen.getByLabelText("Design brief") as HTMLTextAreaElement).value).toBe("Build a gallery");
});

it("uses the header before loop_start and disables repeated Stop until loop_done", async () => {
  const { http, push } = await setup({
    reply: (body) => {
      const response = ndjson(body);
      response.headers.set("x-stash-loop-id", id);
      return response;
    },
  });
  await act(async () => click("Run"));
  click("Stop");
  expect((button("Stop") as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/Stopping…/)).toBeTruthy();
  fireEvent.keyDown(document, { key: ".", metaKey: true });
  expect(http.find("POST", stopPath)).toHaveLength(1);
  push({ type: "loop_start", loopId: id });
  push({ type: "loop_done", status: "stopped", notesCardId: null });
  await screen.findByText(/Stopped · Round/);
});

it("clears the stop failure when the server finishes", async () => {
  const { run, push } = await setup({ stop: () => json({ error: "Unavailable" }, 503) });
  run();
  push({ type: "seat_start", seat: 1, round: 1 });
  await screen.findByText("Round 1 · Working");
  click("Stop");
  await screen.findByText(/Could not stop/);
  expect((button("Stop") as HTMLButtonElement).disabled).toBe(false);
  push({ type: "loop_done", status: "complete", notesCardId: null });
  await screen.findByText(/Complete · Round/);
  expect(screen.queryByText(/Could not stop/)).toBeNull();
});

it("returns to the chat tray and alerts on an early EOF after loop_start", async () => {
  const { run, stream } = await setup();
  run();
  stream.close();
  expect((await screen.findByRole("alert")).textContent).toContain("ended early");
  expect(screen.getByLabelText("Message the agent")).toBeTruthy();
  expect(screen.getByTestId("agent-model")).toBeTruthy();
  button("New loop").focus();
  click("New loop");
  expect(document.activeElement).toBe(screen.getByLabelText("Design brief"));
});

it("handles the leading space, split events and a malformed line before a seat finishes", async () => {
  await setup({
    reply: () => {
      const enc = new TextEncoder();
      return ndjson(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(" "));
            c.enqueue(enc.encode(JSON.stringify({ type: "loop_start", loopId: id }) + '\ninvalid\n{"type":"do'));
            c.enqueue(enc.encode('ne","seat":1,"round":1}\n'));
            c.close();
          },
        }),
      );
    },
  });
  click("Run");
  const waiting = await screen.findByText("Round 1 · Waiting for the other seats");
  expect(waiting.parentElement?.textContent).toContain("Opus");
  expect(waiting.closest("[aria-live]")).toBeNull();
});

it("shows notes after round one and keeps them when another round omits the ID", async () => {
  const { run, push, notes, focusNodes } = await setup();
  run();
  push({ type: "round_done", round: 1, notesCardId: notes });
  push({ type: "round_done", round: 2 });
  await screen.findByTestId("agent-loop-notes");
  expect(button("Stop")).toBeTruthy();
  click("Notes card");
  expect(focusNodes).toHaveBeenCalledWith([notes]);
});

it("keeps the dock open when a site is removed after the results arrive", async () => {
  const { run, push, site, doc, focusNodes } = await setup();
  run();
  push({ type: "seat_done", round: 1, seat: 1, ok: true, frameIds: [site] });
  push({ type: "loop_done", status: "complete", notesCardId: null });
  await screen.findByText(/Complete · Round/);
  expect(screen.getByTestId("agent-model")).toBeTruthy();
  act(() => remove(doc, [site], LOCAL));
  click("Seat 1 site 1");
  expect(screen.getByRole("alert").textContent).toBe("That site was removed");
  expect(focusNodes).not.toHaveBeenCalled();
  expect(screen.getByTestId("agent-dock")).toBeTruthy();
});

it("blocks duplicate models even when a change event bypasses the disabled option", async () => {
  const { http } = await setup();
  const [first, second] = seats();
  expect(Array.from(second!.options).find((o) => o.value === first!.value)?.disabled).toBe(true);
  fireEvent.change(second!, { target: { value: first!.value } });
  expect((button("Run") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(screen.getByLabelText("Design brief"), { key: "Enter" });
  expect(http.find("POST", path)).toHaveLength(0);
});

it("starts only one run for two synchronous submissions", async () => {
  const { http } = await setup();
  const form = screen.getByTestId("agent-form");
  act(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(http.find("POST", path)).toHaveLength(1);
});

it("ignores an image request during a loop", async () => {
  const { run, push } = await setup({ selectedImage: true });
  run();
  push({ type: "seat_start", seat: 1, round: 1 });
  await screen.findByText("Round 1 · Working");
  await act(async () =>
    requestRecipe({
      canvasId: "main",
      action: "remix",
      anchor: { nodeId: "pic", itemId: "item-pic", part: null, frameId: null, title: "Title pic" },
      item: null,
    }),
  );
  push({ type: "loop_done", status: "complete", notesCardId: null });
  await screen.findByText(/Complete · Round/);
  expect(screen.getByTestId("agent-image-toggle").getAttribute("aria-expanded")).toBe("false");
});
