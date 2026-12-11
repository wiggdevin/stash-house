/**
 * W1-D: the chip's frame scope is additive. Chat records stored before it still parse, and a record that carries the
 * new `scope` still parses on a schema without it (zod objects drop unknown keys), so an older release reads it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentInspirationSchema, ChatEventSchema, ChatMessageSchema, readStoredEvents } from "../src";

const fixture = JSON.parse(readFileSync(join(__dirname, "fixtures", "chat-before-frame-scope.json"), "utf8")) as {
  messages: unknown[];
  startEvents: unknown[];
};

describe("chat records from before the frame scope", () => {
  it("still parse: messages, their stored events and start events", () => {
    for (const m of fixture.messages) {
      const parsed = ChatMessageSchema.parse(m);
      expect(readStoredEvents(parsed.events)).toEqual(parsed.events);
    }
    for (const e of fixture.startEvents) expect(ChatEventSchema.parse(e)).toEqual(e);
    const start = ChatMessageSchema.parse(fixture.messages[1]).events[0] as { inspiration?: unknown };
    expect(start.inspiration).toEqual({ source: "canvas", count: 35, total: 51 });
  });

  it("a chip with a frame scope parses, and an inspiration without one is unchanged", () => {
    const withScope = {
      source: "selection",
      count: 1,
      total: 1,
      scope: { frames: [{ id: "f1", name: "Storyboard", makeType: "storyboard", layers: 3 }], frameCount: 1, via: "selected", others: 0 },
    };
    const parsed = AgentInspirationSchema.parse(withScope);
    // On a schema without `scope` the key is dropped and the rest is kept: an older release still reads the event.
    expect(parsed.source).toBe("selection");
    expect(AgentInspirationSchema.parse({ source: "canvas", count: 3, total: 3 })).toEqual({ source: "canvas", count: 3, total: 3 });
    expect(ChatEventSchema.safeParse({ type: "start", conversationId: "c", runId: "r", model: "claude-opus-5-5", inspiration: withScope }).success).toBe(true);
  });

  it("keeps the frame scope on this release and caps it", () => {
    const scope = { frames: [{ id: "f1", name: "Storyboard", makeType: "storyboard", layers: 3 }], frameCount: 1, via: "selected", others: 2 };
    expect(AgentInspirationSchema.parse({ source: "selection", count: 1, total: 1, scope }).scope).toEqual(scope);
    const many = { ...scope, frames: Array.from({ length: 9 }, (_, i) => ({ id: `f${i}`, name: "F", makeType: "board", layers: 0 })) };
    expect(AgentInspirationSchema.safeParse({ source: "none", count: 0, total: 0, scope: many }).success).toBe(false);
    expect(AgentInspirationSchema.safeParse({ source: "none", count: 0, total: 0, scope: { ...scope, frames: [{ ...scope.frames[0], name: "x".repeat(201) }] } }).success).toBe(false);
  });

  it("keeps `inside` for a child scope (fix batch 1, WARN 4); a scope without it still parses", () => {
    const child = { frames: [{ id: "f1", name: "Ad", makeType: "ad", layers: 3 }], frameCount: 1, via: "child", others: 1, inside: 1 };
    expect(AgentInspirationSchema.parse({ source: "selection", count: 1, total: 1, scope: child }).scope).toEqual(child);
    const { inside: _inside, ...older } = child;
    expect(AgentInspirationSchema.parse({ source: "selection", count: 1, total: 1, scope: older }).scope).toEqual(older);
  });
});
