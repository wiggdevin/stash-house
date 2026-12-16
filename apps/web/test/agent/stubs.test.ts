// @vitest-environment node
/**
 * Agent-layer scaffold (integrator): every new route checks the caller first. This file asserts only the 403, so it
 * stays green while builders replace the 501 stubs; their behaviour tests live in their own folders.
 */
import { describe, expect, it } from "vitest";
import * as chat from "@/app/api/agent/chat/route";
import * as conversations from "@/app/api/agent/conversations/route";
import * as conversation from "@/app/api/agent/conversations/[id]/route";
import * as generate from "@/app/api/generate/route";
import * as estimate from "@/app/api/generate/estimate/route";
import * as job from "@/app/api/generate/[jobId]/route";
import * as favorites from "@/app/api/favorites/route";
import * as favorite from "@/app/api/favorites/[itemId]/route";
import { agentServerConfig } from "@/agent-server/config";

// Dynamic routes gain a { params } argument once built; the caller check runs before it is read.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (req: Request, ctx?: any) => Promise<Response>;
const ROUTES: [string, string, Handler][] = [
  ["POST", "/api/agent/chat", chat.POST],
  ["GET", "/api/agent/conversations", conversations.GET],
  ["GET", "/api/agent/conversations/c_1", conversation.GET],
  ["DELETE", "/api/agent/conversations/c_1", conversation.DELETE],
  ["POST", "/api/generate", generate.POST],
  ["POST", "/api/generate/estimate", estimate.POST],
  ["GET", "/api/generate/g_1", job.GET],
  ["GET", "/api/favorites", favorites.GET],
  ["PUT", "/api/favorites/u_1", favorite.PUT],
  ["DELETE", "/api/favorites/u_1", favorite.DELETE],
];

describe("agent-layer routes", () => {
  it.each(ROUTES)("%s %s refuses a foreign host", async (method, path, handler) => {
    const params = Promise.resolve({ id: "c_1", jobId: "g_1", itemId: "u_1" });
    const res = await handler(new Request(`http://evil.example${path}`, { method, headers: { host: "evil.example" } }), { params });
    expect(res.status).toBe(403);
  });

  it("tests run with the mock provider", () => {
    expect(agentServerConfig().provider).toBe("mock");
  });

  it("refuses an unknown provider and treats blank or zero numbers as unset (audit 2026-12-08)", () => {
    expect(() => agentServerConfig({ STASH_GEN_PROVIDER: "mok" })).toThrow(/STASH_GEN_PROVIDER/);
    const c = agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_GEN_DAILY_CAP: "", STASH_AGENT_TIMEOUT_MS: "0" });
    expect(c.dailyCap).toBe(20);
    expect(c.runTimeoutMs).toBe(1_800_000);
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_GEN_DAILY_CAP: "0" }).dailyCap).toBe(0);
  });
});
