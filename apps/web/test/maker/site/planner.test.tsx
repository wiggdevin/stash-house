import * as schema from "@stash/schema";
import type { ItemSummary, SitePlan, SiteState } from "@stash/schema";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantTurn } from "@/agent-ui/thread";
import { addPick, clearPicks } from "@/maker/picks";
import { ITEM_DROP_EVENT } from "@/maker/site/item-drop";
import { runOutcome, SitePlanner } from "@/maker/site/SitePlanner";
import { EMPTY_PLAN, jsonRes, makeQc, resetSiteUi, siteStateOf, siteVer } from "./ui-helpers";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-6" },
  sendChat: vi.fn(),
}));
vi.mock("@/agent-ui/store", () => ({ useChatSession: () => chat.session, getSession: () => chat.session, sendChat: chat.sendChat }));

const MAKE = `m_${"b".repeat(32)}`;
const siteState = (rev: number): SiteState => siteStateOf(MAKE, "f1", { title: "Shop", rev, pages: [], versions: rev ? [siteVer(rev, { kind: "build", source: "spec" })] : [] });
const canvasState = (rev: number): SiteState => ({ ...siteState(rev), versions: [siteVer(rev, { kind: "build", source: "canvas" })] });
const summary = (id: string, extra: Partial<ItemSummary> = {}): ItemSummary => ({
  id, kind: "image", title: `Item ${id}`, summary: null, tags: [], colors: [], boards: [], cover: null, playable: null, source: "savee", sourceUrl: null,
  packetType: null, assetCount: 1, typefaces: [], hasPrompt: false, commercialUse: false, origin: "library", ...extra,
});
const turn = (parts: AssistantTurn["parts"], extra: Partial<AssistantTurn> = {}): AssistantTurn =>
  ({ id: "t2", role: "assistant", status: "done", parts, model: null, provider: null, inspiration: null, error: null, ...extra });

let plan: SitePlan, rev = 0;
const puts: SitePlan[] = [];
const wrap = (ui: ReactNode) => { const qc = makeQc(); qc.setQueryData(["site", MAKE], siteState(rev)); return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>); };

beforeEach(() => {
  plan = { ...EMPTY_PLAN }; rev = 0; puts.length = 0;
  chat.session.turns = []; chat.session.busy = false; chat.session.model = "claude-opus-5-6";
  chat.sendChat.mockReset(); clearPicks("c1");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/site/plan")) { if (init?.method === "PUT") puts.push((plan = JSON.parse(String(init.body)))); return jsonRes({ plan }); }
    if (url.endsWith("/site")) return jsonRes(siteState(rev));
    if (url.startsWith("/api/fonts")) return jsonRes({ fonts: [{ itemId: "font-a", family: "Alpha Sans", url: "/media/library/a.woff2", weight: "400", style: "normal" }, { itemId: "font-b", family: "Beta Serif", url: "/media/library/b.woff2", weight: "400", style: "normal" }] });
    if (url.startsWith("/api/items?")) return jsonRes({ items: [summary("pal-1", { kind: "palette", title: "Sand", colors: ["#111111", "#EEEEEE"] })], pageInfo: { nextCursor: null, total: 1 } });
    const item = url.match(/^\/api\/items\/([^/?]+)/);
    return item ? jsonRes({ item: { id: item[1], title: `Item ${item[1]}` } }) : new Response("{}", { status: 404 });
  }));
});
afterEach(resetSiteUi);

