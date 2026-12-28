import { FRAME_SETTLING_MESSAGE as settling } from "@/frame-settling";
import { addShape, createCanvasDoc, createFrame, createSection, getFrame, LOCAL, setFrameMake, setLocked } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { DockShell } from "@/agent-ui/dock/DockShell";
import { __resetAgentStores, getSession, renameThread, sendChat, stopChat } from "@/agent-ui/store";
import { CONTINUE_MESSAGE } from "@/agent-ui/thread";
import { CHANGED_DURING_SEND, STALE_SELECTION } from "@/maker/site/recheck";
import { getSiteSelection, setSiteSelection } from "@/maker/site/selection-store";
import { CONV, controlledBody, fixture, json, mockFetch, ndjson } from "./helpers";
import { renderLayer } from "./layer";

const scope = { type: "canvas", canvasId: "frames" } as const;
const B = "c_" + "b".repeat(32);
const chat = "/api/agent/chat";
const el = screen.getByTestId;
const click = (id: string) => fireEvent.click(el(id));
const input = () => el("agent-composer") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const send = () => fireEvent.keyDown(input(), { key: "Enter" });
const on = () => el("agent-parallel").getAttribute("aria-pressed");
const turn = (conversationId: string) => JSON.stringify({ type: "start", conversationId, runId: "r_" + conversationId.slice(2), model: "claude-opus-5-6" });
const text = (t: string) => JSON.stringify({ type: "text", text: t });
const finished = (conversationId: string, answer: string) => JSON.stringify({ type: "done", conversationId, answer });
const timeout = JSON.stringify({ type: "error", code: "timeout", message: "Time limit" });
const refusal = (status: number, message: string) => ndjson(JSON.stringify({ type: "error", code: status === 409 ? "busy" : "bad_input", message }), status);

afterEach(() => {
  cleanup();
  __resetAgentStores();
  setSiteSelection(null);
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function setup(reply: () => Response | Promise<Response>, google = false, extra: Parameters<typeof mockFetch>[0] = {}) {
  const http = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    ["POST " + chat]: reply,
    ["PATCH /api/agent/conversations/" + B]: () => json({ conversation: { id: B, scope: "canvas:frames", title: "Dusk", createdAt: "", updatedAt: "" } }),
    ...extra,
  });
  const doc = createCanvasDoc();
  const a = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Dawn", x: 0, y: 0 }, LOCAL);
  const b = createFrame(doc, { makeType: "motion", presetId: "motion-wide", name: "Dusk", x: 2000, y: 0 }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const clear = vi.fn();
  const view = (ids: string[], mark = false) => (
    <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: google ? "actor" : null }}>
      <QueryClientProvider client={client}>
        <CanvasAgentLayer doc={doc} canvasId={scope.canvasId} nodes={[]} selectedNodeIds={ids} viewport={{ x: 0, y: 0, zoom: 1 }}
          point={mark ? { armed: false, clear, arm: vi.fn(), check: () => null, mark: { kind: "box", frameId: a, x: 10, y: 10, w: 20, h: 20, width: 1080, height: 1080, layerIds: [] } } : undefined} />
      </QueryClientProvider>
    </AgentCapabilityProvider>
  );
  const { rerender } = render(view([a]));
  click("agent-dock-toggle");
  await waitFor(() => expect(getSession(scope).thread).toBe("empty"));
  return { a, b, doc, http, clear, select: (ids: string[], mark = false) => rerender(view(ids, mark)), requests: () => http.find("POST", chat).map((c) => c.body) };
}

async function workingFirst(next: () => Response) {
  const first = controlledBody();
  let n = 0;
  const dock = await setup(() => (n++ ? next() : ndjson(first.body)));
  type("First"); click("agent-parallel"); send();
  first.push(turn(CONV)); first.push(text("Alpha"));
  await screen.findByText("Alpha");
  dock.select([dock.b]);
  return { ...dock, first };
}

