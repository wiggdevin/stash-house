import { addText, createCanvasDoc, createFrame, LOCAL, pinLivePanel, placeItem, remove } from "@stash/doc";
import { ChatEventSchema, readStoredEvents, type AgentFocusScope, type ChatEvent, type ChatMessage } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summarize } from "@/agent-server/runner";
import { canvasContextText, chatFrameId } from "@/agent-ui/CanvasAgentLayer";
import { activityOf, continueOffered, Part, TurnView } from "@/agent-ui/ChatPanel";
import { AgentHttpError, estimate, generate, parseChatLine, pollJob, streamChat } from "@/agent-ui/client";
import { __resetAgentStores, getSession, sendChat, setModel, stopChat } from "@/agent-ui/store";
import { applyEvent, CONTINUE_MESSAGE, finishTurn, inspirationText, modelLabel, newAssistantTurn, savedSteps, scopeText, TOOL_LABELS, toolSummaryText, turnsFromMessages, type AssistantTurn, type Turn, type TurnPart } from "@/agent-ui/thread";
import { TRAY_SOURCE, trayLibraryId, trayVersion } from "@/genui/lib/tray/source";
import { setIdOfSummary } from "@/maker/web-refs/client";
import { CONV, chunkedBody, controlledBody, estimateOf, fixture, jobOf, json, mockFetch, ndjson } from "./helpers";
import { renderLayer } from "./layer";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/canvas/main" }));

const SCOPE = { type: "canvas" as const, canvasId: "main" };
const CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };
const REQ = { scope: SCOPE, message: "hi", context: CTX };
const collect = async (it: AsyncIterable<ChatEvent>) => { const out: ChatEvent[] = []; for await (const e of it) out.push(e); return out; };
const storedMsg = (events: ChatEvent[], text = ""): ChatMessage => ({ id: "m_" + "2".repeat(32), conversationId: CONV, role: "assistant", text, events, context: null, createdAt: "2026-12-14T08:00:00.000Z" });

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  __resetAgentStores();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("client: streamChat, parseChatLine, estimate, generate, pollJob", () => {
  it("parses chunked NDJSON, drops malformed/unknown lines, and handles 501/409/NDJSON errors + abort", async () => {
    const lines = fixture("chat-run.ndjson").trim().split("\n");
    const bad = lines.filter((l) => { try { return !ChatEventSchema.safeParse(JSON.parse(l)).success; } catch { return true; } });
    expect(lines).toHaveLength(20);
    expect(bad).toEqual(["this line is not json {", '{"type":"unknown_event","text":"dropped too"}']);

    const f = mockFetch({ "POST /api/agent/chat": () => ndjson(chunkedBody(fixture("chat-run.ndjson").trimEnd(), 7)) });
    const events = await collect(streamChat(REQ, new AbortController().signal));
    expect(events).toHaveLength(18);
    expect(events.at(-1)).toEqual({ type: "done", conversationId: CONV, answer: "Done: I remixed **Blue hour** at dusk." });
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toEqual(REQ);
    expect([parseChatLine(""), parseChatLine("{nope"), parseChatLine('{"type":"text_delta"}'), parseChatLine('{"type":"text_delta","text":"ok"}')]).toEqual([null, null, null, { type: "text_delta", text: "ok" }]);

    mockFetch({ "POST /api/agent/chat": () => json({ error: "not implemented" }, 501) });
    const err501 = await collect(streamChat(REQ, new AbortController().signal)).catch((e) => e);
    expect(err501).toBeInstanceOf(AgentHttpError);
    expect([err501.status, err501.unavailable]).toEqual([501, true]);

    mockFetch({ "POST /api/agent/chat": () => new Response(JSON.stringify({ type: "error", message: "Busy.", code: "busy" }) + "\n", { status: 409, headers: { "content-type": "application/x-ndjson" } }) });
    const busy = await collect(streamChat(REQ, new AbortController().signal)).catch((e) => e);
    expect([busy.message, busy.code]).toEqual(["Busy.", "busy"]);

    const body = controlledBody();
    const fab = mockFetch({ "POST /api/agent/chat": () => ndjson(body.body) });
    const ctl = new AbortController();
    const seen: string[] = [];
    const done = (async () => { for await (const e of streamChat(REQ, ctl.signal)) { seen.push(e.type); if (e.type === "text_delta") ctl.abort(); } })();
    body.push(`{"type":"start","conversationId":"${CONV}","runId":"r","model":"claude-opus-5-6"}`);
    body.push('{"type":"text_delta","text":"a"}');
    await done;
    expect(seen).toEqual(["start", "text_delta"]);
    expect([fab.calls[0]!.signal?.aborted, body.cancelled]).toEqual([true, true]);
  });

  it("estimate, generate (including 409 estimate_changed), and pollJob", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf() }),
      "POST /api/generate": ({ body }) => ((body as { maxCredits: number }).maxCredits < 2 ? json({ error: "changed", code: "estimate_changed" }, 409) : json({ job: jobOf() }, 202)),
    });
    const req = { mode: "generate" as const, prompt: "a red chair", sources: [] };
    const approved = { provider: "mock" as const, model: "mock-image-1", resolution: "1k", quality: null, aspect: "1:1", sourceCount: 0, credits: 2 };
    expect((await estimate(req)).credits).toBe(2);
    expect((await generate({ ...req, maxCredits: 2, approved })).id).toBe(jobOf().id);
    const err = await generate({ ...req, maxCredits: 1, approved: { ...approved, credits: 1 } }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentHttpError);
    expect(err.code).toBe("estimate_changed");
    expect(f.find("POST", "/api/generate")).toHaveLength(2);

    const states = ["in_progress", "in_progress", "success"] as const;
    let n = 0;
    const fp = mockFetch({ "GET /api/generate/*": () => json({ job: jobOf({ status: states[Math.min(n++, 2)] }) }) });
    const seen: string[] = [];
    const final = await pollJob(jobOf(), { intervalMs: 1, onUpdate: (j) => seen.push(j.status) });
    expect([final.status, seen]).toEqual(["success", ["initiated", "in_progress", "in_progress", "success"]]);
    expect(fp.calls.every((c) => c.url === `/api/generate/${jobOf().id}`)).toBe(true);
  });
});