describe("SitePlanner", () => {
  it("adds, renames (with Escape cancel & Enter save), moves by keyboard, deletes and undoes sections", async () => {
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-empty")).textContent).toBe("No sections yet.");
    for (const t of ["hero", "gallery", "footer"]) { fireEvent.click(screen.getByTestId("site-plan-add")); fireEvent.click(screen.getByTestId(`site-plan-add-${t}`)); }
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["hero", "gallery", "footer"]));

    const heroName = screen.getByTestId("site-plan-name-hero") as HTMLInputElement;
    act(() => heroName.focus());
    fireEvent.change(heroName, { target: { value: "Discard me" } });
    fireEvent.keyDown(heroName, { key: "Escape" });
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(puts.map((p) => p.sections[0]?.name)).not.toContain("Discard me");
    expect(heroName.value).toBe("Hero");
    act(() => heroName.focus());
    fireEvent.change(heroName, { target: { value: "Opening" } });
    fireEvent.keyDown(heroName, { key: "Enter" });
    await waitFor(() => expect(plan.sections[0]!.name).toBe("Opening"));

    const name = screen.getByTestId("site-plan-name-gallery") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Selected work" } });
    fireEvent.blur(name);
    await waitFor(() => expect(plan.sections[1]!.name).toBe("Selected work"));

    fireEvent.keyDown(screen.getByTestId("site-plan-move-gallery"), { key: "ArrowUp" });
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["gallery", "hero", "footer"]));
    expect(screen.getByTestId("site-plan-move-gallery").getAttribute("aria-label")).toMatch(/^Move Selected work, section 1 of 3/);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("site-plan-move-gallery")));

    fireEvent.click(screen.getByTestId("site-plan-toggle-hero"));
    fireEvent.click(screen.getByTestId("site-plan-delete-hero"));
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["gallery", "footer"]));
    expect(screen.getByTestId("site-plan-removed").textContent).toContain("Deleted Opening.");
    fireEvent.click(screen.getByTestId("site-plan-undo"));
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["gallery", "hero", "footer"]));
  });

  it("shows built-from-frames empty copy when built with no plan sections", async () => {
    wrap(<SitePlanner makeId={MAKE} state={siteState(1)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-empty")).textContent).toBe("Built from your frames. Add a section to plan it here.");
  });

  it("keeps type, notes and section actions in the details, and the handle draggable", async () => {
    plan = { ...EMPTY_PLAN, sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }] };
    const built = siteState(1);
    built.spec = { title: "Shop", lang: "en", palette: [], fontItemIds: [], mode: "static", pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<section>Hero</section>" }] }] };
    wrap(<SitePlanner makeId={MAKE} state={built} busy={false} pendingEdits={0} />);
    const toggle = await screen.findByTestId("site-plan-toggle-hero");
    const inside = ["type", "notes", "duplicate", "delete", "rebuild"].map((k) => `site-plan-${k}-hero`);
    for (const id of inside) expect(screen.queryByTestId(id)).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Hide details of Hero");
    const details = screen.getByTestId("site-plan-details-hero");
    for (const id of inside) expect(details.contains(screen.getByTestId(id))).toBe(true);
    expect(screen.getByTestId("site-plan-type-hero").getAttribute("aria-label")).toBe("Type of Hero");
    fireEvent.click(toggle);
    expect(screen.queryByTestId("site-plan-details-hero")).toBeNull();

    const handle = screen.getByTestId("site-plan-move-hero"), setData = vi.fn();
    expect(handle.getAttribute("draggable")).toBe("true");
    expect(handle.getAttribute("aria-keyshortcuts")).toBe("ArrowUp ArrowDown Delete");
    fireEvent.dragStart(handle, { dataTransfer: { setData } });
    expect(setData).toHaveBeenCalledWith("application/x-stash-site-section", "0");
  });

  it("takes tray drops and tray picks with roles, switches role, and picks palette & fonts", async () => {
    plan = { ...EMPTY_PLAN, sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }] };
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    const row = await screen.findByTestId("site-plan-section-hero");
    expect(row.getAttribute("data-item-drop")).toBe("hero");
    act(() => void row.dispatchEvent(new CustomEvent(ITEM_DROP_EVENT, { detail: [summary("img-1"), { not: "an item" }] })));
    await waitFor(() => expect(plan.sections[0]!.refs).toEqual([{ itemId: "img-1", part: null, role: "component" }]));
    expect(screen.queryByTestId("site-plan-from-picks-hero")).toBeNull();
    act(() => addPick("c1", { itemId: "img-2", role: "background" }));
    expect(screen.getByTestId("site-plan-from-picks-hero").getAttribute("aria-label")).toBe("Add 1 tray pick to Hero");
    fireEvent.click(screen.getByTestId("site-plan-from-picks-hero"));
    await waitFor(() => expect(plan.sections[0]!.refs.map((r) => `${r.itemId}:${r.role}`)).toEqual(["img-1:component", "img-2:background"]));
    fireEvent.click(await screen.findByTestId("site-plan-ref-hero-0-role"));
    await waitFor(() => expect(plan.sections[0]!.refs[0]!.role).toBe("background"));
    fireEvent.click(screen.getByTestId("site-plan-ref-hero-1-remove"));
    await waitFor(() => expect(plan.sections[0]!.refs.map((r) => r.itemId)).toEqual(["img-1"]));

    fireEvent.click(screen.getByTestId("site-plan-palette-open"));
    fireEvent.click(await screen.findByTestId("site-plan-palette-pal-1"));
    await waitFor(() => expect(plan.palette).toEqual({ itemId: "pal-1", title: "Sand", hexes: ["#111111", "#EEEEEE"] }));
    fireEvent.change(await screen.findByTestId("site-plan-font-display"), { target: { value: "font-b" } });
    await waitFor(() => expect(plan.fontItemIds).toEqual(["font-b"]));
    fireEvent.change(screen.getByTestId("site-plan-font-text"), { target: { value: "font-a" } });
    await waitFor(() => expect(plan.fontItemIds).toEqual(["font-b", "font-a"]));
  });

  it("Build sends plan through chat, reports no-version failure, succeeds on new rev, and blocks while busy", async () => {
    plan = { ...EMPTY_PLAN, sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [{ itemId: "img-1", role: "background" }] }] };
    chat.sendChat.mockImplementationOnce(async () => {
      chat.session.turns = [{ id: "t1", role: "user", text: "x", context: null }, turn([{ kind: "tool", callId: "1", name: "view_items", status: "ok", summary: "done", error: null }, { kind: "text", text: "Nope", open: false }])];
    });
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    fireEvent.click(await screen.findByTestId("site-plan-build"));
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
    expect(chat.sendChat.mock.calls[0]![0]).toEqual({ type: "canvas", canvasId: "c1" });
    expect(chat.sendChat.mock.calls[0]![1]).toContain("call view_items on img-1");
    expect(chat.sendChat.mock.calls[0]![2]).toMatchObject({ selectedNodeIds: ["f1"], picks: [{ itemId: "img-1", role: "background" }] });
    expect((await screen.findByTestId("site-plan-error")).textContent).toContain("finished without making a new version");

    let finish!: () => void;
    chat.sendChat.mockImplementationOnce(async () => {
      await new Promise<void>((done) => { finish = done; });
      rev = 1;
      chat.session.turns = [turn([{ kind: "tool", callId: "1", name: "build_site", status: "ok", summary: "done", error: null }])];
    });
    fireEvent.click(screen.getByTestId("site-plan-build"));
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(2));
    const build = screen.getByTestId("site-plan-build");
    expect(build.getAttribute("aria-busy")).toBe("true");
    expect(build.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(build);
    expect(chat.sendChat).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("site-plan-status").textContent).toContain("planning the page");
    await act(async () => finish());
    await waitFor(() => expect(build.getAttribute("aria-disabled")).not.toBe("true"));
    expect(build.hasAttribute("disabled")).toBe(false);
    expect(screen.getByTestId("site-plan-status").textContent).toBe("");
    expect(screen.queryByTestId("site-plan-error")).toBeNull();

    cleanup();
    chat.session.busy = true;
    wrap(<SitePlanner makeId={MAKE} state={siteState(1)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-status")).textContent).toContain("chat is answering");
    expect(screen.getByTestId("site-plan-build").hasAttribute("disabled")).toBe(true);
  });

  it("shows Build from plan after build and targeted-change guidance (canvas, spec-only, unknown count)", async () => {
    plan = { ...EMPTY_PLAN, sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }] };
    wrap(<SitePlanner makeId={MAKE} state={siteState(1)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-build")).textContent).toBe("Build from plan");
    cleanup();
    wrap(<SitePlanner makeId={MAKE} state={canvasState(2)} busy={false} pendingEdits={2} />);
    let guide = await screen.findByTestId("site-plan-targeted");
    expect(screen.queryByTestId("site-plan-build")).toBeNull();
    expect(guide.textContent).toContain("2 targeted changes");
    expect(guide.textContent).toContain("Replace from canvas");
    cleanup();
    wrap(<SitePlanner makeId={MAKE} state={siteState(2)} busy={false} pendingEdits={2} />);
    guide = await screen.findByTestId("site-plan-targeted");
    expect(guide.textContent).toContain("rebuild sections one at a time");
    expect(guide.textContent).not.toContain("Replace from canvas");
    cleanup();
    wrap(<SitePlanner makeId={MAKE} state={canvasState(202)} busy={false} pendingEdits={null} />);
    guide = await screen.findByTestId("site-plan-targeted");
    expect(guide.textContent).toContain("This site has targeted changes since its last build.");
    expect(guide.textContent).not.toMatch(/\d/);
  });

  it("switches site type to scroll, checks vision warnings, and keeps undo notice when list is full", async () => {
    chat.session.model = "gemini-4-neon-high";
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-mode")).getAttribute("role")).toBe("radiogroup");
    expect(screen.queryByTestId("site-plan-no-vision")).toBeNull();
    fireEvent.click(screen.getByTestId("site-plan-mode-scroll"));
    await waitFor(() => expect(puts.at(-1)?.mode).toBe("scroll"));
    expect(screen.getByTestId("site-plan-mode-scroll").getAttribute("aria-description")).toMatch(/videos follow the scroll/);
    expect(screen.getByTestId("site-plan-mode-scroll").className).toContain("max-sm:h-11");
    fireEvent.click(screen.getByTestId("site-plan-add"));
    fireEvent.click(await screen.findByTestId("site-plan-add-hero"));
    await waitFor(() => expect(puts.at(-1)?.sections).toHaveLength(1));
    fireEvent.click(screen.getByTestId("site-plan-build"));
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalled());
    expect(JSON.stringify(chat.sendChat.mock.calls[0])).toContain("This is a scroll site");

    cleanup();
    const spy = vi.spyOn(schema, "agentModelEntry").mockReturnValue({ ...schema.agentModelEntry("claude-opus-5-6"), vision: false });
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-no-vision")).textContent).toContain("cannot see images");
    spy.mockRestore();

    cleanup();
    const max = schema.SITE_SECTIONS_MAX;
    plan = { ...EMPTY_PLAN, sections: Array.from({ length: max }, (_, i) => ({ key: i ? `text-${i + 1}` : "text", type: "text" as const, name: `Text ${i + 1}`, brief: "", refs: [] })) };
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    fireEvent.click(await screen.findByTestId("site-plan-toggle-text-5"));
    fireEvent.click(screen.getByTestId("site-plan-delete-text-5"));
    await waitFor(() => expect(plan.sections).toHaveLength(max - 1));
    fireEvent.click(screen.getByTestId("site-plan-add"));
    fireEvent.click(screen.getByTestId("site-plan-add-hero"));
    await waitFor(() => expect(plan.sections).toHaveLength(max));
    fireEvent.click(screen.getByTestId("site-plan-undo"));
    expect(screen.getByTestId("site-plan-removed").textContent).toContain(`at most ${max} sections`);
    expect(plan.sections).toHaveLength(max);
  });
});

describe("runOutcome", () => {
  it("names each way a run can end", () => {
    expect(runOutcome(null, 0, 0, false).error).toBe("The agent did not answer.");
    expect(runOutcome(turn([], { status: "stopped" }), 0, 0, false).error).toMatch(/stopped/);
    expect(runOutcome(turn([], { status: "error", error: "busy" }), 0, 0, false).error).toBe("The agent could not finish: busy");
    expect(runOutcome(turn([]), 1, 2, true)).toEqual({ error: null, note: "The agent did not look at the references this time." });
    expect(runOutcome(turn([{ kind: "tool", callId: "1", name: "view_items", status: "ok", summary: "", error: null }]), 1, 2, true)).toEqual({ error: null, note: null });
  });
});
