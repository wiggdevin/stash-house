import { createCanvasDoc, createFrame, LOCAL, remove } from "@stash/doc";
import type { ChatEvent, ConversationRef, GenJob } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDrafts } from "@/agent-ui/drafts";
import { historyKey, writeHistory, type FollowUp } from "@/agent-ui/generation-history";
import type { GenerationResults } from "@/agent-ui/GenerationResultActions";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { pageFrameId } from "@/agent-ui/PutInPage";
import { pageOffer, pagePicture, pictureNames, placedInPage, putInPageText, type PagePicture } from "@/agent-ui/page-pictures";
import { __resetRunAll, keyTiming } from "@/agent-ui/run-all";
import { __resetAgentStores, openThread } from "@/agent-ui/store";
import type { AssistantTurn, Turn, TurnPart } from "@/agent-ui/thread";
import { addPick, clearPicks } from "@/maker/picks";
import { setSiteSelection } from "@/maker/site/selection-store";
import { CONV, controlledBody, estimateOf, jobOf, json, MOCK_OPTIONS, mockFetch, ndjson } from "./helpers";
import { renderLayer } from "./layer";

vi.mock("@/canvas", () => ({ startCanvasWithPicks: vi.fn(), addPicksToCanvas: vi.fn(), StartCanvasError: class extends Error {} }));

const uid = (n: number, prefix = "u") => `${prefix}_${String(n).padStart(32, "0")}`;
const MAKE = uid(1, "m"), OTHER = uid(2, "m");
const site = (makeId = MAKE, over: Partial<Extract<TurnPart, { kind: "tool" }>> = {}): TurnPart => ({ kind: "tool", callId: `site-${makeId}`, name: "build_site", status: "ok", summary: `Built the page, make ${makeId}`, error: null, ...over });
const card = (n: number, canvas: { canvasId: string; frameId?: string } | null = { canvasId: "main" }): TurnPart => ({ kind: "estimate", callId: `c${n}`, estimate: estimateOf({ approvalKey: uid(n, "a") }), request: { mode: "generate", prompt: `Picture ${n}`, sources: [], ...(canvas && { canvas }) } });
const reply = (parts: TurnPart[], over: Partial<AssistantTurn> = {}): AssistantTurn => ({ id: "r", role: "assistant", status: "done", model: null, provider: null, inspiration: null, error: null, parts, ...over });

describe("which answers offer pictures for a page", () => {
  it("offers the answer's own loose cards to the one page it built", () => {
    const found: TurnPart = { kind: "tool", callId: "s", name: "search_library", status: "ok", summary: "3 found", error: null, items: [{ itemId: uid(90), title: "Found", cover: null }] };
    expect(pageOffer(reply([found, site(), card(1), card(2)]))).toMatchObject({ makeId: MAKE, keys: [uid(1, "a"), uid(2, "a")], cards: [{ callId: "c1" }, { callId: "c2" }] });
    // A second save of the same page is still one page.
    expect(pageOffer(reply([site(), site(MAKE, { name: "change_site" }), card(1)]))?.keys).toHaveLength(1);
    expect(pageOffer(reply([site(), card(1), card(2), card(3), card(4)]))?.cards).toHaveLength(4);
  });

  it.each<[string, AssistantTurn]>([
    ["no page was built", reply([card(1), card(2)])],
    ["the page failed to save", reply([site(MAKE, { status: "error", summary: "", error: "No" }), card(1)])],
    ["the page was only changed", reply([site(MAKE, { name: "change_site" }), card(1), card(2)])],
    ["another tool names a make", reply([site(MAKE, { name: "read_site" }), card(1)])],
    ["two pages were built", reply([site(), site(OTHER), card(1)])],
    ["there are no cards", reply([site()])],
    ["there are five cards", reply([site(), ...[1, 2, 3, 4, 5].map((n) => card(n))])],
    ["a card lands in a frame", reply([site(), card(1), card(2, { canvasId: "main", frameId: "f" })])],
    ["a card is not for this canvas", reply([site(), card(1, null)])],
    ["it is still answering", reply([site(), card(1)], { status: "running" })],
    ["the page was undone", reply([site(), card(1)], { receipt: { receiptId: "x", summary: "", undoable: true, changeCount: 1, undone: true } })],
  ])("offers nothing when %s", (_, turn) => expect(pageOffer(turn)).toBeNull());

  it("looks past a copy the answer built to check a page and then removed", () => {
    const took = (summary = "removed 1, refused 0"): TurnPart => ({ kind: "tool", callId: "rm", name: "remove_nodes", status: "ok", summary, error: null }), removed = took();
    const only = (...ids: string[]) => (id: string) => ids.includes(id), turn = reply([site(), site(OTHER), removed, card(1)]);
    expect(pageOffer(turn, only(MAKE))).toMatchObject({ makeId: MAKE, keys: [uid(1, "a")] });
    // The copy is back, or both are gone: the cards still belong together, but to no page.
    expect(pageOffer(turn, only(MAKE, OTHER))).toMatchObject({ makeId: null, keys: [uid(1, "a")] });
    expect(pageOffer(turn, only())).toMatchObject({ makeId: null });
    // Without a removal in the answer, two sites stay two sites, even if the user deletes one later.
    expect(pageOffer(reply([site(), site(OTHER), card(1)]), only(MAKE))).toBeNull();
    // So does a removal that took nothing, or that came before the second site.
    expect(pageOffer(reply([site(), site(OTHER), took("removed 0, refused 1"), card(1)]), only(MAKE))).toBeNull();
    expect(pageOffer(reply([removed, site(), site(OTHER), card(1)]), only(MAKE))).toBeNull();
    // The site that is left was only changed.
    expect(pageOffer(reply([site(MAKE, { name: "change_site" }), site(OTHER), removed, card(1)]), only(MAKE))).toMatchObject({ makeId: null });
  });
});

