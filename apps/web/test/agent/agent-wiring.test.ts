// @vitest-environment node
import { UNTRUSTED_PREFIX } from "@stash/agent/tools";
import type { ChatRequest } from "@stash/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentServerConfig } from "@/agent-server/config";
import { CONNECT_TOOLS } from "@/agent-server/connect/broker";
import { lastMakeIdOf } from "@/agent-server/last-built";
import { allowedTools, summarize } from "@/agent-server/runner";
import { TOOL_LABELS, toolSummaryText } from "@/agent-ui/thread";
import * as chat from "@/app/api/agent/chat/route";
import * as conversation from "@/app/api/agent/conversations/[id]/route";
import * as conversations from "@/app/api/agent/conversations/route";
import * as favorite from "@/app/api/favorites/[itemId]/route";
import * as favorites from "@/app/api/favorites/route";
import * as job from "@/app/api/generate/[jobId]/route";
import * as estimate from "@/app/api/generate/estimate/route";
import * as generate from "@/app/api/generate/route";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (req: Request, ctx?: any) => Promise<Response>;
const ROUTES: [string, string, Handler][] = [
  ["POST", "/api/agent/chat", chat.POST], ["GET", "/api/agent/conversations", conversations.GET],
  ["GET", "/api/agent/conversations/c_1", conversation.GET], ["DELETE", "/api/agent/conversations/c_1", conversation.DELETE],
  ["POST", "/api/generate", generate.POST], ["POST", "/api/generate/estimate", estimate.POST], ["GET", "/api/generate/g_1", job.GET],
  ["GET", "/api/favorites", favorites.GET], ["PUT", "/api/favorites/u_1", favorite.PUT], ["DELETE", "/api/favorites/u_1", favorite.DELETE],
];
const canvasChat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "x" } as ChatRequest;
const libraryChat = { scope: { type: "library" }, context: { surface: "library", itemIds: [], selectedNodeIds: [] }, message: "x" } as unknown as ChatRequest;
const WRITE_TOOLS = ["set_style", "set_text", "replace_image", "build_site", "duplicate_site", "add_shape", "add_elements"] as const;

afterEach(() => vi.unstubAllEnvs());

describe("agent-layer routes and config", () => {
  it.each(ROUTES)("%s %s refuses a foreign host", async (method, path, handler) => {
    const params = Promise.resolve({ id: "c_1", jobId: "g_1", itemId: "u_1" });
    const res = await handler(new Request(`http://evil.example${path}`, { method, headers: { host: "evil.example" } }), { params });
    expect(res.status).toBe(403);
  });

  it("uses mock provider in tests, refuses unknown provider, treats blank/zero as unset", () => {
    expect(agentServerConfig().provider).toBe("mock");
    expect(() => agentServerConfig({ STASH_GEN_PROVIDER: "mok" })).toThrow(/STASH_GEN_PROVIDER/);
    const c = agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_GEN_DAILY_CAP: "", STASH_AGENT_TIMEOUT_MS: "0" });
    expect(c.dailyCap).toBe(20);
    expect(c.runTimeoutMs).toBe(1_800_000);
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_GEN_DAILY_CAP: "0" }).dailyCap).toBe(0);
  });
});

describe("canvas write tool wiring (duplicate_site, set_text, replace_image, add_elements)", () => {
  it.each([
    ["open", canvasChat, true],
    ["open", libraryChat, false],
    ["google", canvasChat, false],
  ] as const)("auth=%s scope=%j -> allowed=%s", (mode, req, want) => {
    vi.stubEnv("STASH_AUTH_MODE", mode);
    const tools = allowedTools(req);
    for (const n of WRITE_TOOLS) expect(tools.has(n)).toBe(want);
  });

  it("Connect tool list and UI labels match", () => {
    for (const n of ["set_style", "set_text", "replace_image", "add_shape", "add_elements"]) expect(CONNECT_TOOLS as readonly string[]).toContain(n);
    expect(CONNECT_TOOLS as readonly string[]).not.toContain("duplicate_site");
    expect(TOOL_LABELS.duplicate_site).toBe("Duplicate site");
    expect(TOOL_LABELS.add_elements).toBe("Draw elements");
  });

  it("duplicate_site becomes last built site only on success and hides make id in toolSummaryText", () => {
    const SRC = "m_" + "a".repeat(32), COPY = "m_" + "b".repeat(32);
    const out = (o: object) => `${UNTRUSTED_PREFIX}\n${JSON.stringify(o)}`;
    const ev = (name: string, summary: string, ok = true) => ({ role: "assistant", events: [{ type: "tool_result", name, ok, summary }] }) as never;
    const built = ev("build_site", summarize("build_site", out({ makeId: SRC, rev: 1, warnings: [] })));
    const dup = summarize("duplicate_site", out({ frameId: "f", makeId: COPY, rev: 1, sourceFrameId: "s", sourceMakeId: SRC, sourceRev: 1 }));
    expect(dup).toBe(`site copy rev 1, make ${COPY}`);
    const read = ev("read_site", summarize("read_site", out({ makeId: COPY, rev: 1, fragments: [] })));
    expect(lastMakeIdOf([built, ev("duplicate_site", dup), read])).toBe(COPY);
    expect(lastMakeIdOf([built, ev("duplicate_site", "the copy answer did not match the request", false)])).toBe(SRC);
    expect(toolSummaryText({ name: "duplicate_site", summary: dup, error: null })).toBe("site copy rev 1");
  });
});
