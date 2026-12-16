// @vitest-environment node
// Spec 3B2b: the chat's search_library with similarTo, from the real tool handler through the real GET /api/items
// route on a fixture library, to the result cards and the conversation's reference numbers.
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { conversationRefs, type ChatEvent } from "@stash/schema";
import { readConfig } from "@stash/agent/config";
import { TOOL_HANDLERS, UNTRUSTED_PREFIX, type ToolContext } from "@stash/agent/tools";
import * as items from "@/app/api/items/route";
import { similarItems, findSummary } from "@/library/server/catalog";
import { resultItems } from "@/agent-server/runner";
import { sharedFixtureStore } from "../fixture-store";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "chat-similar-"));
const row = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, source: "fixture", boards: ["neon"], title, tags: [], kind: "image", file: null, remote: "https://example.test/" + id + ".jpg",
  poster: null, width: 10, height: 10, sourceUrl: "https://example.test/" + id, ...extra,
});
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture",
  boards: [{ id: "neon", title: "Neon" }, { id: "calm", title: "Calm" }],
  items: [
    row("seed", "Neon grain poster", { tags: ["neon", "grain", "poster"], colors: ["#FF2BD6"] }),
    row("close", "Neon grain flyer", { tags: ["neon", "grain"], colors: ["#FF2BD6"] }),
    row("mid", "Neon sign", { tags: ["neon"], colors: ["#30A46C"] }),
    row("far", "Quiet room", { boards: ["calm"], tags: ["interior"], colors: ["#FDFDFD"] }),
  ],
}));
vi.stubEnv("STASH_DATA_HOME", home);
afterAll(() => vi.unstubAllEnvs());

const BASE = "http://127.0.0.1:5590/api";
const ctx: ToolContext = {
  config: readConfig({
    STASH_API: BASE, STASH_SYNC: "ws://127.0.0.1:9", STASH_AGENT_NAME: "chat", STASH_AGENT_RUN: "r_" + "c".repeat(32),
    STASH_AGENT_SCOPE: JSON.stringify({ type: "library" }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "library", selectedNodeIds: [], itemIds: [] }),
  }),
  canvas: null,
  budget: { generations: 0, removals: 0 },
  api: (path, init) => items.GET(new Request(BASE + path, init)),
};
const body = (out: unknown) => JSON.parse(String(out).slice(UNTRUSTED_PREFIX.length + 1));
const resolve = (id: string) => (findSummary(id, sharedFixtureStore()) ? { title: id, cover: null } : null);

it("returns the route's own ranking, best first, with its reasons", async () => {
  const out = await TOOL_HANDLERS.search_library(ctx, { similarTo: "seed", limit: 10 });
  expect(String(out).startsWith(UNTRUSTED_PREFIX)).toBe(true);
  const data = body(out);
  const direct = similarItems("seed", 10, sharedFixtureStore())!;
  expect(data.items.map((i: { id: string }) => i.id)).toEqual(direct.items.map((s) => s.id));
  expect(data.items[0].id).toBe("close");
  expect(data.items.map((i: { id: string }) => i.id)).not.toContain("seed");
  expect(data.items[0].reasons).toEqual(direct.reasons.close);
  expect(data.items[0].reasons.some((r: string) => r.startsWith("tags: "))).toBe(true);
  expect(data.total).toBe(direct.total);
});

it("gives the tool error that says what to use for an unknown id", async () => {
  await expect(TOOL_HANDLERS.search_library(ctx, { similarTo: "nope" })).rejects.toThrow("unknown item; use an itemId from the selection, search_library or get_item");
});

it("makes result cards that the conversation numbers in rank order", async () => {
  const text = String(await TOOL_HANDLERS.search_library(ctx, { similarTo: "seed", limit: 10 }));
  const cards = resultItems("search_library", text, resolve)!;
  const ranked = body(text).items.map((i: { id: string }) => i.id);
  expect(cards.map((c) => c.itemId)).toEqual(ranked);
  const events: ChatEvent[] = [
    { type: "tool_call", callId: "c1", name: "search_library", input: { similarTo: "seed", limit: 10 } },
    { type: "tool_result", callId: "c1", name: "search_library", ok: true, summary: "", error: null, items: cards },
  ];
  const refs = conversationRefs([{ events }]);
  expect(refs.map((r) => [r.n, r.itemId, r.source])).toEqual(ranked.map((id: string, i: number) => [i + 1, id, "search"]));
});