describe("which picture a card gives", () => {
  const made = (n: number, over: Partial<GenJob> = {}) => jobOf({ id: uid(n, "g"), itemId: uid(n), approvalKey: uid(n, "a"), status: "success", createdAt: `2026-12-07T10:00:0${n}.000Z`, ...over });
  const ref = (n: number, over: Partial<ConversationRef> = {}): ConversationRef => ({ n, itemId: uid(n), part: null, status: "ready", kind: "result", source: "estimate", key: `job:${uid(n, "g")}`, ...over });
  const pick = (r: Partial<GenerationResults>, o: { refs?: ConversationRef[]; numbering?: boolean; placed?: number[]; gone?: number[] } = {}) =>
    pagePicture({ original: made(1), fixes: [], retries: [], ...r }, {
      reference: (j) => (o.refs ?? [ref(1), ref(2)]).find((x) => x.key === `job:${j.id}`), numbering: !!o.numbering, placed: new Set(o.placed?.map((n) => uid(n))), gone: (id) => !!o.gone?.some((n) => uid(n) === id),
    });

  it("uses the corrected picture, never the one it corrected", () => {
    expect(pick({})).toEqual({ itemId: uid(1), n: 1, replaces: null });
    expect(pick({ fixes: [made(2)] })).toEqual({ itemId: uid(2), n: 2, replaces: null });
    expect(pick({ fixes: [made(2, { status: "failure" })] })).toMatchObject({ itemId: uid(1) });
    // Another version may still come: hold rather than offer the picture that was sent back.
    expect(pick({ waiting: true })).toBeNull();
    expect(pick({ waiting: true, good: [uid(1, "g")] })).toBeNull();
  });

  it("uses the one marked Good over a newer one", () => {
    expect(pick({ fixes: [made(2)], good: [uid(1, "g")] })).toMatchObject({ itemId: uid(1), n: 1 });
    expect(pick({ fixes: [made(2)], good: [uid(1, "g"), uid(2, "g")] })).toMatchObject({ itemId: uid(2) });
  });

  it("uses a second try, or a fix of one, that has no number of its own", () => {
    const retried = { original: made(1, { status: "failure" }), retries: [made(3)] };
    expect(pick(retried)).toEqual({ itemId: uid(3), n: null, replaces: null });
    expect(pick({ ...retried, fixes: [made(4)] })).toEqual({ itemId: uid(4), n: null, replaces: null });
  });

  it("waits for a number only while the chat is fetching them", () => {
    expect(pick({ fixes: [made(2)] }, { refs: [ref(1)], numbering: true })).toBeNull();
    expect(pick({ fixes: [made(2)] }, { refs: [ref(1)] })).toMatchObject({ itemId: uid(2), n: null });
    expect(pick({ fixes: [made(2)] }, { numbering: true })).toMatchObject({ itemId: uid(2), n: 2 });
    // A card's own number is there from the start and says pending until the chat is read again. That read can fail.
    const pending = [ref(1, { status: "pending", itemId: null })];
    expect(pick({}, { refs: pending, numbering: true })).toBeNull();
    expect(pick({}, { refs: pending })).toEqual({ itemId: uid(1), n: null, replaces: null });
    expect(pick({}, { refs: [ref(1, { status: "failed", itemId: null })] })).toBeNull();
  });

  it("offers nothing that is deleted, failed or already in the page", () => {
    expect(pick({}, { gone: [1] })).toBeNull();
    expect(pick({ original: made(1, { status: "failure" }) })).toBeNull();
    expect(pick({}, { placed: [1] })).toBeNull();
  });

  it("offers a later fix as a swap for the picture in the page", () => {
    expect(pick({ fixes: [made(2)] }, { placed: [1] })).toEqual({ itemId: uid(2), n: 2, replaces: { n: 1 } });
    expect(pick({ fixes: [made(2)] }, { placed: [1, 2] })).toBeNull();
  });
});

