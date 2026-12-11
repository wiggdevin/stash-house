// @vitest-environment node
/**
 * W2-5a mode fences, web side: the chat runner's allowed list and the connection broker's tool list offer set_text and
 * replace_image exactly where they offer set_style (open canvas runs and connections: yes; library runs and Google
 * mode: no). Needs no library.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatRequest } from "@stash/schema";
import { allowedTools } from "@/agent-server/runner";
import { CONNECT_TOOLS } from "@/agent-server/connect/broker";

const NEW = ["set_text", "replace_image"] as const;
const canvasChat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "x" } as ChatRequest;
const libraryChat = { scope: { type: "library" }, context: { surface: "library", itemIds: [], selectedNodeIds: [] }, message: "x" } as unknown as ChatRequest;

afterEach(() => vi.unstubAllEnvs());

describe("W2-5a: set_text and replace_image follow set_style", () => {
  it("open mode canvas chat: allowed", () => {
    vi.stubEnv("STASH_AUTH_MODE", "open");
    const tools = allowedTools(canvasChat);
    for (const n of ["set_style", ...NEW]) expect(tools.has(n as never)).toBe(true);
  });

  it("open mode library chat: refused", () => {
    vi.stubEnv("STASH_AUTH_MODE", "open");
    const tools = allowedTools(libraryChat);
    for (const n of ["set_style", ...NEW]) expect(tools.has(n as never)).toBe(false);
  });

  it("Google mode canvas chat: refused", () => {
    vi.stubEnv("STASH_AUTH_MODE", "google");
    const tools = allowedTools(canvasChat);
    for (const n of ["set_style", ...NEW]) expect(tools.has(n as never)).toBe(false);
  });

  it("personal and remote connections: offered, like set_style", () => {
    for (const n of ["set_style", ...NEW]) expect(CONNECT_TOOLS as readonly string[]).toContain(n);
  });
});
