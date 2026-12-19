// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentContext, ChatEvent, ChatMessage } from "@stash/schema";
import { BASE, ndjson, post, tempStore } from "../agent/server/helpers";
import { scripted, writeScriptedCli } from "./run-restart-helpers";

const dir = tempStore("research-events");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { settleJobs } = await import("@/agent-server/state");
const { researchPayloadOf } = await import("@/agent-server/runner");

const LIB = { type: "library" } as const;
const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const cli = writeScriptedCli(dir);
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

const AT = "2026-12-19T20:00:00.000Z";
const row = (n: number, over: Record<string, unknown> = {}, prov: Record<string, unknown> = {}) => ({
  id: `rr_${n.toString(16).padStart(16, "0")}`, title: `Chair ${n}`, url: `https://example.com/chairs/${n}`, source: "web",
  snippet: `A chair ${n}`, savable: true, provenance: { source: "web", query: "chairs", pageUrl: null, retrievedAt: AT, ...prov }, ...over,
});
const RAW = "RAW_TOOL_TEXT_MARKER_9";
/** What the research server returns: valid rows mixed with rows the runner must not forward. */
const toolBody = {
  results: [
    row(1),
    row(2, { imageUrl: "https://cdn.example.com/2.jpg" }, { pageUrl: "https://example.com/list" }),
    row(3, { url: "https://user:hunter2@example.com/private" }),
    row(4, { imageUrl: "https://cdn.example.com/4.jpg?X-Amz-Signature=abc123&X-Amz-Credential=AKIA" }),
    row(5, {}, { pageUrl: "https://example.com/p?access_token=tok_secret" }),
    row(6, { url: "https://example.com/q?api_key=key_secret" }),
    row(7, { raw: RAW }),
    { id: "not-a-result-id", title: "bad", url: "javascript:alert(1)", source: "web", savable: true, provenance: {} },
    row(1, { title: "duplicate id" }),
  ],
  warnings: ["Awwwards timed out", `Fetched https://admin:pa55@example.com/feed instead`, ""],
  raw: RAW, html: `<script>${RAW}</script>`,
};
const kept = [row(1), row(2, { imageUrl: "https://cdn.example.com/2.jpg" }, { pageUrl: "https://example.com/list" })];
const expected = { results: kept, warnings: ["Awwwards timed out", "Fetched [link removed] instead"] };
const SECRETS = [RAW, "hunter2", "pa55", "abc123", "AKIA", "tok_secret", "key_secret", "javascript:"];

describe("researchPayloadOf", () => {
  it("keeps only shared-schema rows without credentials and takes user parts out of warnings", () => {
    expect(researchPayloadOf(`[untrusted web data]\n${JSON.stringify(toolBody)}`)).toEqual(expected);
    const out = JSON.stringify(researchPayloadOf(JSON.stringify(toolBody)));
    for (const s of SECRETS) expect(out).not.toContain(s);
  });

  it("returns null when nothing usable is left", () => {
    expect(researchPayloadOf("not json")).toBeNull();
    expect(researchPayloadOf(JSON.stringify({ results: "nope" }))).toBeNull();
    expect(researchPayloadOf(JSON.stringify([row(1)]))).toBeNull();
    expect(researchPayloadOf(JSON.stringify({ results: [row(3, { url: "https://a:b@example.com/" })] }))).toBeNull();
    expect(researchPayloadOf(JSON.stringify({ results: [], warnings: [" "] }))).toBeNull();
  });

  it("keeps warnings when every row is dropped, and plain query strings on URLs", () => {
    const plain = row(8, { url: "https://example.com/s?q=chairs&page=2" });
    expect(researchPayloadOf(JSON.stringify({ results: [row(6, { url: "https://example.com/?token=t" }), plain], warnings: ["one source failed"] })))
      .toEqual({ results: [plain], warnings: ["one source failed"] });
    expect(researchPayloadOf(JSON.stringify({ results: [], warnings: ["no results"] }))).toEqual({ results: [], warnings: ["no results"] });
  });

  it("takes a user part out of a warning even when the warning is cut short before its @", () => {
    // The schema keeps 300 characters of a warning; the cut lands inside the user part, before the "@".
    const warning = `${"x".repeat(280)} https://admin:hunter2@example.com/feed`;
    const out = researchPayloadOf(JSON.stringify({ results: [], warnings: [warning] }));
    expect(out?.warnings).toHaveLength(1);
    expect(out!.warnings[0]!.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(out)).not.toMatch(/admin|hunter/);
  });
});

describe("research_web results ride on chat events", () => {
  it("the live event, the stored reply and the reloaded conversation carry the same sanitized research; other results carry none", async () => {
    process.env.STASH_CLAUDE_BIN = cli;
    const body = JSON.stringify(toolBody);
    const message = scripted("find chairs", {
      steps: [
        { call: "research_web", id: "toolu_r1", input: { query: "chairs" } },
        { result: "toolu_r1", content: `[untrusted web data]\n${body}` },
        { call: "research_web", id: "toolu_r2", input: { query: "chairs" } },
        { result: "toolu_r2", content: body, error: true },
        { call: "list_boards", id: "toolu_r3", input: {} },
        { result: "toolu_r3", content: JSON.stringify({ boards: [], results: kept, warnings: ["w"] }) },
      ],
      answer: "Found some chairs.",
    });
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX }));
    expect(res.status).toBe(200);
    const events = await ndjson(res).rest();
    const results = events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(results.map((r) => [r.callId, r.ok])).toEqual([["toolu_r1", true], ["toolu_r2", false], ["toolu_r3", true]]);
    const [ok, failed, other] = results;
    expect(ok!.research).toEqual(expected);
    expect(ok!.summary).toBe("9 web results");
    expect(failed).not.toHaveProperty("research");
    expect(other).not.toHaveProperty("research");
    // The failed call's error text is the tool's own error line, as before; the success never spreads raw text.
    expect(JSON.stringify(ok)).not.toContain(RAW);
    for (const s of SECRETS) expect(JSON.stringify(ok!.research)).not.toContain(s);
    expect(events.at(-1)?.type).toBe("done");

    const conversationId = (events[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    const got = await conv.GET(new Request(`${BASE}/api/agent/conversations/${conversationId}?scope=library`), { params: Promise.resolve({ id: conversationId }) });
    const { messages } = (await got.json()) as { messages: ChatMessage[] };
    const reply = messages.at(-1)!;
    expect(reply.role).toBe("assistant");
    const stored = (reply.events ?? []).filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(stored.map((r) => r.callId)).toEqual(["toolu_r1", "toolu_r2", "toolu_r3"]);
    expect(stored[0]!.research).toEqual(expected);
    expect(stored[1]).not.toHaveProperty("research");
    expect(stored[2]).not.toHaveProperty("research");
    expect(JSON.stringify(stored[0])).not.toContain(RAW);
  });
});
