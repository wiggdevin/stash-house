import { addCard, createCanvasDoc, createFrame, LOCAL, remove } from "@stash/doc";
import { AGENT_MODEL_REGISTRY, LOOP_ROUNDS_MAX, LOOP_SEATS_MAX, LoopRequestSchema } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { requestRecipe } from "@/agent-ui/RecipeMenu";
import { Composer } from "@/agent-ui/dock/Composer";
import { __resetAgentStores } from "@/agent-ui/store";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";
import { node, renderLayer } from "./layer";

vi.mock("@stash/schema", async (importOriginal) => ({ ...(await importOriginal<typeof import("@stash/schema")>()), LOOP_SEATS_MAX: 3 }));

const path = "/api/agent/loop";
const id = "l_" + "a".repeat(32);
const stopPath = `${path}/${id}/stop`;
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

async function setup(options: { unavailable?: string; reply?: (body: ReadableStream<Uint8Array>, signal: AbortSignal | null) => Response | Promise<Response>; stop?: () => Response; selectedImage?: boolean } = {}) {
  const { unavailable = "gemini" } = options;
  const stream = controlledBody();
  const focusNodes = vi.fn();
  const http = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "GET /api/agent/models": () => json({ models: AGENT_MODEL_REGISTRY.map((m) => ({ ...m, default: false, available: !m.id.includes(unavailable), reason: null })) }),
    ["POST " + path]: ({ signal }) => (options.reply ? options.reply(stream.body, signal) : ndjson(stream.body)),
    ["POST " + stopPath]: options.stop ?? (() => json({ stopped: true })),
  });
  const doc = createCanvasDoc();
  const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gallery", x: 0, y: 0 }, LOCAL);
  const notes = addCard(doc, { cardKind: "checklist", title: "Notes", x: 0, y: 0 }, LOCAL);
  const { unmount } = renderLayer({ focusNodes, doc, ...(options.selectedImage ? { nodes: [node("pic")], selectedNodeIds: ["pic"] } : {}) });
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  type("Build a gallery");
  fireEvent.click(screen.getByTestId("agent-tools-toggle"));
  click("Design loop");
  await screen.findAllByText(/unavailable/);
  const push = (event: object) => stream.push(JSON.stringify(event));
  const run = () => { click("Run"); push({ type: "loop_start", loopId: id }); };
  return { http, focusNodes, push, run, stream, unmount, site, notes, doc };
}

it("bounds seats/rounds, shares draft, shows seat logos, blocks duplicates/unavailable defaults, and counts brief code points", async () => {
  const { http } = await setup();
  expect(seats().map((s) => s.value)).toEqual(["claude-opus-5-6", "gpt-6.3-astra"]);
  expect(seats().map((s) => s.parentElement!.querySelector(":scope > img")?.getAttribute("src"))).toEqual(["/brand/models/anthropic-claude.svg", "/brand/models/openai.svg"]);
  expect(seats().every((s) => s.parentElement!.querySelector(":scope > img")?.getAttribute("alt") === "")).toBe(true);
  const rounds = within(screen.getByRole("radiogroup", { name: "Rounds" }));
  expect(rounds.getAllByRole("radio")).toHaveLength(LOOP_ROUNDS_MAX);
  fireEvent.click(rounds.getByRole("radio", { name: "3" }));
  expect(rounds.getByRole("radio", { checked: true })).toHaveProperty("value", "3");
  expect(Array.from(seats()[0]!.options).find((o) => o.text.includes("unavailable"))?.disabled).toBe(true);
  for (let i = 2; i < LOOP_SEATS_MAX; i++) click("Add seat");
  expect([seats().length, screen.queryByText("Add seat"), seats()[2]!.value, document.activeElement]).toEqual([LOOP_SEATS_MAX, null, "claude-sonnet-5-6", seats()[2]]);
  click("Remove seat 2");
  expect([document.activeElement, seats().map((s) => s.value)]).toEqual([button("Add seat"), ["claude-opus-5-6", "claude-sonnet-5-6"]]);

  // Duplicate model blocked even on synthetic change
  const [first, second] = seats();
  expect(Array.from(second!.options).find((o) => o.value === first!.value)?.disabled).toBe(true);
  fireEvent.change(second!, { target: { value: first!.value } });
  expect((button("Run") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(screen.getByLabelText("Design brief"), { key: "Enter" });
  expect(http.find("POST", path)).toHaveLength(0);

  // Returning to Chat keeps draft
  button("Chat").focus();
  click("Chat");
  expect([document.activeElement, (screen.getByTestId("agent-composer") as HTMLTextAreaElement).value]).toEqual([screen.getByTestId("agent-composer"), "Build a gallery"]);
  cleanup(); __resetAgentStores();

  // Unavailable default requires replacement; rounds=1 sent; synchronous double submit sends once
  const s2 = await setup({ unavailable: "astra" });
  expect([seats()[1]!.value, (button("Run") as HTMLButtonElement).disabled]).toEqual(["", true]);
  fireEvent.change(seats()[1]!, { target: { value: "claude-sonnet-5-6" } });
  fireEvent.click(within(screen.getByTestId("agent-loop-rounds")).getByRole("radio", { name: "1" }));
  const form = screen.getByTestId("agent-form");
  act(() => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(s2.http.find("POST", path)).toHaveLength(1);
  expect(s2.http.find("POST", path)[0]?.body).toMatchObject({ rounds: 1 });
  cleanup();

  // Brief limit counts code points (4,000 ok with emoji, 4,001 blocked)
  const onSend = vi.fn();
  const LoopComposer = () => {
    const [v, setV] = useState("");
    return <Composer value={v} setValue={setV} busy={false} loop placeholder="Brief" inputRef={createRef<HTMLTextAreaElement>()} onSend={onSend} onStop={() => {}} onEmptyBackspace={() => {}} onRecall={() => {}} reduced />;
  };
  render(<LoopComposer />);
  const okBrief = "a".repeat(3999) + "🎨";
  expect([okBrief.length, LoopRequestSchema.shape.brief.safeParse(okBrief).success]).toEqual([4001, true]);
  fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: okBrief } });
  expect((screen.getByTestId("agent-send") as HTMLButtonElement).disabled).toBe(false);
  fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
  expect(onSend).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "a".repeat(4000) + "🎨" } });
  expect((screen.getByTestId("agent-send") as HTMLButtonElement).disabled).toBe(true);
});

