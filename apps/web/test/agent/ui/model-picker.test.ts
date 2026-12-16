import { TRAY_SOURCE, trayLibraryId, trayVersion } from "@/genui/lib/tray/source";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyEvent, inspirationText, modelLabel, newAssistantTurn } from "@/agent-ui/thread";
import { __resetAgentStores, getSession, setModel } from "@/agent-ui/store";

afterEach(() => {
  __resetAgentStores();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("inspiration chip and model label", () => {
  it("says what the run used", () => {
    expect(inspirationText({ source: "canvas", count: 12, total: 12 })).toBe("Using 12 items on this canvas");
    expect(inspirationText({ source: "selection", count: 3, total: 3 })).toBe("Using 3 selected");
    expect(inspirationText({ source: "items", count: 1, total: 1 })).toBe("Using 1 selected");
    expect(inspirationText({ source: "board", count: 40, total: 48, boardId: "b1", boardTitle: "Typography" })).toBe("Using board Typography (48)");
    expect(inspirationText({ source: "none", count: 0, total: 0 })).toBeNull();
    expect(inspirationText(null)).toBeNull();
  });

  it("keeps the provider and the inspiration from the start event on the turn", () => {
    const t = applyEvent(newAssistantTurn("a"), {
      type: "start",
      conversationId: "c",
      runId: "r",
      model: "gpt-6.3-astra",
      provider: "gpt",
      inspiration: { source: "canvas", count: 3, total: 3 },
    });
    expect([t.model, t.provider, t.inspiration?.source]).toEqual(["gpt-6.3-astra", "gpt", "canvas"]);
    expect(modelLabel(t)).toBe("GPT-6.3 Astra");
  });

  it("shows no model on the arrival tray turn, which runs no model (slice 2F decision b)", () => {
    const started = applyEvent(newAssistantTurn("a"), { type: "start", conversationId: "c", runId: "r", model: "claude-opus-5-5", provider: "claude" });
    const t = applyEvent(started, { type: "panel", libraryId: trayLibraryId, version: trayVersion, source: TRAY_SOURCE });
    expect(modelLabel(started)).toBe("Claude Opus 5.5");
    expect(modelLabel(t)).toBeNull();
  });
});

describe("model choice per scope", () => {
  it("defaults to Opus, is stored per scope, and ignores a stored value that is not in the registry", () => {
    const canvas = { type: "canvas" as const, canvasId: "main" };
    const library = { type: "library" as const };
    expect(getSession(canvas).model).toBe("claude-opus-5-5");
    setModel(canvas, "gemini-4-neon-high");
    __resetAgentStores();
    expect(getSession(canvas).model).toBe("gemini-4-neon-high");
    expect(getSession(library).model).toBe("claude-opus-5-5");
    localStorage.setItem("stash.agent.model.library", "grok-5");
    __resetAgentStores();
    expect(getSession(library).model).toBe("claude-opus-5-5");
  });
});

it("restores a retired Sol preference as Astra", () => {
  localStorage.setItem("stash.agent.model.library", "gpt-6.2-sol");
  expect(getSession({ type: "library" }).model).toBe("gpt-6.3-astra");
});
