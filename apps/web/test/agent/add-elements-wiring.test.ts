// @vitest-environment node
/**
 * add_elements (batch draw, 2026-12-15), web side: the chat runner offers it where it offers add_shape (open canvas
 * chats: yes; library chats and Google mode: no), Connect pairings list it next to add_shape, and the thread names it.
 * Needs no library.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatRequest } from "@stash/schema";
import { allowedTools } from "@/agent-server/runner";
import { CONNECT_TOOLS } from "@/agent-server/connect/broker";
import { TOOL_LABELS } from "@/agent-ui/thread";

const canvasChat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "x" } as ChatRequest;
const libraryChat = { scope: { type: "library" }, context: { surface: "library", itemIds: [], selectedNodeIds: [] }, message: "x" } as unknown as ChatRequest;
const both = ["add_shape", "add_elements"] as const;

afterEach(() => vi.unstubAllEnvs());

describe("add_elements follows add_shape", () => {
  it("open mode canvas chat: allowed", () => {
    vi.stubEnv("STASH_AUTH_MODE", "open");
    for (const n of both) expect(allowedTools(canvasChat).has(n)).toBe(true);
  });

  it("library chat and Google mode: refused", () => {
    vi.stubEnv("STASH_AUTH_MODE", "open");
    for (const n of both) expect(allowedTools(libraryChat).has(n)).toBe(false);
    vi.stubEnv("STASH_AUTH_MODE", "google");
    for (const n of both) expect(allowedTools(canvasChat).has(n)).toBe(false);
  });

  it("Connect pairings: offered; the thread shows a label", () => {
    for (const n of both) expect(CONNECT_TOOLS as readonly string[]).toContain(n);
    expect(TOOL_LABELS.add_elements).toBe("Draw elements");
  });
});
