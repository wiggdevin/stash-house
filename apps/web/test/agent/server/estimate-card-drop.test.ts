/**
 * Estimate cards from POST /api/generate/estimate during a chat run.
 * 1) Two different estimates that land before the second tool call reaches the runner both show a card.
 * 2) An estimate that names a run that is not live fails with an error saying no card was shown.
 */
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { POST as estimatePost } from "@/app/api/generate/estimate/route";
import { estimateForRequest } from "@/agent-server/jobs";
import { runChat } from "@/agent-server/runner";

const cleanups: (() => Promise<void> | void)[] = [];
const savedEnv = { ...process.env };

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

async function startEstimateServer() {
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const webReq = new Request(`http://127.0.0.1:${(srv.address() as { port: number }).port}${req.url}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: req.method === "POST" ? body : undefined,
    });
    const out = req.url === "/api/generate/estimate" ? await estimatePost(webReq) : new Response("not found", { status: 404 });
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
  return `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
}

describe("estimate cards from the estimate route", () => {
  it("keeps both estimate cards when two calls hit /api/generate/estimate while only call 1 is in openEstimates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "estimate-card-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.STASH_AUTH_MODE = "open";
    process.env.STASH_GEN_PROVIDER = "mock";
    process.env.STASH_DB = join(dir, "stash.db");
    process.env.STASH_CANVAS_DB = join(dir, "canvas.db");
    process.env.STASH_STORE_MEDIA = join(dir, "store");

    const fakeClaude = join(dir, "fake-claude.mjs");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const mcpJson = JSON.parse(args[args.indexOf("--mcp-config") + 1]);
const env = mcpJson.mcpServers.stash.env;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "system", subtype: "init", session_id: "sess-1", tools: ["mcp__stash__estimate_generation"], mcp_servers: [{ name: "stash", status: "connected" }] });
// Emit tool_use for call 1 so openEstimates = ["c1"]
emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "c1", name: "mcp__stash__estimate_generation", input: { mode: "generate", prompt: "First concept" } }] } });
await new Promise((r) => setTimeout(r, 40));
const postEst = (prompt) => fetch(env.STASH_API + "/generate/estimate", {
  method: "POST",
  headers: { "content-type": "application/json", "x-stash-agent-run": env.STASH_AGENT_RUN },
  body: JSON.stringify({ mode: "generate", prompt, sources: [] }),
}).then((r) => r.json());
// Both estimates land before call 2's tool_use reaches the runner stream
const r1 = await postEst("First concept");
const r2 = await postEst("Second concept");
emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "c2", name: "mcp__stash__estimate_generation", input: { mode: "generate", prompt: "Second concept" } }] } });
emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: JSON.stringify(r1) }] } });
emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c2", content: JSON.stringify(r2) }] } });
emit({ type: "result", subtype: "success", result: "Click Run on both cards." });
`,
      { mode: 0o755 },
    );
    process.env.STASH_CLAUDE_BIN = fakeClaude;
    const apiBase = await startEstimateServer();

    const events: ChatEvent[] = [];
    const ac = new AbortController();
    for await (const e of runChat(
      fixtureScope(),
      { scope: { type: "library" }, message: "Generate two options", context: { surface: "library", selectedNodeIds: [], itemIds: [] } },
      { apiBase, signal: ac.signal },
    )) {
      events.push(e);
    }

    const estimates = events.filter((e): e is Extract<ChatEvent, { type: "estimate" }> => e.type === "estimate");
    // Both calls succeeded with distinct approvalKeys; both cards must reach the chat stream.
    expect(estimates).toHaveLength(2);
    // Fixback D item 7: the second, keyed card has no free call id; it must not borrow c1, or both cards share one
    // reference key (estimate:<message>:c1) and one number.
    expect(estimates.map((e) => e.callId)).toEqual(["c1", ""]);

    const { agentStore, settleJobs } = await import("@/agent-server/state");
    const { conversationRefMap } = await import("@/agent-server/refs");
    const { runBody } = await import("@/agent-ui/run-body");
    const { POST: generatePost } = await import("@/app/api/generate/route");
    const conversationId = (events[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    const refs = () => conversationRefMap(fixtureScope(), agentStore(fixtureScope()).listMessages(conversationId)).filter((r) => r.kind === "result");
    const before = refs();
    expect(before).toHaveLength(2);
    expect(new Set(before.map((r) => r.n)).size).toBe(2);

    // the user clicks Run on both cards: each made item keeps its own number.
    for (const e of estimates) {
      const res = await generatePost(new Request(`${apiBase}/api/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(runBody(e.request!, e.estimate)) }));
      expect(res.status).toBe(202);
    }
    await settleJobs();
    const after = refs();
    expect(after).toHaveLength(2);
    expect(after.every((r) => r.status === "ready" && !!r.itemId)).toBe(true);
    expect(new Set(after.map((r) => r.itemId)).size).toBe(2);
    expect(new Set(after.map((r) => r.n)).size).toBe(2);
  });

  it("refuses a loose estimate carrying a non-live x-stash-agent-run instead of silently skipping card emission", async () => {
    const dir = mkdtempSync(join(tmpdir(), "estimate-card-stale-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.STASH_AUTH_MODE = "open";
    process.env.STASH_GEN_PROVIDER = "mock";
    process.env.STASH_DB = join(dir, "stash.db");
    process.env.STASH_CANVAS_DB = join(dir, "canvas.db");
    process.env.STASH_STORE_MEDIA = join(dir, "store");

    const staleRunId = "r_0123456789abcdef0123456789abcdef";
    // A frame estimate was already refused for a run that is not live; a loose estimate must be refused too.
    // Otherwise the agent gets a price while no card reaches the chat.
    await expect(
      estimateForRequest(fixtureScope(), { mode: "generate", prompt: "Loose hero visual", sources: [] }, staleRunId),
    ).rejects.toThrow(/not live: no estimate card was shown/);
  });

  it("a run that closes during the estimate's awaits gets 409 and no approval key (fixback D item 11a)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "estimate-card-closed-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.STASH_AUTH_MODE = "open";
    process.env.STASH_GEN_PROVIDER = "mock";
    process.env.STASH_DB = join(dir, "stash.db");
    process.env.STASH_CANVAS_DB = join(dir, "canvas.db");
    process.env.STASH_STORE_MEDIA = join(dir, "store");
    const { agentGlobals } = await import("@/agent-server/state");
    const runId = "r_" + "e".repeat(32);
    const pushed: ChatEvent[] = [];
    const run = {
      runId, scope: "library", agentName: "chat.c_fixture", conversationId: "c_fixture", storeScope: fixtureScope(), allowGeneration: false,
      maxGenerations: 4, generations: 0, sourceItemIds: new Set<string>(), selectedNodeIds: [], closed: false, push: (e: ChatEvent) => void pushed.push(e),
    };
    agentGlobals().runs.set(runId, run);
    cleanups.push(() => void agentGlobals().runs.delete(runId));
    const pending = estimateForRequest(fixtureScope(), { mode: "generate", prompt: "Closing run", sources: [] }, runId);
    // The function is now inside its first await: the run ends there.
    run.closed = true;
    await expect(pending).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/not live: no estimate card was shown/) });
    expect(pushed).toEqual([]);
  });
});