describe("store: stop, retry busy, unsent cleanup, and model persistence", () => {
  it("keeps accepted conversation on early Stop, clears refused New-chat unsent, and retries stopping busy once", async () => {
    const body = controlledBody();
    let reqs = 0;
    const f = mockFetch({ "POST /api/agent/chat": () => (++reqs === 1 ? new Response(body.body, { headers: { "content-type": "application/x-ndjson", "x-stash-conversation-id": CONV } }) : ndjson(`${JSON.stringify({ type: "done", conversationId: CONV, answer: "ok" })}\n`)) });
    const first = sendChat(SCOPE, "one", CTX);
    try { await vi.waitFor(() => expect(getSession(SCOPE).conversationId).toBe(CONV)); } finally { stopChat(SCOPE); await first; }
    await sendChat(SCOPE, "two", CTX);
    expect(f.find("POST", "/api/agent/chat")[1]?.body).toMatchObject({ conversationId: CONV });
    expect(getSession(SCOPE).turns.flatMap((t) => (t.role === "user" ? [t.text] : []))).toEqual(["one", "two"]);

    __resetAgentStores();
    vi.useFakeTimers();
    let n = 0;
    const done = [{ type: "start", conversationId: CONV, runId: "r_1", model: "claude-opus-5-6" }, { type: "done", conversationId: CONV, answer: "ok" }].map((e) => JSON.stringify(e)).join("\n") + "\n";
    mockFetch({ "POST /api/agent/chat": () => (++n === 1 ? json({ error: "busy", code: "busy" }, 409) : ndjson(done)) });
    const r1 = sendChat(SCOPE, "first draft", CTX);
    await vi.advanceTimersByTimeAsync(3100);
    await r1;
    expect(getSession(SCOPE).unsent.map((t) => [t.conversationId, t.user.text])).toEqual([[null, "first draft"]]);
    const r2 = sendChat(SCOPE, "second", CTX);
    await vi.advanceTimersByTimeAsync(3100);
    await r2;
    expect([getSession(SCOPE).conversationId, getSession(SCOPE).unsent]).toEqual([CONV, []]);

    __resetAgentStores();
    let k = 0;
    const f2 = mockFetch({
      "POST /api/agent/chat": (call) => {
        k += 1;
        if (k === 1) return new Promise<Response>((_, reject) => call.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
        if (k === 2) return json({ error: "busy", code: "busy" }, 409);
        return ndjson(done);
      },
    });
    const p1 = sendChat(SCOPE, "one", CTX);
    await vi.advanceTimersByTimeAsync(0);
    stopChat(SCOPE);
    await p1;
    const p2 = sendChat(SCOPE, "two", CTX);
    await vi.advanceTimersByTimeAsync(3100);
    await p2;
    expect(f2.find("POST", "/api/agent/chat")).toHaveLength(3);
    expect(getSession(SCOPE).turns.flatMap((t) => (t.role === "user" ? [t.text] : []))).toEqual(["two"]);
    const last = getSession(SCOPE).turns.at(-1);
    expect(last?.role === "assistant" && [last.status, last.error]).toEqual(["done", null]);
  });

  it("persists model per scope, ignores unknown stored values, moves retired models to their replacements, and computes modelLabel", () => {
    const library = { type: "library" as const };
    expect(getSession(SCOPE).model).toBe("claude-opus-5-6");
    setModel(SCOPE, "gemini-4-neon-high");
    __resetAgentStores();
    expect([getSession(SCOPE).model, getSession(library).model]).toEqual(["gemini-4-neon-high", "claude-opus-5-6"]);
    localStorage.setItem("stash.agent.model.library", "grok-5");
    __resetAgentStores();
    expect(getSession(library).model).toBe("claude-opus-5-6");
    localStorage.setItem("stash.agent.model.library", "gpt-6.2-sol");
    __resetAgentStores();
    expect(getSession(library).model).toBe("gpt-6.3-astra");
    localStorage.setItem("stash.agent.model.library", "claude-sonnet-5-5");
    __resetAgentStores();
    expect(getSession(library).model).toBe("claude-sonnet-5-6");

    const started = applyEvent(newAssistantTurn("a"), { type: "start", conversationId: "c", runId: "r", model: "gpt-6.3-astra", provider: "gpt", inspiration: { source: "canvas", count: 3, total: 3 } });
    expect([started.model, started.provider, started.inspiration?.source, modelLabel(started)]).toEqual(["gpt-6.3-astra", "gpt", "canvas", "GPT-6.3 Astra"]);
    const tray = applyEvent(started, { type: "panel", libraryId: trayLibraryId, version: trayVersion, source: TRAY_SOURCE });
    expect(modelLabel(tray)).toBeNull();
  });
});

describe("thread reducer, tool_other, panel parts, and cut-off Continue", () => {
  const STOP = "Stopped: nothing came from the agent for 300 s. The work it saved so far is kept.";
  const cutRun: ChatEvent[] = [
    { type: "start", conversationId: CONV, runId: "r_" + "1".repeat(32), model: "claude-opus-5-6", provider: "claude" },
    { type: "tool_call", callId: "t1", name: "search_library", input: {} },
    { type: "tool_result", callId: "t1", name: "search_library", ok: true, summary: "3 of 3 items", error: null },
    { type: "tool_call", callId: "t2", name: "generate_image", input: {} },
    { type: "tool_result", callId: "t2", name: "generate_image", ok: true, summary: "job succeeded", error: null },
    { type: "tool_call", callId: "t3", name: "remix_image", input: {} },
    { type: "text_delta", text: "Made the first poster" },
    { type: "error", code: "timeout", reason: "idle", message: STOP },
  ];
  const fold = (events: ChatEvent[]) => events.reduce(applyEvent, newAssistantTurn("a"));

  it("folds recorded run, finishTurn, stored replay, result items, and safe panel parts", () => {
    const events = fixture("chat-run.ndjson").trim().split("\n").flatMap((l) => { try { const r = ChatEventSchema.safeParse(JSON.parse(l)); return r.success ? [r.data] : []; } catch { return []; } });
    const t = fold(events);
    expect([t.status, t.model, t.parts.map((p) => p.kind)]).toEqual(["done", "claude-opus-5-6", ["text", "tool", "tool", "estimate", "tool", "generation", "text"]]);
    expect(t.parts.filter((p) => p.kind === "text").map((p) => p.text)).toEqual(["Looking at your selection.", "Done: I remixed **Blue hour** at dusk."]);
    expect(applyEvent(newAssistantTurn("a"), { type: "done", conversationId: CONV, answer: "Only answer" }).parts).toEqual([{ kind: "text", text: "Only answer", open: false }]);
    expect(finishTurn(applyEvent(newAssistantTurn("b"), { type: "text_delta", text: "half" }), "ended")).toMatchObject({ status: "error", error: "The reply was interrupted." });
    expect(finishTurn(newAssistantTurn("empty"), "ended").error).toBe("The agent stopped without an answer.");
    expect(applyEvent(newAssistantTurn("c"), { type: "error", message: "", code: "stopped" }).status).toBe("stopped");

    const items = [{ itemId: "a", title: "Blue hour", cover: { root: "library" as const, path: "p/a.jpg" } }];
    const call: ChatEvent = { type: "tool_call", callId: "k", name: "search_library", input: { q: "blue" } };
    const res: ChatEvent = { type: "tool_result", callId: "k", name: "search_library", ok: true, summary: "1 item", error: null, items };
    expect(fold([call, res]).parts[0]).toMatchObject({ kind: "tool", status: "ok", items });
    expect(turnsFromMessages([{ id: "m1", conversationId: CONV, role: "user", text: "hi", events: [], context: null, createdAt: "x" }, storedMsg([call, res], "Found")])[1]).toMatchObject({ role: "assistant", status: "done" });

    const panel: ChatEvent = { type: "panel", libraryId: "chat", version: 1, source: 'root = Note("<img src=x onerror=alert(1)>")' };
    expect(fold([{ type: "text_delta", text: "Palette." }, panel]).parts.map((p) => p.kind)).toEqual(["text", "panel"]);
    const { container } = render(<Part part={{ kind: "panel", libraryId: "chat", version: 1, source: panel.source }} live={false} />);
    expect(screen.getByTestId("agent-generated-block").dataset.library).toBe("chat");
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("onerror");
  });

  it("replays tool_other safely (including Object.prototype names), closes open tools on error, and lists only changed savedSteps + Continue", () => {
    const mk = (ev: unknown[]) => turnsFromMessages([storedMsg(readStoredEvents(ev), "Checked.")])[0] as AssistantTurn;
    for (const name of ["constructor", "toString", "__proto__", "check_site_future"]) {
      const tool = mk([{ type: "tool_call", callId: "k1", name, input: {} }, { type: "tool_result", callId: "k1", name, ok: true, summary: "done", error: null }]).parts[0]!;
      expect(tool.kind === "tool" && [TOOL_LABELS[tool.name], toolSummaryText(tool)]).toEqual(["Other tool", `Used a tool (${name}): done`]);
    }
    const errTools = mk([{ type: "tool_call", callId: "k1", name: "check_site_future", input: {} }, { type: "tool_result", callId: "k1", name: "check_site_future", ok: false, summary: "", error: "no" }, { type: "tool_call", callId: "k2", name: "other_future", input: {} }]).parts.filter((p) => p.kind === "tool");
    expect(errTools.map((p) => [p.status, p.summary])).toEqual([["error", "Used a tool (check_site_future)"]]);

    // Errors close open tool calls live & replayed; read tools and no-op tools excluded from savedSteps
    const open = cutRun.slice(0, 1).concat([{ type: "tool_call", callId: "t1", name: "remix_image", input: {} }]);
    for (const end of [{ type: "error", code: "timeout", reason: "ceiling", message: STOP }, { type: "error", code: "stopped", message: "Stopped." }, { type: "error", code: "agent_error", message: "Failed." }] as ChatEvent[]) {
      const live = fold([...open, end]);
      expect(live.parts.find((p) => p.kind === "tool")).toMatchObject({ status: "error", error: null });
      expect((turnsFromMessages([storedMsg([...open, end])])[0] as AssistantTurn).parts.find((p) => p.kind === "tool")).toMatchObject({ status: "error", error: null });
    }
    const { container } = render(<TurnView turn={fold([...open, { type: "error", code: "timeout", reason: "ceiling", message: STOP }])} />);
    expect(container.querySelector('[data-status="running"]')).toBeNull();
    cleanup();

    for (const name of ["get_canvas_history", "get_app_guide", "get_design_skill", "report_friction"] as const) {
      const t = fold([cutRun[0]!, { type: "tool_call", callId: "r1", name, input: {} } as ChatEvent, { type: "tool_result", callId: "r1", name, ok: true, summary: "read 3", error: null } as ChatEvent, cutRun.at(-1)!]);
      expect([t.cutOff, savedSteps(t)]).toEqual([true, []]);
    }

    const t = fold(cutRun);
    expect([t.cutOff, savedSteps(t)]).toEqual([true, ["Generate image: job succeeded"]]);
    expect(savedSteps(fold([...cutRun.slice(0, -1), { type: "tool_call", callId: "n1", name: "remove_nodes", input: {} }, { type: "tool_result", callId: "n1", name: "remove_nodes", ok: true, summary: "removed 0, refused 2", error: null }, { type: "tool_call", callId: "n2", name: "update_card", input: {} }, { type: "tool_result", callId: "n2", name: "update_card", ok: true, summary: "card unchanged", error: null }, { type: "tool_other", phase: "result", callId: "n4", name: "future_tool", ok: true, summary: "done" } as ChatEvent, cutRun.at(-1)!]))).toEqual(["Generate image: job succeeded"]);

    const idle = { turns: [t], busy: false, stale: false, op: null, thread: "ready" } as unknown as Parameters<typeof continueOffered>[0];
    expect([continueOffered(idle, t), continueOffered({ ...idle, busy: true }, t), continueOffered({ ...idle, stale: true }, t), continueOffered({ ...idle, op: { kind: "delete" } } as never, t), continueOffered({ ...idle, thread: "failed" } as never, t), continueOffered({ ...idle, turns: [t, newAssistantTurn("b")] }, t)]).toEqual([true, false, false, false, false, false]);

    const onContinue = vi.fn();
    const { rerender } = render(<TurnView turn={t} onContinue={onContinue} />);
    expect(screen.getByTestId("agent-cut-off").textContent).toContain("Generate image: job succeeded");
    expect(screen.getByTestId("agent-cut-off").textContent).not.toContain("Search library");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect([onContinue.mock.calls.length, CONTINUE_MESSAGE]).toEqual([1, "Continue where you stopped."]);
    rerender(<TurnView turn={fold(cutRun.filter((e) => !("callId" in e) || e.callId === "t1"))} onContinue={() => {}} />);
    expect(screen.getByTestId("agent-cut-off").textContent).toContain("Nothing was saved before it stopped.");
    rerender(<TurnView turn={fold([...cutRun.slice(0, -1), { type: "error", code: "agent_error", message: "Failed." }])} onContinue={() => {}} />);
    expect(screen.queryByTestId("agent-cut-off")).toBeNull();
    expect((turnsFromMessages([storedMsg([...cutRun.slice(0, -1), { type: "error", code: "timeout", message: "Timed out." }])]) as [AssistantTurn])[0].cutOff).toBe(true);
  });
});

describe("tool wording, scopeText, frame chip, and chatFrameId", () => {
  const UUID = "01a254c5-6b1e-4d0a-9c39-2a1f0f6d7e11";
  const SET = "wr_1111222233334444";
  const RAW = /[0-9a-f]{8}-[0-9a-f]{4}|wr_[0-9a-f]{16}|\bnode [A-Za-z0-9_-]{6,}/;
  type ToolPart = Extract<TurnPart, { kind: "tool" }>;
  const tool = (name: ToolPart["name"], summary: string, items?: ToolPart["items"]): ToolPart => ({ kind: "tool", callId: "c1", name, status: "ok", summary, error: null, items });

  it("folds only adjacent completed steps and keeps intervening answers in order", () => {
    const step = tool("ui_command", "UI command acknowledged");
    const turn: AssistantTurn = { ...newAssistantTurn("turn"), status: "done", parts: [
      step, { ...step, callId: "c2" }, { kind: "text", text: "Between steps", open: false }, { ...step, callId: "c3" },
    ] };
    const { container } = render(<TurnView turn={turn} />);
    const blocks = container.querySelectorAll("summary, [data-testid=agent-answer]");
    expect([...blocks].map(el => el.textContent?.trim())).toEqual(["Done: Steps 2", "Between steps", "Done: Updated the workspace"]);
    for (const summary of container.querySelectorAll("summary")) {
      expect(summary.firstElementChild?.classList.contains("lucide-check")).toBe(true);
      expect(summary.lastElementChild?.classList.contains("lucide-chevron-down")).toBe(true);
      expect(summary.classList.contains("min-h-control-lg")).toBe(true);
    }
  });

  it("folds completed workspace changes, keeps failures visible and omits acknowledgments from recovery", () => {
    const success = tool("ui_command", "UI command acknowledged");
    const failure: ToolPart = { ...success, callId: "c2", status: "error", error: "Could not open the board" };
    const turn: AssistantTurn = { ...newAssistantTurn("turn"), status: "done", parts: [success, failure] };
    const { container } = render(<TurnView turn={turn} />);
    expect(screen.getByText("Updated the workspace").closest("details")?.open).toBe(false);
    expect(screen.getByText(failure.error!).closest("details")).toBeNull();
    expect(container.textContent).not.toContain(success.summary);
    expect(savedSteps(turn)).toEqual([]);
  });

  it("runner summaries and toolSummaryText hide raw ids while preserving webref set id", () => {
    for (const [name, data, want] of [["place_item", { itemId: "i1", nodeId: UUID }, "placed on the canvas"], ["get_item", { item: { id: UUID }, doc: "x" }, "1 item with doc"], ["create_section", { sectionId: UUID }, "section added"], ["generate_image", { job: { id: UUID, status: "queued" } }, "job queued"]] as const) {
      const s = summarize(name, JSON.stringify(data));
      expect(s).toBe(want);
      expect(s).not.toMatch(RAW);
    }
    expect(toolSummaryText(tool("place_item", "placed on the canvas", [{ itemId: "i1", title: "Web page design", cover: null, nodeIds: [UUID] }]))).toBe("Placed Web page design");
    expect(toolSummaryText(tool("place_item", `placed node ${UUID}`))).toBe("Placed on the canvas");
    expect(toolSummaryText(tool("get_item", `item ${UUID} with doc`))).toBe("1 item with doc");
    expect(toolSummaryText(tool("create_section", `section ${UUID}`))).toBe("section added");
    expect(toolSummaryText(tool("get_generation", `job ${UUID} succeeded`))).toBe("job succeeded");
    const failed = (error: string) => toolSummaryText({ ...tool("estimate_generation", ""), error });
    expect(failed("source u_3cc14bab66e7757e3d2c3140623f98c5 is not a png, jpeg, webp or avif image (source_not_image)")).toBe("the source is not a png, jpeg, webp or avif image");
    expect(failed("source card-deck.2 part assets[1] has no image (source_not_image)")).toBe("the source has no image");
    expect(failed("the open source file is missing (try again)")).toBe("the open source file is missing (try again)");
    const raw = summarize("search_web_references", JSON.stringify({ setId: SET, results: [{}, {}] }));
    expect([setIdOfSummary(raw), toolSummaryText(tool("search_web_references", raw))]).toEqual([SET, "2 web references"]);
    render(<Part part={tool("place_item", `placed node ${UUID}`, [{ itemId: "i1", title: "Web page design", cover: null, nodeIds: [UUID] }])} live={false} />);
    expect(screen.getByTestId("agent-tool-line").innerHTML).not.toMatch(RAW);
    expect(activityOf([{ id: "t", role: "assistant", parts: [tool("search_web_references", `2 web references, set ${SET}`)] }] as unknown as Turn[]).toolLine).toBe("Search web references · 2 web references");
  });

  it("scopeText, inspirationText, canvasContextText, chatFrameId, and live composer frame chip", async () => {
    const fr = (name: string, layers: number, id = name) => ({ id, name, makeType: "ad", layers });
    const sel = (frames: AgentFocusScope["frames"], over: Partial<AgentFocusScope> = {}): AgentFocusScope => ({ frames, frameCount: frames.length, via: "selected", others: 0, ...over });
    const none = { items: 0, onCanvas: 0 };
    expect(scopeText(sel([fr("Spring ad", 3)]), none)).toBe("Frame: Spring ad · 3 layers");
    expect(scopeText(sel([fr("", 0)]), none)).toBe("Frame: Untitled · no layers");
    expect(scopeText(sel([fr("Spring ad", 3)], { others: 2 }), none)).toBe("Frame: Spring ad · 3 layers · +2 selected");
    expect(scopeText(sel([fr("A", 3), fr("B", 0), fr("C", 4)]), none)).toBe("3 frames · 7 layers");
    expect(scopeText(sel([fr("A", 3)], { frameCount: 10 }), none)).toBe("10 frames");
    expect(scopeText(sel([fr("Spring ad", 3)], { via: "panel", others: 1 }), none)).toBe("Frame: Spring ad · from a panel");
    expect(scopeText(sel([fr("Spring ad", 3)], { via: "child", others: 1, inside: 1 }), none)).toBe("Frame: Spring ad · 1 selected · +1 outside");
    const loose = sel([], { frameCount: 0, via: null, others: 2 });
    expect([scopeText(loose, { items: 2, onCanvas: 9 }), scopeText(loose, { items: 0, onCanvas: 9 }), scopeText(loose, none)]).toEqual(["Using 2 selected", "2 selected · canvas for reference", "2 selected"]);
    expect([inspirationText({ source: "board", count: 40, total: 48, boardId: "b1", boardTitle: "Typography" }), inspirationText({ source: "none", count: 0, total: 0 }), inspirationText({ source: "canvas", count: 12, total: 12 }), inspirationText({ source: "none", count: 0, total: 0, scope: sel([fr("Shot 1", 0)]) })]).toEqual(["Using board Typography (48)", null, "Using 12 items on this canvas", "Frame: Shot 1 · no layers"]);
    expect([canvasContextText(0, 4, null), canvasContextText(0, 0, null), canvasContextText(2, 4, null)]).toEqual(["Using 4 items on this canvas", "Sees this canvas and your library", "Using 2 selected"]);

    // chatFrameId + live composer chip
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const doc = createCanvasDoc();
    const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Spring ad", x: 0, y: 0 }, LOCAL);
    const l = addText(doc, { frameId: F, width: 300, height: 60, text: "Headline" }, LOCAL);
    const p = pinLivePanel(doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [F], x: 0, y: -3000, name: "Tide" }, LOCAL);
    const looseP = pinLivePanel(doc, { libraryId: "chat", version: 1, source: "x", targetIds: [], x: 900, y: 0, name: "Loose" }, LOCAL);
    const card = placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 4000 }, LOCAL);
    expect([chatFrameId(doc, [F]), chatFrameId(doc, [p]), chatFrameId(doc, [looseP]), chatFrameId(doc, [p, looseP])]).toEqual([F, F, null, null]);

    const focusNodes = vi.fn();
    renderLayer({ doc, selectedNodeIds: [F], nodes: [], focusNodes });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const chip = within(await screen.findByTestId("agent-dock")).getByTestId("agent-context");
    fireEvent.click(screen.getByRole("button", { name: /Show selection · Frame: Spring ad/ }));
    expect(focusNodes).toHaveBeenCalledWith([F]);
    expect(chip.textContent).toBe("Frame: Spring ad · 1 layer");
    act(() => {
      addText(doc, { frameId: F, width: 300, height: 60, text: "Sub" }, LOCAL);
      (doc.getMap("artboards").get(F) as { set(k: string, v: unknown): void }).set("name", "Summer ad");
    });
    expect(chip.textContent).toBe("Frame: Summer ad · 2 layers");
    cleanup();

    for (const [ids, want] of [[[p, "gone"], "Frame: Summer ad · from a panel"], [[l, card], "Frame: Summer ad · 1 selected · +1 outside"], [["gone"], "Sees this canvas and your library"]] as const) {
      renderLayer({ doc, selectedNodeIds: [...ids], nodes: [] });
      fireEvent.click(screen.getByTestId("agent-dock-toggle"));
      expect(within(await screen.findByTestId("agent-dock")).getByTestId("agent-context").textContent).toBe(want);
      cleanup();
    }
    remove(doc, [F], LOCAL);
    expect(chatFrameId(doc, [p])).toBeNull();
  });
});
