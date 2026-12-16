/** Site plan panel (Maker-D): sections list (add, rename, keyboard move, delete with undo), references (tray drop, tray
 * picks with roles), palette and fonts, and Build through the canvas chat with plain-word outcomes. */
import * as schema from "@stash/schema";
import type { ItemSummary, SitePlan, SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantTurn } from "@/agent-ui/thread";
import { addPick, clearPicks } from "@/maker/picks";
import { ITEM_DROP_EVENT } from "@/maker/site/item-drop";
import { runOutcome, SitePlanner } from "@/maker/site/SitePlanner";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-5" },
  sendChat: vi.fn(),
}));
vi.mock("@/agent-ui/store", () => ({ useChatSession: () => chat.session, getSession: () => chat.session, sendChat: chat.sendChat }));

const MAKE = `m_${"b".repeat(32)}`;
const version = (rev: number): SiteVersion => ({ rev, kind: "build", createdAt: new Date().toISOString(), note: "Built 1 page", pages: [{ path: "index", title: "Home", file: "index.html" }], bytes: 10, fromRev: null, warnings: [], source: "spec" });
const siteState = (rev: number): SiteState => ({ makeId: MAKE, title: "Shop", canvasId: "c1", frameId: "f1", rev, pages: [], versions: rev ? [version(rev)] : [], spec: null, lastExport: null });
/** A site built from canvas frames once: the editor and the frame bar offer Replace from canvas. */
const canvasState = (rev: number): SiteState => ({ ...siteState(rev), versions: [{ ...version(rev), source: "canvas" }] });
const summary = (id: string, extra: Partial<ItemSummary> = {}): ItemSummary => ({
  id, kind: "image", title: `Item ${id}`, summary: null, tags: [], colors: [], boards: [], cover: null, playable: null, source: "savee", sourceUrl: null,
  packetType: null, assetCount: 1, typefaces: [], hasPrompt: false, commercialUse: false, origin: "library", ...extra,
});

let plan: SitePlan;
let rev = 0;
const puts: SitePlan[] = [];
function mockFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/site/plan")) {
        if (init?.method === "PUT") {
          plan = JSON.parse(String(init.body));
          puts.push(plan);
        }
        return json({ plan });
      }
      if (url.endsWith("/site")) return json(siteState(rev));
      if (url.startsWith("/api/fonts")) return json({ fonts: [{ itemId: "font-a", family: "Alpha Sans", url: "/media/library/a.woff2", weight: "400", style: "normal" }, { itemId: "font-b", family: "Beta Serif", url: "/media/library/b.woff2", weight: "400", style: "normal" }] });
      if (url.startsWith("/api/items?")) return json({ items: [summary("pal-1", { kind: "palette", title: "Sand", colors: ["#111111", "#EEEEEE"] })], pageInfo: { nextCursor: null, total: 1 } });
      const item = url.match(/^\/api\/items\/([^/?]+)/);
      if (item) return json({ item: { id: item[1], title: `Item ${item[1]}` } });
      return new Response("{}", { status: 404 });
    }),
  );
}

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["site", MAKE], siteState(rev));
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

const turn = (parts: AssistantTurn["parts"], extra: Partial<AssistantTurn> = {}): AssistantTurn => ({ id: "t2", role: "assistant", status: "done", parts, model: null, provider: null, inspiration: null, error: null, ...extra });