it("streams tools, keeps sites across rounds, jumps to results/notes, handles removed site, and ignores image request during loop", async () => {
  const { run, push, http, focusNodes, stream, site, notes, doc } = await setup({ selectedImage: true });
  fireEvent.change(seats()[1]!, { target: { value: "claude-sonnet-5-6" } });
  run();
  expect(http.find("POST", path)[0]?.body).toEqual({ canvasId: "main", brief: "Build a gallery", rounds: 2, seats: [{ model: "claude-opus-5-6" }, { model: "claude-sonnet-5-6" }] });
  push({ type: "tool_call", round: 1, seat: 1, name: "build_site" });
  push({ type: "tool_result", round: 1, seat: 2, name: "read_site", summary: "Read three pages" });
  expect((await screen.findByText("Round 1 · Build site")).parentElement?.textContent).toContain("Opus");
  expect(screen.getByText("Round 1 · Read three pages").parentElement?.textContent).toContain("Sonnet");
  await act(async () => requestRecipe({ canvasId: "main", action: "remix", anchor: { nodeId: "pic", itemId: "item-pic", part: null, frameId: null, title: "Title pic" }, item: null }));
  push({ type: "round_done", round: 1, notesCardId: notes });
  push({ type: "round_done", round: 2 });
  await screen.findByTestId("agent-loop-notes");
  push({ type: "seat_done", round: 1, seat: 1, ok: true, frameIds: ["first", site] });
  push({ type: "seat_start", round: 2, seat: 1 });
  await screen.findByText("Running · Round 2 of 2");
  push({ type: "seat_done", round: 2, seat: 1, ok: true, frameIds: ["first", site] });
  push({ type: "seat_done", round: 2, seat: 2, ok: false, frameIds: [] });
  push({ type: "loop_done", status: "partial", notesCardId: notes });
  stream.close();
  await screen.findByText("Partial · Round 2 of 2");
  expect(screen.queryByTestId("prompt-bar")).toBeNull();
  click("Seat 1 site 2");
  expect(focusNodes).toHaveBeenCalledWith([site]);
  fireEvent.click(await screen.findByTestId("agent-dock-toggle"));
  click("Notes card");
  expect(focusNodes).toHaveBeenCalledWith([notes]);
  fireEvent.click(await screen.findByTestId("agent-dock-toggle"));
  focusNodes.mockClear();
  act(() => remove(doc, [site], LOCAL));
  click("Seat 1 site 2");
  expect([screen.getByRole("alert").textContent, focusNodes.mock.calls.length]).toEqual(["That site was removed", 0]);
  expect(screen.getByTestId("agent-dock")).toBeTruthy();
});

