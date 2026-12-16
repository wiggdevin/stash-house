/**
 * The canvas chat checks the site selection again at send (S2b, decision 12): a stale selection keeps the draft,
 * shows one line and sends nothing; the next send goes without it.
 */
import { createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { CHANGED_DURING_SEND, STALE_SELECTION } from "@/maker/site/recheck";
import { getSiteSelection, setSiteSelection } from "@/maker/site/selection-store";
import { renderLayer } from "./layer";
import { fixture, json, mockFetch, ndjson } from "./helpers";

const MAKE = `m_${"a".repeat(32)}`;
const state = (rev: number, frameId: string) => ({ makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev, pages: [{ path: "index", title: "Home", file: "index.html" }], versions: [], spec: null, lastExport: null });

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  setSiteSelection(null);
  vi.unstubAllGlobals();
});

function setup(rev: number, opts: { owner?: string; gate?: Promise<void> } = {}) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
  setFrameMake(doc, frameId, MAKE, "local-user");
  const f = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "POST /api/agent/chat": () => ndjson(fixture("chat-run.ndjson")),
    [`GET /api/makes/${MAKE}/site`]: async () => (await opts.gate, json(state(rev, opts.owner ?? frameId))),
  });
  setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" }, { surface: "canvas", canvasId: "main", frameId });
  renderLayer({ doc, selectedNodeIds: [frameId] });
  return Object.assign(f, { frameId });
}

async function sendText(text: string) {
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  const box = (await screen.findByTestId("agent-composer")) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
  return box;
}

describe("site selection recheck at send", () => {
  it("sends with a selection whose rev still holds", async () => {
    const f = setup(2);
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const context = await screen.findByTestId("agent-context");
    expect.soft(context.tabIndex).toBe(0);
    expect(context.textContent).toContain("h1 · Hello");
    const box = screen.getByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "make this heading shorter" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("GET", `/api/makes/${MAKE}/site`).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId("agent-send-notice")).toBeNull();
    const body = f.find("POST", "/api/agent/chat")[0]!.body as { context: { siteSelection?: unknown } };
    expect(body.context.siteSelection).toEqual({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" });
  });

  it("a fresh state owned by another frame is stale: nothing is sent", async () => {
    const f = setup(2, { owner: "another-frame" });
    const box = await sendText("make this heading shorter");
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe(STALE_SELECTION);
    expect(box.value).toBe("make this heading shorter");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
  });

  it("a new pick while the successful check is in flight: nothing is sent, the draft stays, the new pick stays", async () => {
    let open!: () => void;
    const f = setup(2, { gate: new Promise<void>((r) => (open = r)) });
    const box = await sendText("make this heading shorter");
    await waitFor(() => expect(f.find("GET", `/api/makes/${MAKE}/site`).length).toBeGreaterThanOrEqual(1));
    setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s4", tag: "p", text: "Other" }, { surface: "canvas", canvasId: "main", frameId: f.frameId });
    open();
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe(CHANGED_DURING_SEND);
    expect(box.value).toBe("make this heading shorter");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(getSiteSelection()?.stashId).toBe("s4");
  });

  it("after a rebuild: shows the stale line, keeps the draft, sends nothing; the next send goes without the selection", async () => {
    const f = setup(3);
    const box = await sendText("make this heading shorter");
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe(STALE_SELECTION);
    expect(box.value).toBe("make this heading shorter");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(getSiteSelection()).toBeNull();

    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    const body = f.find("POST", "/api/agent/chat")[0]!.body as { context: { siteSelection?: unknown } };
    expect(body.context.siteSelection ?? null).toBeNull();
    expect(screen.queryByTestId("agent-send-notice")).toBeNull();
  });
});