beforeEach(() => {
  plan = { sections: [], palette: null, fontItemIds: [], mode: "static" };
  rev = 0;
  puts.length = 0;
  chat.session.turns = [];
  chat.session.busy = false;
  chat.session.model = "claude-opus-5-5";
  chat.sendChat.mockReset();
  clearPicks("c1");
  mockFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SitePlanner", () => {
  it("adds, renames, moves by keyboard, deletes and undoes sections, saving each change", async () => {
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    await screen.findByTestId("site-plan-empty");
    for (const t of ["hero", "gallery", "footer"]) {
      fireEvent.click(screen.getByTestId("site-plan-add"));
      fireEvent.click(screen.getByTestId(`site-plan-add-${t}`));
    }
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["hero", "gallery", "footer"]));

    const name = screen.getByTestId("site-plan-name-gallery") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Selected work" } });
    fireEvent.blur(name);
    await waitFor(() => expect(plan.sections[1]!.name).toBe("Selected work"));

    fireEvent.keyDown(screen.getByTestId("site-plan-move-gallery"), { key: "ArrowUp" });
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["gallery", "hero", "footer"]));
    expect(screen.getByTestId("site-plan-move-gallery").getAttribute("aria-label")).toMatch(/^Move Selected work, section 1 of 3/);

    fireEvent.click(screen.getByTestId("site-plan-toggle-hero"));
    fireEvent.click(screen.getByTestId("site-plan-delete-hero"));
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["gallery", "footer"]));
    expect(screen.getByTestId("site-plan-removed").textContent).toContain("Deleted Hero.");
    fireEvent.click(screen.getByTestId("site-plan-undo"));
    await waitFor(() => expect(plan.sections.map((s) => s.key)).toEqual(["gallery", "hero", "footer"]));
  });

  it("takes tray drops and tray picks with their roles, and switches a role", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    const row = await screen.findByTestId("site-plan-section-hero");
    expect(row.getAttribute("data-item-drop")).toBe("hero");
    act(() => void row.dispatchEvent(new CustomEvent(ITEM_DROP_EVENT, { detail: [summary("img-1"), { not: "an item" }] })));
    await waitFor(() => expect(plan.sections[0]!.refs).toEqual([{ itemId: "img-1", part: null, role: "component" }]));

    act(() => addPick("c1", { itemId: "img-2", role: "background" }));
    fireEvent.click(screen.getByTestId("site-plan-from-picks-hero"));
    await waitFor(() => expect(plan.sections[0]!.refs.map((r) => `${r.itemId}:${r.role}`)).toEqual(["img-1:component", "img-2:background"]));

    fireEvent.click(await screen.findByTestId("site-plan-ref-hero-0-role"));
    await waitFor(() => expect(plan.sections[0]!.refs[0]!.role).toBe("background"));
    fireEvent.click(screen.getByTestId("site-plan-ref-hero-1-remove"));
    await waitFor(() => expect(plan.sections[0]!.refs.map((r) => r.itemId)).toEqual(["img-1"]));
  });

  it("picks a palette and fonts", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    fireEvent.click(await screen.findByTestId("site-plan-palette-open"));
    fireEvent.click(await screen.findByTestId("site-plan-palette-pal-1"));
    await waitFor(() => expect(plan.palette).toEqual({ itemId: "pal-1", title: "Sand", hexes: ["#111111", "#EEEEEE"] }));
    fireEvent.change(await screen.findByTestId("site-plan-font-display"), { target: { value: "font-b" } });
    await waitFor(() => expect(plan.fontItemIds).toEqual(["font-b"]));
    fireEvent.change(screen.getByTestId("site-plan-font-text"), { target: { value: "font-a" } });
    await waitFor(() => expect(plan.fontItemIds).toEqual(["font-b", "font-a"]));
  });

  it("Build sends the plan through the canvas chat and reports a run that made no version", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [{ itemId: "img-1", role: "background" }] }], palette: null, fontItemIds: [], mode: "static" };
    chat.sendChat.mockImplementation(async () => {
      chat.session.turns = [{ id: "t1", role: "user", text: "x", context: null }, turn([{ kind: "tool", callId: "1", name: "view_items", status: "ok", summary: "done", error: null }, { kind: "text", text: "Nope", open: false }])];
    });
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    fireEvent.click(await screen.findByTestId("site-plan-build"));
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
    const [scope, message, context] = chat.sendChat.mock.calls[0]!;
    expect(scope).toEqual({ type: "canvas", canvasId: "c1" });
    expect(message).toContain("call view_items on img-1");
    expect(context).toMatchObject({ selectedNodeIds: ["f1"], picks: [{ itemId: "img-1", role: "background" }] });
    expect((await screen.findByTestId("site-plan-error")).textContent).toContain("finished without making a new version");
  });

  it("Build succeeds when the site has a new version, and refuses while the chat is busy", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
    chat.sendChat.mockImplementation(async () => {
      rev = 1;
      chat.session.turns = [turn([{ kind: "tool", callId: "1", name: "build_site", status: "ok", summary: "done", error: null }])];
    });
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    fireEvent.click(await screen.findByTestId("site-plan-build"));
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("site-plan-build").hasAttribute("disabled")).toBe(false));
    expect(screen.queryByTestId("site-plan-error")).toBeNull();

    cleanup();
    chat.session.busy = true;
    wrap(<SitePlanner makeId={MAKE} state={siteState(1)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-status")).textContent).toContain("chat is answering");
    expect(screen.getByTestId("site-plan-build").hasAttribute("disabled")).toBe(true);
  });

  it("fix-W7: after a build the plan button says Build from plan; after targeted changes it is replaced by guidance the server will not refuse", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
    wrap(<SitePlanner makeId={MAKE} state={siteState(1)} busy={false} pendingEdits={0} />);
    expect((await screen.findByTestId("site-plan-build")).textContent).toBe("Build from plan");
    cleanup();
    wrap(<SitePlanner makeId={MAKE} state={canvasState(2)} busy={false} pendingEdits={2} />);
    const guide = await screen.findByTestId("site-plan-targeted");
    expect(screen.queryByTestId("site-plan-build")).toBeNull();
    expect(guide.textContent).toContain("2 targeted changes");
    expect(guide.textContent).toContain("rebuild");
    expect(guide.textContent).toContain("Replace from canvas");
    expect(chat.sendChat).not.toHaveBeenCalled();
  });

  it("fix-N3: the guidance names Replace from canvas only where that action exists", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
    wrap(<SitePlanner makeId={MAKE} state={canvasState(2)} busy={false} pendingEdits={2} />);
    expect((await screen.findByTestId("site-plan-targeted")).textContent).toContain("Replace from canvas");
    cleanup();
    // Built from the agent's description only: no Replace from canvas anywhere, so the guidance is the section rebuild alone.
    wrap(<SitePlanner makeId={MAKE} state={siteState(2)} busy={false} pendingEdits={2} />);
    const guide = await screen.findByTestId("site-plan-targeted");
    expect(guide.textContent).toContain("rebuild sections one at a time");
    expect(guide.textContent).not.toContain("Replace from canvas");
    expect(guide.textContent).not.toContain("frames");
  });

  it("fix-R1: an unknown count shows the guidance without a number and no plan build", async () => {
    plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
    wrap(<SitePlanner makeId={MAKE} state={canvasState(202)} busy={false} pendingEdits={null} />);
    const guide = await screen.findByTestId("site-plan-targeted");
    expect(screen.queryByTestId("site-plan-build")).toBeNull();
    expect(guide.textContent).toContain("This site has targeted changes since its last build.");
    expect(guide.textContent).not.toMatch(/\d/);
  });

  it("switches the site type, saves it and sends the scroll rules with Build", async () => {
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    const group = await screen.findByTestId("site-plan-mode");
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect(screen.getByTestId("site-plan-mode-static").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("site-plan-mode-scroll"));
    await waitFor(() => expect(puts.at(-1)?.mode).toBe("scroll"));
    expect(screen.getByTestId("site-plan-mode-scroll").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("site-plan-mode-hint").textContent).toMatch(/videos follow the scroll/);
    expect(screen.getByTestId("site-plan-mode-scroll").className).toContain("max-sm:h-11"); // 44px touch target on phones
    fireEvent.click(screen.getByTestId("site-plan-add"));
    fireEvent.click(await screen.findByTestId("site-plan-add-hero"));
    await waitFor(() => expect(puts.at(-1)?.sections).toHaveLength(1));
    fireEvent.click(screen.getByTestId("site-plan-build"));
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalled());
    expect(JSON.stringify(chat.sendChat.mock.calls[0])).toContain("This is a scroll site");
  });

  it("offers Gemini its image tools without a text-only warning", async () => {
    chat.session.model = "gemini-4-neon-high";
    wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
    await screen.findByTestId("site-plan-empty");
    expect(screen.queryByTestId("site-plan-no-vision")).toBeNull();
  });

  it("warns when a text-only model is configured", async () => {
    const entry = schema.agentModelEntry("claude-opus-5-5");
    const spy = vi.spyOn(schema, "agentModelEntry").mockReturnValue({ ...entry, vision: false });
    try {
      wrap(<SitePlanner makeId={MAKE} state={siteState(0)} busy={false} pendingEdits={0} />);
      expect((await screen.findByTestId("site-plan-no-vision")).textContent).toContain("cannot see images");
    } finally {
      spy.mockRestore();
    }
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

describe("Undo when the list is full (audit 2026-12-15, review WARN 8)", () => {
  it("keeps the notice and names the 24-section limit instead of vanishing", async () => {
    const max = schema.SITE_SECTIONS_MAX;
    plan = { sections: Array.from({ length: max }, (_, i) => ({ key: i ? `text-${i + 1}` : "text", type: "text" as const, name: `Text ${i + 1}`, brief: "", refs: [] })), palette: null, fontItemIds: [], mode: "static" };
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