describe("what the button says and sends", () => {
  const p = (n: number | null, replaces: PagePicture["replaces"] = null): PagePicture => ({ itemId: uid(n ?? 50), n, replaces });
  it.each<[PagePicture[], string, string]>([
    [[p(9)], "picture 9", "Put picture 9 in the page."],
    [[p(10), p(9)], "pictures 9 and 10", "Put pictures 9 and 10 in the page."],
    [[p(9), p(10), p(12)], "pictures 9, 10 and 12", "Put pictures 9, 10 and 12 in the page."],
    [[p(null)], "1 picture", "Put the selected picture in the page."],
    [[p(9), p(null)], "2 pictures", "Put the 2 selected pictures in the page."],
    [[p(11, { n: 9 })], "picture 11", "Put picture 11 in the page. Picture 11 takes the place of picture 9."],
    [[p(11, { n: null })], "picture 11", "Put picture 11 in the page. Picture 11 takes the place of its earlier version."],
    [[p(null, { n: 9 })], "1 picture", "Put the selected picture in the page. It takes the place of its earlier version."],
  ])("names %j", (pics, name, text) => { expect(pictureNames(pics)).toBe(name); expect(putInPageText(pics)).toBe(text); });
});

describe("which pictures are already in the page", () => {
  const ask = (text: string, ...items: number[]): Turn => ({ id: `q${text}`, role: "user", text, context: { itemIds: items.map((n) => uid(n)) } } as Turn);
  const changed = (over: Partial<AssistantTurn> = {}, makeId = MAKE) => reply([site(makeId, { name: "change_site" })], over);
  const refs = [1, 2, 3].map((n): ConversationRef => ({ n, itemId: uid(n), part: null, status: n === 3 ? "failed" : "ready", kind: "result", source: "estimate", key: `r${n}` }));
  const placed = (...turns: Turn[]) => [...placedInPage(turns, MAKE, refs)];

  it("counts a message that asked for it once its answer saved this page", () => {
    expect(placed(ask("Put pictures 1 and 2 in the page.", 1, 2), changed())).toEqual([uid(1), uid(2)]);
    expect(placed(ask("Put the 2 selected pictures in the page.", 1, 3), changed())).toEqual([uid(1), uid(3)]);
  });

  it.each<[string, number[]]>([
    ["Put picture 1 in the page.", [1]],
    ["put 1 and 2 in the page please", [1, 2]],
    ["Put picture 2 in the page instead of picture 1", [2]],
    ["Put the 2 pictures in the page", []],
    ["Put the 2 selected pictures in the page.", []],
    ["Put pictures 3 and 40 in the page", []],
    ["Put picture 1 in section 2 in the page", [1]],
    ["Put picture 1 at the top and photo #2 under it in the page", [1, 2]],
    ["Put pictures 1, 2, and 3 in the page", [1, 2]],
    ["Please put picture 1 in the page", [1]],
    ["Ok, now put picture 2 in the page", [2]],
    ["Don't put picture 1 in the page", []],
  ])("reads the numbers a typed message names: %s", (text, ns) => expect(placed(ask(text), changed())).toEqual(ns.map((n) => uid(n))));

  it("does not count a picture that was only selected while the message named another", () => {
    expect(placed(ask("Put picture 1 in the page.", 2), changed())).toEqual([uid(1)]);
    expect(placed(ask("Put picture 1 in this section in the page", 2), changed())).toEqual([uid(1)]);
    expect(placed(ask("Put picture number 1 in the page", 2), changed())).toEqual([uid(1)]);
    expect(placed(ask("Put this in the page", 2), changed())).toEqual([uid(2)]);
    // With no numbers read, a number says nothing, so what was sent with it counts.
    expect([...placedInPage([ask("Put picture 1 in the page.", 1), changed()], MAKE, [])]).toEqual([uid(1)]);
  });

  it.each<[string, Turn[]]>([
    ["the picture was only selected during another edit", [ask("Make the heading bigger", 1), changed()]],
    ["the answer saved nothing", [ask("Put picture 1 in the page.", 1), reply([])]],
    ["the save failed", [ask("Put picture 1 in the page.", 1), reply([site(MAKE, { status: "error" })])]],
    ["it went into a newer page", [ask("Put picture 1 in the page.", 1), changed({}, OTHER)]],
    ["it was undone", [ask("Put picture 1 in the page.", 1), changed({ receipt: { receiptId: "x", summary: "", undoable: true, changeCount: 1, undone: true } })]],
    ["it is still answering", [ask("Put picture 1 in the page.", 1), changed({ status: "running" })]],
    ["no answer came", [ask("Put picture 1 in the page.", 1)]],
  ])("does not count it when %s", (_, turns) => expect(placed(...turns)).toEqual([]));
});

