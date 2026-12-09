/** Start in the frame (S2a, audit B3): the target is a snapshot taken at submit, sent through the one canvas chat. */
import type { AgentContext } from "@stash/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, getSession } from "@/agent-ui/store";
import { frameStart, registerCanvasChat, startContext, startInFrame, startOutcome } from "@/maker/site/start";

const live: AgentContext = {
  surface: "canvas",
  selectedNodeIds: ["frame-b", "text-1"],
  itemIds: ["item-1"],
  viewport: { x: 10, y: 20, zoom: 0.5 },
  visible: { x: -100, y: -50, width: 800, height: 600 },
  siteSelection: { makeId: `m_${"c".repeat(32)}`, rev: 2, page: "index", stashId: "s1", tag: "h1", text: "Hi" },
} as AgentContext;

function holdChat() {
  const bodies: { message: string; context: AgentContext }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/agent/chat")) bodies.push(JSON.parse(String(init!.body)));
      return new Promise<Response>(() => {}); // the run stays open: the session is busy
    }),
  );
  return bodies;
}

afterEach(() => {
  __resetAgentStores();
  vi.unstubAllGlobals();
});

describe("start in the frame", () => {
  it("narrows the live context to the one frame and drops other selections", () => {
    const ctx = startContext(live, "frame-a");
    expect(ctx.selectedNodeIds).toEqual(["frame-a"]);
    expect(ctx.itemIds).toEqual([]);
    expect(ctx.siteSelection).toBeUndefined();
    expect(ctx.viewport).toEqual(live.viewport);
    expect(ctx.visible).toEqual(live.visible);
  });

  it("sends the person's own words with the frame taken at submit, whatever is selected later", () => {
    const bodies = holdChat();
    let current = live;
    const off = registerCanvasChat("c1", () => current);
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", text: "  A one-page site for a spring drop  " })).toBe("sent");
    current = { ...live, selectedNodeIds: ["frame-b"] }; // the person clicks another frame while the run goes on
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.message).toBe("A one-page site for a spring drop");
    expect(bodies[0]!.context.selectedNodeIds).toEqual(["frame-a"]);
    expect(bodies[0]!.context.siteSelection).toBeUndefined();
    const turns = getSession({ type: "canvas", canvasId: "c1" }).turns;
    expect(turns[0]).toMatchObject({ role: "user", text: "A one-page site for a spring drop" });
    expect(frameStart("c1", "frame-a")?.turnId).toBe(turns[1]!.id);
    expect(frameStart("c1", "frame-b")).toBeNull();
    off();
  });

  it("carries the start target snapshot: the frame and its make at send, a rev-0 draft or none (review B1, B3)", () => {
    const bodies = holdChat();
    const off = registerCanvasChat("c1", () => live);
    const draft = `m_${"d".repeat(32)}`;
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", makeId: draft, text: "a site" })).toBe("sent");
    expect(bodies[0]!.context.siteStart).toEqual({ frameId: "frame-a", makeId: draft });
    expect(frameStart("c1", "frame-a")?.makeId).toBe(draft);
    expect(startContext(live, "frame-b").siteStart).toEqual({ frameId: "frame-b", makeId: null });
    off();
  });

  it("does not queue a second message while the chat is answering, and needs the canvas chat", () => {
    const bodies = holdChat();
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", text: "x" })).toBe("no-chat");
    const off = registerCanvasChat("c1", () => live);
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", text: "  " })).toBe("empty");
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", text: "first" })).toBe("sent");
    expect(startInFrame({ canvasId: "c1", frameId: "frame-b", text: "second" })).toBe("busy");
    expect(bodies).toHaveLength(1);
    expect(frameStart("c1", "frame-b")).toBeNull();
    off();
  });

  it("a refused start names the refusal once, with one full stop", () => {
    const turn = { id: "t1", role: "assistant", status: "done", parts: [{ kind: "tool", name: "build_site", status: "error", error: "The frame changed. Nothing was built." }] } as never;
    const out = startOutcome(turn, { turnId: "t1", text: "a site", makeId: null }, { makeId: null }, null);
    expect(out).toMatchObject({ kind: "problem", text: "The site was not built: The frame changed. Nothing was built." });
  });
});