describe("parallel dock", () => {
  it("leaves ordinary single-frame body and Stop alone, and hides parallel for ineligible contexts", async () => {
    const stream = controlledBody();
    const { a, b, select, requests } = await setup(() => ndjson(stream.body));
    type("Keep all tools"); send();
    await waitFor(() => expect(requests()).toHaveLength(1));
    expect(JSON.stringify(requests()[0]).replace(a, "FRAME")).toBe(
      `{"scope":{"type":"canvas","canvasId":"frames"},"message":"Keep all tools","context":{"surface":"canvas","selectedNodeIds":["FRAME"],"itemIds":[],"viewport":{"x":0,"y":0,"zoom":1},"visible":{"x":24,"y":24,"width":976,"height":720}},"model":"claude-opus-5-6","autonomous":true}`,
    );
    select([b]);
    expect([!!el("agent-stop"), screen.queryByTestId("agent-send")]).toEqual([true, null]);
    click("agent-stop");
    cleanup(); __resetAgentStores();

    for (const reason of ["none", "multiple", "layer", "group", "site", "locked", "google", "library"] as const) {
      if (reason === "library") {
        mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
        render(<DockShell scope={{ type: "library" }} title="Library" getContext={() => ({ surface: "library", itemIds: [], selectedNodeIds: [] })} bottom={{ wide: 0, narrow: 0 }} placeholder="Ask" />);
        click("agent-dock-toggle");
      } else {
        const s = await setup(() => json({}), reason === "google");
        if (reason !== "google") {
          click("agent-parallel");
          if (reason === "locked") act(() => setLocked(s.doc, [s.a], true, LOCAL));
          else if (reason === "site") s.select([createFrame(s.doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL)]);
          else if (reason === "layer") s.select([addShape(s.doc, { frameId: s.a, shape: "ellipse", width: 100, height: 100 }, LOCAL)]);
          else s.select(reason === "none" ? [] : reason === "multiple" ? [s.a, s.b] : [createSection(s.doc, { left: 0, top: 0 }, LOCAL)]);
          expect(el("agent-send-notice").textContent).toMatch(/off/i);
          expect(getFrame(s.doc, s.a)).toBeTruthy();
        }
      }
      expect(screen.queryByTestId("agent-parallel")).toBeNull();
      cleanup(); __resetAgentStores();
    }
  });

  it("runs two frames separately, keeps drafts per thread, stops background row only, and titles the new chat", async () => {
    const first = controlledBody(), second = controlledBody();
    let n = 0;
    const { a, b, select, http, requests } = await setup(() => ndjson(n++ ? second.body : first.body));
    click("agent-parallel"); type("First"); send();
    first.push(turn(CONV)); first.push(text("Only A"));
    await screen.findByText("Only A");
    select([b]);
    expect(on()).toBe("false");
    type("Second"); send();
    expect([el("agent-send").hasAttribute("disabled"), requests().length]).toEqual([true, 1]);
    click("agent-parallel"); send();
    second.push(turn(B)); second.push(text("Only B"));
    await screen.findByText("Only B");
    expect(requests()).toMatchObject([{ parallel: true, context: { selectedNodeIds: [a] } }, { parallel: true, context: { selectedNodeIds: [b] } }]);
    expect(requests()[1]).not.toHaveProperty("conversationId");
    expect(await sendChat(scope, "direct", { surface: "canvas", selectedNodeIds: [a], itemIds: [] })).toBe("refused");
    type("Draft for Dusk");
    first.push(text("A again"));
    fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
    await screen.findByText(/A again/);
    expect(input().value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Open Dusk" }));
    expect(input().value).toBe("Draft for Dusk");
    fireEvent.click(screen.getByRole("button", { name: "Stop Dawn" }));
    await waitFor(() => expect(first.cancelled).toBe(true));
    expect(second.cancelled).toBe(false);
    second.push(finished(B, "Only B")); second.close();
    await waitFor(() => expect(getSession(scope).busy).toBe(false));
    expect(http.find("PATCH", "/api/agent/conversations/" + B)[0]?.body).toEqual({ title: "Dusk" });
    fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
    expect(el("agent-thread").textContent).toContain("A again");
    expect(screen.queryByRole("button", { name: "Open Dawn" })).toBeNull();
  });

  it("preserves New chat draft, guards pending thread ops, and shows background done capsule", async () => {
    const stream = controlledBody();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { a, select, clear } = await setup(() => ndjson(stream.body), false, {
      ["PATCH /api/agent/conversations/" + CONV]: async () => (await gate, json({ conversation: { id: CONV, scope: "canvas:frames", title: "Renamed", createdAt: "", updatedAt: "" } })),
    });
    select([a], true);
    click("agent-parallel"); type("First"); send();
    stream.push(turn(CONV)); stream.push(text("Only A"));
    await screen.findByText("Only A");
    click("agent-new-chat");
    await waitFor(() => expect(getSession(scope).conversationId).toBeNull());
    // Close dock -> background run finishes -> done capsule reports Answer ready
    fireEvent.click(await screen.findByTestId("agent-dock-close"));
    await act(async () => { stream.push(finished(CONV, "Only A")); stream.close(); });
    expect((await screen.findByTestId("agent-view")).textContent).toBe("Answer ready · View");
    fireEvent.click(screen.getByTestId("agent-view"));
    click("agent-new-chat");
    type("Unsent idea");
    clear.mockClear();
    // Pending op blocks Open Dawn without losing draft/mark
    const renaming = renameThread(scope, CONV, "Renamed");
    await waitFor(() => expect(getSession(scope).op).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
    expect([getSession(scope).conversationId, input().value, clear.mock.calls.length]).toEqual([null, "Unsent idea", 0]);
    await act(async () => { release(); await renaming; });
    fireEvent.click(screen.getByRole("button", { name: "Open Dawn" }));
    await waitFor(() => expect(getSession(scope).conversationId).toBe(CONV));
    expect(input().value).toBe("");
    click("agent-new-chat");
    expect(input().value).toBe("Unsent idea");
  });

  it.each([
    [409, "another run is already working on this frame"],
    [409, "2 runs are already working on this canvas"],
    [409, settling],
    [400, "the selected frame is locked"],
    [400, "a parallel run takes no site selection, picks or picked references"],
  ] as const)("keeps draft, mark, and parallel choice on %s %s", async (status, message) => {
    const { a, select, clear, requests } = await setup(() => refusal(status, message));
    select([a], true); type("Keep this"); click("agent-parallel"); send();
    await waitFor(() => expect(getSession(scope).busy).toBe(false), { timeout: 6000 });
    expect([el("agent-send-notice").textContent, on(), input().value, clear.mock.calls.length, requests().length, getSession(scope).turns.length]).toEqual([message, "true", "Keep this", 0, message === settling ? 5 : 1, 0]);
    expect(requests()[0]).toMatchObject({ parallel: true, mark: { frameId: a, kind: "box" } });
  }, 8000);

  it("retries settling frame once, Stop cancels settling retry, and retries busy after stopping last frame", async () => {
    let n = 0;
    const s1 = await setup(() => (n++ ? ndjson([turn(CONV), finished(CONV, "Ready")].join("\n")) : refusal(409, settling)));
    s1.select([s1.a], true); type("Edit"); click("agent-parallel"); send();
    await screen.findByText(/finishing up/i);
    await waitFor(() => expect(el("agent-thread").textContent).toContain("Ready"), { timeout: 3000 });
    expect([s1.requests().length, s1.clear.mock.calls.length, input().value]).toEqual([2, 1, ""]);
    cleanup(); __resetAgentStores();

    const s2 = await setup(() => refusal(409, settling));
    type("Wait"); click("agent-parallel"); send();
    await screen.findByText(/finishing up/i);
    click("agent-stop");
    await waitFor(() => expect(getSession(scope).busy).toBe(false));
    expect([s2.requests().length, input().value, on()]).toEqual([1, "Wait", "true"]);
    cleanup(); __resetAgentStores();

    const first = controlledBody();
    let k = 0;
    const s3 = await setup(() => (!k++ ? ndjson(first.body) : k === 2 ? refusal(409, "Still stopping") : ndjson([turn(CONV), finished(CONV, "Retried")].join("\n"))));
    type("First"); click("agent-parallel"); send();
    first.push(turn(CONV)); first.push(text("Alpha"));
    await screen.findByText("Alpha");
    click("agent-stop");
    await screen.findByTestId("agent-send");
    type("Ordinary"); send();
    await waitFor(() => expect(getSession(scope).busy).toBe(false), { timeout: 5000 });
    expect(s3.requests()).toHaveLength(3);
    expect(s3.requests()[1]).not.toHaveProperty("parallel");
    expect(s3.requests()[2]).toEqual(s3.requests()[1]);
    expect(el("agent-thread").textContent).toContain("Retried");
  }, 10000);

  it.each([true, false])("Continue reuses parallel fence only on original frame (same=%s)", async (same) => {
    const { b, select, requests } = await setup(() => ndjson([turn(CONV), timeout].join("\n")));
    type("Adjust"); click("agent-parallel"); send();
    await screen.findByTestId("agent-continue");
    if (!same) { select([b]); expect(screen.getByText(/Continue will use all tools/)).toBeTruthy(); }
    click("agent-continue");
    await waitFor(() => expect(requests()).toHaveLength(2));
    expect(requests()[1]).toMatchObject({ message: CONTINUE_MESSAGE, conversationId: CONV });
    expect(Object.hasOwn(requests()[1] as object, "parallel")).toBe(same);
  });

  it.each(["done", "error", "limit"] as const)("keeps background %s row until opened", async (status) => {
    const second = controlledBody();
    const { first } = await workingFirst(() => ndjson(second.body));
    type("Second"); click("agent-parallel"); send();
    second.push(turn(B)); second.push(text("Beta"));
    await screen.findByText("Beta");
    first.push(status === "done" ? finished(CONV, "Alpha") : status === "limit" ? timeout : JSON.stringify({ type: "error", code: "agent_error", message: "Failed" }));
    first.close();
    const row = screen.getByRole("button", { name: "Open Dawn" });
    await waitFor(() => expect(row.textContent?.toLowerCase()).toContain(status));
    fireEvent.click(row);
    expect([el("agent-thread").textContent?.includes("Alpha"), screen.queryByRole("button", { name: "Open Dawn" }), screen.queryByTestId("agent-continue")]).toEqual([true, null, null]);
    click("agent-stop");
    await waitFor(() => expect(second.cancelled).toBe(true));
  });

  it("handles refused second send, explicit second-draft choice, follow-up frame history, two-live-rows cap, and early-stop list refresh", async () => {
    let n = 0;
    const first = controlledBody();
    const s1 = await setup(() => (!n++ ? ndjson(first.body) : n === 2 ? refusal(400, "Remove picks") : ndjson([turn(B), finished(B, "Accepted")].join("\n"))));
    type("First"); click("agent-parallel"); send();
    first.push(turn(CONV)); first.push(text("Alpha"));
    await screen.findByText("Alpha");
    s1.select([s1.b]); type("Second"); click("agent-parallel"); send();
    await screen.findByText("Remove picks");
    expect([input().value, getSession(scope).conversationId, on()]).toEqual(["Second", CONV, "true"]);
    first.push(finished(CONV, "Alpha")); first.close();
    await waitFor(() => expect(getSession(scope).busy).toBe(false));
    send();
    await waitFor(() => expect(s1.requests()).toHaveLength(3));
    expect(s1.requests()[2]).toEqual(s1.requests()[1]);
    cleanup(); __resetAgentStores();

    for (const action of ["never pressed", "pressed", "emptied", "empty at end"] as const) {
      const id = action === "pressed" ? B : CONV;
      const w = await workingFirst(() => ndjson([turn(id), finished(id, "Done")].join("\n")));
      type("Second");
      if (action !== "never pressed") click("agent-parallel");
      if (action === "empty at end") type("");
      w.first.push(finished(CONV, "Alpha")); w.first.close();
      await waitFor(() => expect(getSession(scope).busy).toBe(false));
      if (action === "emptied") type("");
      expect(on()).toBe(action === "pressed" ? "true" : "false");
      if (!input().value) type("Unrelated");
      send();
      await waitFor(() => expect(w.requests()).toHaveLength(2));
      expect(Object.hasOwn(w.requests()[1] as object, "parallel")).toBe(action === "pressed");
      cleanup(); __resetAgentStores();
    }

    // Idle frame follow-up keeps conversationId; two live rows block third and leave Stop to rows
    let m = 0;
    const w2 = await workingFirst(() => ndjson([turn(B), finished(B, m++ ? "Revised" : "Beta")].join("\n")));
    for (const msg of ["Second", "Revise"]) {
      type(msg); click("agent-parallel"); send();
      await waitFor(() => expect(getSession(scope).frames).toHaveLength(1));
    }
    expect(w2.requests()[2]).toMatchObject({ message: "Revise", conversationId: B, parallel: true });
    expect(el("agent-thread").textContent).toContain("Revised");
    cleanup(); __resetAgentStores();

    const sec = controlledBody();
    const w3 = await workingFirst(() => ndjson(sec.body));
    type("Second"); click("agent-parallel"); send();
    sec.push(turn(B)); sec.push(text("Beta"));
    await screen.findByText("Beta");
    click("agent-new-chat");
    w3.select([createFrame(w3.doc, { makeType: "ad", presetId: "ad-square", x: 4000, y: 0 }, LOCAL)]);
    type("Third");
    expect([screen.queryByTestId("agent-stop"), el("agent-send").hasAttribute("disabled")]).toEqual([null, true]);
    act(() => stopChat(scope));
    expect(w3.first.cancelled || sec.cancelled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Stop Dusk" }));
    await waitFor(() => expect(sec.cancelled).toBe(true));
    cleanup(); __resetAgentStores(); localStorage.clear(); // the next chat starts clean, not on the New chat above

    let reply!: (r: Response) => void;
    const s4 = await setup(() => new Promise<Response>((r) => (reply = r)));
    const before = s4.http.find("GET", "/api/agent/conversations").length;
    type("First"); click("agent-parallel"); send(); click("agent-stop");
    reply(ndjson(""));
    await waitFor(() => expect(getSession(scope).busy).toBe(false));
    expect(s4.http.find("GET", "/api/agent/conversations").length).toBe(before + 1);
  });
});

/** Attaches pictures the way "Ask" does, and waits until the server holds them. */
async function attach(canvasId: string, ...names: string[]) {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
  act(() => { window.dispatchEvent(new CustomEvent("stash:ask-draft", { cancelable: true, detail: { text: "", canvasId, files: names.map((n) => new File([n], n)) } })); });
  await waitFor(() => expect([names.every((n) => screen.queryByRole("button", { name: `Remove ${n}` })), screen.queryByText("Uploading…")]).toEqual([true, null]));
}
let held = 0;
const attachments: Parameters<typeof mockFetch>[0] = {
  "POST /api/agent/attachments": () => json({ attachmentId: `ia_${++held}` }),
  "DELETE /api/agent/attachments/*": () => new Response(null, { status: 204 }),
};

describe("pictures of a send that waits or is refused", () => {
  it("brings a refused frame send's picture back beside one attached since", async () => {
    let answer!: (r: Response) => void;
    const s = await setup(() => new Promise<Response>((r) => (answer = r)), false, attachments);
    click("agent-parallel"); type("Look at this");
    await attach(scope.canvasId, "a.png");
    send();
    await waitFor(() => expect(s.requests()).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "Remove a.png" })).toBeNull();
    await attach(scope.canvasId, "b.png");
    answer(refusal(400, "Remove picks"));
    await screen.findByText("Remove picks");
    expect(["a.png", "b.png"].map((n) => !!screen.queryByRole("button", { name: `Remove ${n}` }))).toEqual([true, true]);
  });
});

describe("site selection recheck at send", () => {
  const MAKE = `m_${"a".repeat(32)}`;
  const siteState = (rev: number, frameId: string) => ({ makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev, pages: [{ path: "index", title: "Home", file: "index.html" }], versions: [], spec: null, lastExport: null });
  function setupSite(rev: number, opts: { owner?: string; gate?: Promise<void> } = {}) {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
    setFrameMake(doc, frameId, MAKE, "local-user");
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/chat": () => ndjson(fixture("chat-run.ndjson")),
      ...attachments,
      [`GET /api/makes/${MAKE}/site`]: async () => (await opts.gate, json(siteState(rev, opts.owner ?? frameId))),
    });
    setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" }, { surface: "canvas", canvasId: "main", frameId });
    renderLayer({ doc, selectedNodeIds: [frameId] });
    return Object.assign(f, { frameId });
  }
  const sendBox = async (msg: string) => {
    fireEvent.click(el("agent-dock-toggle"));
    const box = (await screen.findByTestId("agent-composer")) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: msg } });
    fireEvent.keyDown(box, { key: "Enter" });
    return box;
  };

  it("sends valid selection, blocks wrong-owner/changed/rebuilt selection, and lets retry send without stale selection", async () => {
    const f1 = setupSite(2);
    fireEvent.click(el("agent-dock-toggle"));
    expect((await screen.findByTestId("agent-context")).textContent).toContain("h1 · Hello");
    fireEvent.change(el("agent-composer"), { target: { value: "shorter" } });
    fireEvent.keyDown(el("agent-composer"), { key: "Enter" });
    await waitFor(() => expect(f1.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f1.find("POST", "/api/agent/chat")[0]!.body as { context: { siteSelection?: unknown } }).context.siteSelection).toEqual({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" });
    cleanup(); __resetAgentStores(); setSiteSelection(null);

    const f2 = setupSite(2, { owner: "another-frame" });
    const b2 = await sendBox("shorter");
    expect([(await screen.findByTestId("agent-send-notice")).textContent, b2.value, f2.find("POST", "/api/agent/chat").length]).toEqual([STALE_SELECTION, "shorter", 0]);
    cleanup(); __resetAgentStores(); setSiteSelection(null);

    let open!: () => void;
    const f3 = setupSite(2, { gate: new Promise<void>((r) => (open = r)) });
    const b3 = await sendBox("shorter");
    await waitFor(() => expect(f3.find("GET", `/api/makes/${MAKE}/site`).length).toBeGreaterThanOrEqual(1));
    setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s4", tag: "p", text: "Other" }, { surface: "canvas", canvasId: "main", frameId: f3.frameId });
    open();
    expect([(await screen.findByTestId("agent-send-notice")).textContent, b3.value, f3.find("POST", "/api/agent/chat").length, getSiteSelection()?.stashId]).toEqual([CHANGED_DURING_SEND, "shorter", 0, "s4"]);
    cleanup(); __resetAgentStores(); setSiteSelection(null);

    const f4 = setupSite(3);
    const b4 = await sendBox("shorter");
    expect([(await screen.findByTestId("agent-send-notice")).textContent, b4.value, getSiteSelection()]).toEqual([STALE_SELECTION, "shorter", null]);
    fireEvent.keyDown(b4, { key: "Enter" });
    await waitFor(() => expect(f4.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f4.find("POST", "/api/agent/chat")[0]!.body as { context: { siteSelection?: unknown } }).context.siteSelection ?? null).toBeNull();
  });

  it("leaves out a picture removed while the selection was being checked, and sends nothing when nothing is left", async () => {
    for (const [message, files, sentIds] of [["shorter", ["a.png", "b.png"], 1], ["", ["a.png"], null]] as const) {
      let open!: () => void;
      const f = setupSite(2, { gate: new Promise<void>((r) => (open = r)) });
      fireEvent.click(el("agent-dock-toggle"));
      await screen.findByTestId("agent-composer");
      type(message);
      await attach("main", ...files);
      send();
      await waitFor(() => expect(f.find("GET", `/api/makes/${MAKE}/site`).length).toBeGreaterThanOrEqual(1));
      fireEvent.click(screen.getByRole("button", { name: "Remove a.png" }));
      await act(async () => { open(); await new Promise((r) => setTimeout(r, 50)); });
      const posts = f.find("POST", "/api/agent/chat").map((c) => (c.body as { attachments?: string[] }).attachments?.length);
      expect(posts, message).toEqual(sentIds === null ? [] : [sentIds]);
      cleanup(); __resetAgentStores(); setSiteSelection(null);
    }
  });
});