it("finds the page's own desktop frame, not its phone twin or its other pages", () => {
  const doc = createCanvasDoc(), frame = (over: object = {}) => createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE, ...over }, LOCAL);
  expect(pageFrameId(doc, MAKE)).toBeNull();
  frame({ sitePage: "about" });
  expect(pageFrameId(doc, MAKE)).toBeNull();
  const own = frame();
  frame({ makeId: OTHER });
  expect(pageFrameId(doc, MAKE)).toBe(own);
});

describe("the page rows in the canvas chat", () => {
  const siteEvent = (makeId = MAKE, name: "build_site" | "change_site" = "build_site", callId = "site"): ChatEvent => ({ type: "tool_result", callId, name, ok: true, error: null, summary: `Saved the page, make ${makeId}`, items: [] });
  const cardEvent = (n: number): ChatEvent => ({ type: "estimate", callId: `c${n}`, estimate: estimateOf({ approvalKey: uid(n, "a") }), request: { mode: "generate", prompt: `Picture ${n}`, sources: [], canvas: { canvasId: "main" } } });
  const refOf = (n: number, over: Partial<ConversationRef> = {}): ConversationRef => ({ n, itemId: uid(n), part: null, status: "ready", kind: "result", source: "estimate", key: `estimate:1:c${n}`, ...over });
  type Message = { text: string; events?: ChatEvent[]; items?: number[] };
  const jobFor = (n: number, over: Partial<GenJob> = {}): GenJob => jobOf({ id: uid(n, "g"), itemId: uid(n), approvalKey: uid(n, "a"), canvasId: "main", prompt: `Picture ${n}`, status: "success", createdAt: `2026-12-07T10:00:0${n}.000Z`, ...over });

  /** A saved chat on canvas `main` whose first answer built the page. `made` lists the cards already run. */
  async function open(o: { events?: ChatEvent[]; made?: number[]; jobs?: Record<number, Partial<GenJob>>; later?: Message[]; refs?: ConversationRef[]; frame?: boolean; chat?: () => Response | Promise<Response>; left?: number; hold?: Record<number, Promise<void>>; reread?: () => Promise<ConversationRef[]> } = {}) {
    let reads = 0;
    const made = new Set(o.made ?? [1, 2]), at = "2026-12-01T00:00:00Z", events = o.events ?? [siteEvent(), cardEvent(1), cardEvent(2)];
    const messages = [{ text: "Build a page for a bakery" }, { text: "Built.", events }, ...(o.later ?? [])].map((m: Message, i) => ({
      id: `m${i}`, conversationId: CONV, role: i % 2 ? "assistant" : "user", text: m.text, events: m.events ?? [], createdAt: at,
      context: m.items ? { surface: "canvas", selectedNodeIds: [], itemIds: m.items.map((n) => uid(n)) } : null,
    }));
    const n = (url: string) => Number(url.split("?")[0]!.split("_").at(-1)), job = (i: number) => jobFor(i, o.jobs?.[i]);
    const server = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [{ id: CONV, scope: "canvas:main", title: "Bakery", createdAt: at, updatedAt: at }] }),
      [`GET /api/agent/conversations/${CONV}`]: async () => json({ conversation: { id: CONV, scope: "canvas:main", title: "Bakery", createdAt: at, updatedAt: at }, messages, refs: (reads++ && o.reread ? await o.reread() : o.refs) ?? [1, 2, 3, 4, 5].map((i) => refOf(i)) }),
      "GET /api/items/*": ({ url }) => json({ item: { ...FIXTURES.image, id: url.split("/").at(-1), title: "Picture", summary: "" } }),
      "GET /api/generate/options": () => json({ options: MOCK_OPTIONS, cap: { spentToday: 0, dailyCap: o.left ?? 100 } }),
      "GET /api/generate/*": async ({ url }) => (await o.hold?.[n(url)], url.includes("/g_") ? json({ job: job(n(url)) }) : json({ key: made.has(n(url)) ? { status: "job", job: job(n(url)) } : { status: "unused" } })),
      "POST /api/generate": ({ body }) => { const i = n((body as { approved: { key: string } }).approved.key); made.add(i); return json({ job: { ...job(i), status: "initiated" } }, 202); },
      "POST /api/agent/chat": o.chat ?? (() => ndjson(controlledBody().body)),
      "POST /api/picks": () => json({}), "DELETE /api/picks": () => json({}),
      "GET /api/saves": () => json({ saved: [] }), "GET /api/boards": () => json({ boards: [] }),
    });
    const doc = createCanvasDoc(), frameId = o.frame === false ? "" : createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Bakery", x: 0, y: 0, makeId: MAKE }, LOCAL);
    await openThread({ type: "canvas", canvasId: "main" }, CONV);
    renderLayer({ doc, selectedNodeIds: ["somewhere-else"] });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByText("Built.");
    return { ...server, doc, frameId, starts: () => server.find("POST", "/api/generate"), sent: () => server.find("POST", "/api/agent/chat").map((c) => c.body as { message: string; pickedRefs?: number[]; parallel?: unknown; context: Record<string, unknown> }) };
  }
  const row = () => screen.queryByTestId("agent-put-in-page"), runAll = () => screen.queryByTestId("agent-run-all");
  const button = () => screen.getByTestId<HTMLButtonElement>("agent-put-in-page-button");
  const followUp = (parent: number, n: number, action: FollowUp["action"]): FollowUp => ({ estimate: estimateOf({ approvalKey: uid(n, "a") }) as FollowUp["estimate"], request: { mode: "generate", prompt: "Again", sources: [] }, parentJobId: uid(parent, "g"), action });
  const saved = (parent: number, cards: FollowUp[], good: string[] = []) => writeHistory(historyKey(null, CONV, uid(parent, "a")), { cards, good });

  beforeEach(() => { __resetAgentStores(); __resetRunAll(); resetGenOptionsCache(); resetDrafts(); setSiteSelection(null); Object.assign(keyTiming, { pollMs: 10, retryMs: 10, backoffMs: 10, maxBackoffMs: 20 }); localStorage.clear(); });
  afterEach(() => { cleanup(); __resetRunAll(); setSiteSelection(null); clearPicks("main"); vi.unstubAllGlobals(); });

  it("starts no picture by itself, runs both on one press and then offers them to the page", async () => {
    const s = await open({ made: [] });
    await waitFor(() => expect(runAll()?.textContent).toContain("2 pictures for the page"));
    expect(within(runAll()!).getByRole("button").textContent).toBe("Run all · about 4 credits");
    expect(row()).toBeNull();
    expect(s.starts()).toEqual([]);
    fireEvent.click(within(runAll()!).getByRole("button"));
    await waitFor(() => expect(row()?.textContent).toContain("Pictures 1 and 2 are ready for the page"));
    expect(s.starts().map((c) => (c.body as { approved: { key: string } }).approved.key).sort()).toEqual([uid(1, "a"), uid(2, "a")]);
    await waitFor(() => expect(screen.getByTestId("agent-run-all-summary").textContent).toBe("2 made and on the canvas"));
    expect(s.sent()).toEqual([]);
  });

  it("starts nothing when the day's credits do not cover them all", async () => {
    const s = await open({ made: [], left: 3 });
    await waitFor(() => expect(runAll()).not.toBeNull());
    fireEvent.click(within(runAll()!).getByRole("button"));
    expect((await screen.findByTestId("agent-run-all-refused")).textContent).toBe("2 pictures cost 4 credits; 3 are left today.");
    expect(s.starts()).toEqual([]);
  });

  it("keeps both rows when the answer built and removed a copy to check another page", async () => {
    const removed: ChatEvent = { type: "tool_result", callId: "rm", name: "remove_nodes", ok: true, error: null, summary: "removed 1, refused 0", items: [] };
    const s = await open({ events: [siteEvent(), siteEvent(OTHER, "build_site", "copy"), removed, siteEvent(MAKE, "change_site", "last"), cardEvent(1), cardEvent(2)], made: [] });
    await waitFor(() => expect(runAll()?.textContent).toContain("2 pictures for the page"));
    fireEvent.click(within(runAll()!).getByRole("button"));
    await waitFor(() => expect(row()?.textContent).toContain("Pictures 1 and 2 are ready for the page"));
    fireEvent.click(button());
    await waitFor(() => expect(s.sent()[0]).toMatchObject({ message: "Put pictures 1 and 2 in the page.", context: { selectedNodeIds: [s.frameId] } }));
    // The copy comes back, so the pictures are not plainly one site's.
    act(() => { createFrame(s.doc, { makeType: "site", presetId: "site-desktop", name: "Copy", x: 0, y: 0, makeId: OTHER }, LOCAL); });
    await waitFor(() => expect(row()).toBeNull());
  });

  it("keeps Stop when the removed copy comes back while the pictures are being made", async () => {
    const removed: ChatEvent = { type: "tool_result", callId: "rm", name: "remove_nodes", ok: true, error: null, summary: "removed 1, refused 0", items: [] };
    let go = () => {};
    const hold: Record<number, Promise<void>> = {}, s = await open({ events: [siteEvent(), siteEvent(OTHER, "build_site", "copy"), removed, cardEvent(1), cardEvent(2)], made: [], hold });
    await waitFor(() => expect(runAll()).not.toBeNull());
    hold[1] = hold[2] = new Promise((r) => { go = r; });
    fireEvent.click(within(runAll()!).getByRole("button"));
    await waitFor(() => expect(runAll()?.dataset.phase).toBe("running"));
    act(() => { createFrame(s.doc, { makeType: "site", presetId: "site-desktop", name: "Copy", x: 0, y: 0, makeId: OTHER }, LOCAL); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(runAll()?.dataset.phase).toBe("running");
    fireEvent.click(screen.getByTestId("agent-run-all-stop"));
    go();
    await waitFor(() => expect(runAll()?.dataset.phase).not.toBe("running"));
    expect(row()).toBeNull();
  });

  it("offers a new chat's pictures when its numbers could never be read", async () => {
    const live = controlledBody(), s = await open({ made: [], chat: () => ndjson(live.body), reread: async () => { throw new Error("offline"); } });
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "Build a page for a florist" } });
    fireEvent.click(screen.getByTestId("agent-send"));
    await waitFor(() => expect(s.sent()).toHaveLength(1));
    await act(async () => {
      for (const e of [{ type: "start", runId: "live", model: "claude-opus-5-6", conversationId: CONV }, siteEvent(), cardEvent(1), { type: "done", answer: "Done", conversationId: CONV }]) live.push(JSON.stringify(e));
      live.close();
    });
    fireEvent.click(await screen.findByTestId("agent-estimate-run"));
    await waitFor(() => expect(row()?.textContent).toContain("1 picture is ready for the page"));
  });

  it("gives loose pictures with no page neither row", async () => {
    await open({ events: [cardEvent(1), cardEvent(2)], made: [] });
    await waitFor(() => expect(screen.getAllByTestId("agent-estimate-run")).toHaveLength(2));
    expect([runAll(), row()]).toEqual([null, null]);
  });

  it("sends one plain message about the page's frame and leaves the draft alone", async () => {
    const s = await open();
    await waitFor(() => expect(row()).not.toBeNull());
    setSiteSelection({ makeId: OTHER, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" }, { surface: "canvas", canvasId: "main", frameId: "elsewhere" });
    act(() => addPick("main", { itemId: uid(80), part: null, role: "component" }));
    const box = screen.getByTestId<HTMLTextAreaElement>("agent-composer");
    fireEvent.change(box, { target: { value: "half a thought" } });
    const press = button();
    fireEvent.click(press); fireEvent.click(press);
    await waitFor(() => expect(s.sent()).toHaveLength(1));
    const [ask] = s.sent();
    expect(ask).toMatchObject({ message: "Put pictures 1 and 2 in the page.", pickedRefs: [1, 2], scope: { type: "canvas", canvasId: "main" }, context: { selectedNodeIds: [s.frameId], itemIds: [uid(1), uid(2)] } });
    expect(ask!.context).not.toHaveProperty("picks");
    expect(ask!.context).not.toHaveProperty("siteSelection");
    expect(ask).not.toHaveProperty("parallel");
    expect(box.value).toBe("half a thought");
    await waitFor(() => expect(button().disabled).toBe(true));
    expect(s.starts()).toEqual([]);
  });

  it("says what the server refused and offers the pictures again", async () => {
    const s = await open({ chat: () => new Response("Number 2 is no longer ready.", { status: 400 }) });
    await waitFor(() => expect(row()).not.toBeNull());
    fireEvent.click(button());
    expect((await screen.findByTestId("agent-send-notice")).textContent).toContain("Number 2 is no longer ready.");
    await waitFor(() => expect(button().disabled).toBe(false));
    expect(s.sent()).toHaveLength(1);
  });

  it("offers the one that worked when the other failed", async () => {
    await open({ jobs: { 2: { status: "failure", errorCode: "internal" } } });
    await waitFor(() => expect(row()?.textContent).toContain("Picture 1 is ready for the page"));
  });

  it("sends a fix by its number and a second try by its item", async () => {
    saved(1, [followUp(1, 6, "fix")]); saved(2, [followUp(2, 7, "retry")]);
    const s = await open({ made: [1, 2, 6, 7], jobs: { 2: { status: "failure", errorCode: "internal" } }, refs: [refOf(1), refOf(2, { status: "failed", itemId: null }), refOf(3, { key: `job:${uid(6, "g")}`, itemId: uid(6) })] });
    await waitFor(() => expect(row()?.textContent).toContain("2 pictures are ready for the page"));
    fireEvent.click(button());
    await waitFor(() => expect(s.sent()).toHaveLength(1));
    expect(s.sent()[0]).toMatchObject({ message: "Put the 2 selected pictures in the page.", pickedRefs: [3], context: { itemIds: [uid(6), uid(7)] } });
  });

  it("never offers a picture that was sent back while its fix is still being read", async () => {
    saved(1, [followUp(1, 6, "fix")]);
    let answer = () => {};
    await open({ made: [1, 2, 6], hold: { 6: new Promise((r) => { answer = r; }) }, refs: [refOf(1), refOf(2), refOf(3, { key: `job:${uid(6, "g")}`, itemId: uid(6) })] });
    await waitFor(() => expect(row()?.textContent).toContain("Picture 2 is ready for the page"));
    answer();
    await waitFor(() => expect(row()?.textContent).toContain("Pictures 2 and 3 are ready for the page"));
  });

  it.each([["its number comes in", true, "Pictures 2 and 3 are ready"], ["the read fails", false, "2 pictures are ready"]])("waits for a new fix's number until %s", async (_, ok, text) => {
    saved(1, [followUp(1, 6, "fix")]);
    let answer = () => {};
    const numbers = new Promise<void>((r) => { answer = r; }), refs = [refOf(1), refOf(2)];
    await open({ made: [1, 2, 6], refs, reread: async () => { await numbers; if (!ok) throw new Error("offline"); return [...refs, refOf(3, { key: `job:${uid(6, "g")}`, itemId: uid(6) })]; } });
    await waitFor(() => expect(screen.getByTestId("agent-generation-summary").textContent).toContain("1 revised"));
    expect(row()?.textContent).toContain("Picture 2 is ready for the page");
    answer();
    await waitFor(() => expect(row()?.textContent).toContain(text));
  });

  it("still offers a new picture when the chat cannot be read again for its number", async () => {
    let answer = () => {};
    const read = new Promise<void>((r) => { answer = r; });
    const s = await open({ made: [], events: [siteEvent(), cardEvent(1)], refs: [refOf(1, { status: "pending", itemId: null })], reread: async () => { await read; throw new Error("offline"); } });
    fireEvent.click(await screen.findByTestId("agent-estimate-run"));
    await waitFor(() => expect(s.find("GET", `/api/agent/conversations/${CONV}`)).toHaveLength(2));
    expect(row()).toBeNull();
    answer();
    await waitFor(() => expect(row()?.textContent).toContain("1 picture is ready for the page"));
    fireEvent.click(button());
    await waitFor(() => expect(s.sent()[0]).toMatchObject({ message: "Put the selected picture in the page.", context: { itemIds: [uid(1)] } }));
  });

  it("offers the first picture when its fix was priced but never run", async () => {
    saved(1, [followUp(1, 6, "fix")]);
    await open({ made: [1, 2] });
    await waitFor(() => expect(row()?.textContent).toContain("Pictures 1 and 2 are ready for the page"));
  });

  it("knows a picture that was put in by typing its number", async () => {
    await open({ later: [{ text: "Put picture 1 in the page." }, { text: "It is in.", events: [siteEvent(MAKE, "change_site", "put")] }] });
    await screen.findByText("It is in.");
    await waitFor(() => expect(row()?.textContent).toContain("Picture 2 is ready for the page"));
  });

  it("stays away once they are in the page, and comes back for a newer version", async () => {
    const later = [{ text: "Put pictures 1 and 2 in the page.", items: [1, 2] }, { text: "Both are in.", events: [siteEvent(MAKE, "change_site", "put")] }];
    await open({ later });
    await screen.findByText("Both are in.");
    await waitFor(() => expect(screen.getByTestId("agent-generation-summary").textContent).toContain("2 ready"));
    expect(row()).toBeNull();
    cleanup(); __resetAgentStores(); __resetRunAll(); localStorage.clear();
    saved(1, [followUp(1, 6, "fix")]);
    const s = await open({ later, made: [1, 2, 6], refs: [refOf(1), refOf(2), refOf(3, { key: `job:${uid(6, "g")}`, itemId: uid(6) })] });
    await waitFor(() => expect(row()?.textContent).toContain("Picture 3 is ready for the page"));
    fireEvent.click(button());
    await waitFor(() => expect(s.sent()[0]).toMatchObject({ message: "Put picture 3 in the page. Picture 3 takes the place of picture 1.", pickedRefs: [3], context: { itemIds: [uid(6)] } }));
  });

  it("still means its own page after a newer one is built in the same chat", async () => {
    const s = await open({ later: [{ text: "Now a second page" }, { text: "Second page built.", events: [siteEvent(OTHER)] }] });
    createFrame(s.doc, { makeType: "site", presetId: "site-desktop", x: 3000, y: 0, makeId: OTHER }, LOCAL);
    await waitFor(() => expect(screen.getAllByTestId("agent-put-in-page")).toHaveLength(1));
    fireEvent.click(button());
    await waitFor(() => expect(s.sent()[0]?.context.selectedNodeIds).toEqual([s.frameId]));
  });

  it("goes when the page is deleted from the canvas", async () => {
    const s = await open();
    await waitFor(() => expect(row()).not.toBeNull());
    act(() => remove(s.doc, [s.frameId], LOCAL));
    await waitFor(() => expect(row()).toBeNull());
  });

  it("stops offering to run them all when the page is deleted", async () => {
    const s = await open({ made: [] });
    await waitFor(() => expect(runAll()).not.toBeNull());
    act(() => remove(s.doc, [s.frameId], LOCAL));
    await waitFor(() => expect(runAll()).toBeNull());
    expect(screen.getAllByTestId("agent-estimate-run")).toHaveLength(2);
    expect(s.starts()).toEqual([]);
  });

  it("offers no batch when an answer only changed the page", async () => {
    await open({ events: [siteEvent(MAKE, "change_site"), cardEvent(1), cardEvent(2)], made: [] });
    await waitFor(() => expect(screen.getAllByTestId("agent-estimate-run")).toHaveLength(2));
    expect([runAll(), row()]).toEqual([null, null]);
  });

  it("keeps the new-canvas button on its own, once, outside the paid row", async () => {
    await open({ made: [1], refs: [refOf(1), refOf(2, { status: "pending", itemId: null })] });
    const start = await screen.findAllByRole("button", { name: "Start a new canvas with these" });
    expect(start).toHaveLength(1);
    for (const box of [runAll(), row()]) expect(box?.contains(start[0]!) ?? false).toBe(false);
  });
});
