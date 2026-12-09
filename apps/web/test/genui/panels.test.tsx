import { createCanvasDoc, createFrame, frameChildren, LOCAL } from "@stash/doc";
import { ChatEventSchema, type ChatEvent, type ChatRequest } from "@stash/schema";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PanelStream, panelRules } from "@/agent-server/genui";
import { applyEvent, newAssistantTurn, turnsFromMessages } from "@/agent-ui/thread";
import { GeneratedBlock, PanelAnswer, PanelCanvas } from "@/genui";
import { dispatchIntent } from "@/genui/intents";
import { chatProgram } from "@/genui/lib/chat/source";

afterEach(cleanup);
const palette = 'root = Palette("Reef", ["#FF6655", "#113344"])';
const panel = { libraryId: "chat", version: 1, source: palette };
const answer = 'root = CampaignBrief("Reef cleanup")';

describe("chat library v1", () => {
  it.each([
    'root = Html("<img>")', 'root = Palette("X", ["red"])', 'root = CampaignBrief("A", 2)',
    'root = CampaignBrief("<script>")', 'root = CampaignBrief("X")\nextra = Query("url")',
    'root = CampaignBrief(@fetch())', 'root = Palette("X", ["#111111"], "extra")',
    'root = CampaignBrief("x")\n]]>openui:scripts', 'root = Palette("X", '.padEnd(20200, " "),
  ])("rejects malformed, executable or unknown source", source => {
    expect(chatProgram(source, false)).toBeNull();
    render(<GeneratedBlock {...panel} source={source} />);
    expect(screen.queryByText("Apply to selected frame")).toBeNull();
    expect(screen.getByText("Rebuild")).toBeTruthy();
  });

  it("sends snapshots, stores one final event and replays the same panel", () => {
    let turn = newAssistantTurn("t");
    const stored: ChatEvent[] = [];
    const stream = new PanelStream("Palette", (raw, final) => {
      const event = ChatEventSchema.parse(JSON.parse(JSON.stringify(raw)));
      turn = applyEvent(turn, event);
      if (final) stored.push(event);
    }, () => { throw new Error("Unexpected rejection"); });
    stream.delta(palette.slice(0, 32));
    stream.delta(palette.slice(32));
    stream.finish("");
    expect(stored).toEqual([{ type: "panel", ...panel }]);
    expect(turn.parts).toEqual([{ kind: "panel", ...panel }]);
    const [replayed] = turnsFromMessages([{ id: "t", conversationId: "c", role: "assistant", text: "", events: stored, context: null, createdAt: "2026-12-08T00:00:00Z" }]);
    expect(replayed?.role === "assistant" && replayed.parts).toEqual(turn.parts);
  });

  it("rejects a CLI reply in the previous turn's format", () => {
    const publish = vi.fn();
    const fail = vi.fn();
    new PanelStream("CampaignBrief", publish, fail).finish(palette);
    expect(publish).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
  });

  it("routes only the user's proposal request into panel mode", () => {
    const req: ChatRequest = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: ["make a campaign"] }, message: "hi" };
    expect(panelRules(req)).toEqual([]);
    expect(panelRules({ ...req, message: "make a campaign" }).join(" ")).toContain("CampaignBriefForm(");
    expect(panelRules({ ...req, message: "Campaign brief:\nObjective: create a campaign" })).toEqual([]);
  });

  it("admits only the two host-owned intents", () => {
    const host = { doc: null, frameId: null, answer: vi.fn() };
    for (const intent of [
      { kind: "delete" }, { kind: "constructor" }, { kind: "answer", message: "send me" },
      { kind: "answer", objective: "x", audience: "y", url: "external" },
      { kind: "apply_palette", frameId: "from the model", swatches: ["#111111"] },
    ]) expect(() => dispatchIntent(intent, host)).toThrow();
    expect(host.answer).not.toHaveBeenCalled();
  });

  it("previews partial colours inertly, then applies once with the local-user origin", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const show = (source: string, live: boolean) => <PanelCanvas.Provider value={{ doc, frameId }}><GeneratedBlock {...panel} source={source} live={live} /></PanelCanvas.Provider>;
    const ui = render(show(palette.slice(0, -7), true));
    const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Apply to selected frame" });
    expect(button.disabled).toBe(true);
    ui.rerender(show(palette, false));
    const origins: unknown[] = [];
    doc.on("update", (_update, origin) => origins.push(origin));
    fireEvent.click(button);
    fireEvent.click(button);
    expect(origins).toEqual(["local-user"]);
    expect(frameChildren(doc, frameId).filter(c => c.type === "swatch")).toHaveLength(2);
    doc.destroy();
  });

  it("a re-mounted copy of the same panel applying again adds no second set of swatches (review 1z W10)", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const show = () => <PanelCanvas.Provider value={{ doc, frameId }}><GeneratedBlock {...panel} /></PanelCanvas.Provider>;
    for (let i = 0; i < 2; i++) {
      const ui = render(show()); // a fresh mount: the block's own "submitted" guard starts over
      fireEvent.click(await screen.findByRole("button", { name: "Apply to selected frame" }));
      ui.unmount();
    }
    expect(frameChildren(doc, frameId).filter(c => c.type === "swatch")).toHaveLength(2);
    doc.destroy();
  });

  it("submits only the person's typed campaign fields, once", async () => {
    const send = vi.fn();
    render(<PanelAnswer.Provider value={send}><GeneratedBlock {...panel} source={answer} /></PanelAnswer.Provider>);
    fireEvent.change(await screen.findByLabelText("Campaign objective"), { target: { value: "Invite divers" } });
    fireEvent.change(screen.getByLabelText("Audience"), { target: { value: "Residents" } });
    const submit = screen.getByText("Send brief");
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(send.mock.calls).toEqual([["Campaign brief:\nObjective: Invite divers\nAudience: Residents"]]);
  });
});
