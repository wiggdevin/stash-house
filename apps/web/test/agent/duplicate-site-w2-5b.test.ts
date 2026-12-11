// @vitest-environment node
/**
 * W2-5b mode fences, web side: duplicate_site is offered exactly where the other canvas write tools are (open canvas
 * runs: yes; library runs and Google mode: no), is not offered to connections (fix batch 1 NIT 1), has a tool line label,
 * and a duplicate becomes the conversation's last built site (fix batch 1 WARN 3).
 * Needs no library.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatRequest } from "@stash/schema";
import { allowedTools, summarize } from "@/agent-server/runner";
import { lastMakeIdOf } from "@/agent-server/last-built";
import { UNTRUSTED_PREFIX } from "@stash/agent/tools";
import { CONNECT_TOOLS } from "@/agent-server/connect/broker";
import { TOOL_LABELS, toolSummaryText } from "@/agent-ui/thread";

const PEERS = ["set_text", "replace_image", "build_site"] as const;
const canvasChat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "x" } as ChatRequest;
const libraryChat = { scope: { type: "library" }, context: { surface: "library", itemIds: [], selectedNodeIds: [] }, message: "x" } as unknown as ChatRequest;

afterEach(() => vi.unstubAllEnvs());

describe("W2-5b: duplicate_site follows the other canvas write tools", () => {
  it("open mode canvas chat: allowed", () => {
    vi.stubEnv("STASH_AUTH_MODE", "open");
    const tools = allowedTools(canvasChat);
    for (const n of [...PEERS, "duplicate_site"]) expect(tools.has(n as never)).toBe(true);
  });

  it("open mode library chat: refused", () => {
    vi.stubEnv("STASH_AUTH_MODE", "open");
    const tools = allowedTools(libraryChat);
    for (const n of [...PEERS, "duplicate_site"]) expect(tools.has(n as never)).toBe(false);
  });

  it("Google mode canvas chat: refused", () => {
    vi.stubEnv("STASH_AUTH_MODE", "google");
    const tools = allowedTools(canvasChat);
    for (const n of [...PEERS, "duplicate_site"]) expect(tools.has(n as never)).toBe(false);
  });

  it("connections do not offer it (no selection there, so it could only refuse); the tool line has a label", () => {
    expect(CONNECT_TOOLS as readonly string[]).not.toContain("duplicate_site");
    expect(TOOL_LABELS.duplicate_site).toBe("Duplicate site");
  });

  it("build, duplicate, follow-up: the copy (the new make id) is the last built site; a failed duplicate is not", () => {
    const SRC = "m_" + "a".repeat(32), COPY = "m_" + "b".repeat(32);
    const out = (o: object) => `${UNTRUSTED_PREFIX}\n${JSON.stringify(o)}`;
    const ev = (name: string, summary: string, ok = true) => ({ role: "assistant", events: [{ type: "tool_result", name, ok, summary }] }) as never;
    const built = ev("build_site", summarize("build_site", out({ makeId: SRC, rev: 1, warnings: [] })));
    const dup = summarize("duplicate_site", out({ frameId: "f", makeId: COPY, rev: 1, sourceFrameId: "s", sourceMakeId: SRC, sourceRev: 1 }));
    expect(dup).toBe(`site copy rev 1, make ${COPY}`);
    const read = ev("read_site", summarize("read_site", out({ makeId: COPY, rev: 1, fragments: [] })));
    expect(lastMakeIdOf([built, ev("duplicate_site", dup), read])).toBe(COPY);
    expect(lastMakeIdOf([built, ev("duplicate_site", "the copy answer did not match the request", false)])).toBe(SRC);
  });

  it("the chat tool line shows the copy without its make id; the event keeps the marker (fix batch 2)", () => {
    const summary = `site copy rev 1, make m_${"b".repeat(32)}`;
    expect(toolSummaryText({ name: "duplicate_site", summary, error: null })).toBe("site copy rev 1");
  });
});