it.each([["stopped", "Stopped"], ["partial", "Failed"]] as const)("labels unfinished seats when loop ends as %s", async (status, label) => {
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
  expect(http.find("POST", stopPath)).toHaveLength(0);
  if (method === "Stop") fireEvent.click(screen.getByTestId("agent-working").querySelector('[data-testid="agent-stop"]')!);
  else fireEvent.keyDown(document, { key: ".", metaKey: true });
  expect(http.find("POST", stopPath)).toHaveLength(1);
  push({ type: "loop_done", status: "stopped", notesCardId: null });
  stream.close();
  await waitFor(() => expect(screen.getByTestId("agent-done").textContent).toContain("Stopped"));
});

it.each([
  ["JSON", () => json({ error: "No seats available" }, 503), "No seats available"],
  ["HTML", () => new Response("<html>Unavailable</html>", { status: 502, headers: { "content-type": "text/html" } }), "Request failed (HTTP 502)."],
  ["network", () => Promise.reject(new TypeError("fetch failed")), "The loop connection was lost."],
  ["busy", () => ndjson(JSON.stringify({ type: "error", code: "busy", message: "Another loop has this canvas." }), 409), "Another loop has this canvas."],
] as const)("keeps brief in loop mode after %s failure and lets user retry or return to chat", async (_, reply, message) => {
  const { http } = await setup({ reply });
  click("Run");
  await screen.findByText(message);
  const brief = screen.getByLabelText("Design brief") as HTMLTextAreaElement;
  expect(brief.value).toBe("Build a gallery");
  fireEvent.keyDown(brief, { key: "Enter" });
  await screen.findByText(message);
  expect([http.find("POST", path).length, http.find("POST", "/api/agent/chat").length]).toEqual([2, 0]);
  click("Chat");
  expect((button("Send") as HTMLButtonElement).disabled).toBe(false);
});

it("handles unmount abort, pre-ID abort, header loop-id + single Stop, stop failure recovery, early EOF, and split NDJSON", async () => {
  const s1 = await setup();
  s1.run();
  s1.push({ type: "seat_start", seat: 1, round: 1 });
  await screen.findByText("Round 1 · Working");
  s1.unmount();
  expect([s1.http.find("POST", path)[0]!.signal?.aborted, s1.stream.cancelled]).toEqual([true, true]);
  cleanup(); __resetAgentStores();

  const s2 = await setup({ reply: (_, signal) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))) });
  click("Run"); click("Stop");
  expect([s2.http.find("POST", path)[0]!.signal?.aborted, s2.http.calls.filter((c) => c.url.endsWith("/stop")).length]).toEqual([true, 0]);
  await screen.findByText("Stopped");
  cleanup(); __resetAgentStores();

  const s3 = await setup({ reply: (body) => { const r = ndjson(body); r.headers.set("x-stash-loop-id", id); return r; } });
  await act(async () => click("Run"));
  click("Stop");
  expect((button("Stop") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(document, { key: ".", metaKey: true });
  expect(s3.http.find("POST", stopPath)).toHaveLength(1);
  s3.push({ type: "loop_start", loopId: id });
  s3.push({ type: "loop_done", status: "stopped", notesCardId: null });
  await screen.findByText(/Stopped · Round/);
  cleanup(); __resetAgentStores();

  const s4 = await setup({ stop: () => json({ error: "Unavailable" }, 503) });
  s4.run(); s4.push({ type: "seat_start", seat: 1, round: 1 });
  await screen.findByText("Round 1 · Working");
  click("Stop");
  await screen.findByText(/Could not stop/);
  expect((button("Stop") as HTMLButtonElement).disabled).toBe(false);
  s4.push({ type: "loop_done", status: "complete", notesCardId: null });
  await screen.findByText(/Complete · Round/);
  expect(screen.queryByText(/Could not stop/)).toBeNull();
  cleanup(); __resetAgentStores();

  const s5 = await setup();
  s5.run(); s5.stream.close();
  expect((await screen.findByRole("alert")).textContent).toContain("ended early");
  click("New loop");
  expect(document.activeElement).toBe(screen.getByLabelText("Design brief"));
  cleanup(); __resetAgentStores();

  await setup({
    reply: () => {
      const enc = new TextEncoder();
      return ndjson(new ReadableStream({ start(c) { c.enqueue(enc.encode(" ")); c.enqueue(enc.encode(JSON.stringify({ type: "loop_start", loopId: id }) + '\ninvalid\n{"type":"do')); c.enqueue(enc.encode('ne","seat":1,"round":1}\n')); c.close(); } }));
    },
  });
  click("Run");
  const waiting = await screen.findByText("Round 1 · Waiting for the other seats");
  expect([waiting.parentElement?.textContent?.includes("Opus"), waiting.closest("[aria-live]")]).toEqual([true, null]);
});
