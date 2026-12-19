// @vitest-environment node
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { readConfig } from "@stash/agent/config";
import { TOOL_HANDLERS, UNTRUSTED_PREFIX, type ToolContext } from "@stash/agent/tools";
import { conversationRefs, type ChatEvent } from "@stash/schema";
import { resultItems } from "@/agent-server/runner";
import * as items from "@/app/api/items/route";
import { findSummary, similarItems } from "@/library/server/catalog";
import { sharedFixtureStore } from "../fixture-store";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "chat-similar-"));
const row = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, source: "fixture", boards: ["neon"], title, tags: [], kind: "image", file: null, remote: `https://example.test/${id}.jpg`, poster: null, width: 10, height: 10, sourceUrl: `https://example.test/${id}`, ...extra,
});
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [{ id: "neon", title: "Neon" }, { id: "calm", title: "Calm" }],
  items: [row("seed", "Neon grain poster", { tags: ["neon", "grain", "poster"], colors: ["#FF2BD6"] }), row("close", "Neon grain flyer", { tags: ["neon", "grain"], colors: ["#FF2BD6"] }), row("mid", "Neon sign", { tags: ["neon"], colors: ["#30A46C"] }), row("far", "Quiet room", { boards: ["calm"], tags: ["interior"], colors: ["#FDFDFD"] })],
}));
vi.stubEnv("STASH_DATA_HOME", home);
afterAll(() => vi.unstubAllEnvs());

const BASE = "http://127.0.0.1:5590/api";
const ctx: ToolContext = {
  config: readConfig({ STASH_API: BASE, STASH_SYNC: "ws://127.0.0.1:9", STASH_AGENT_NAME: "chat", STASH_AGENT_RUN: "r_" + "c".repeat(32), STASH_AGENT_SCOPE: JSON.stringify({ type: "library" }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "library", selectedNodeIds: [], itemIds: [] }) }),
  canvas: null, budget: { generations: 0, removals: 0 }, api: (path, init) => items.GET(new Request(BASE + path, init)),
};

it("returns route ranking with reasons, helpful unknown-id errors, and ranked conversation ref numbers", async () => {
  const out = String(await TOOL_HANDLERS.search_library(ctx, { similarTo: "seed", limit: 10 }));
  expect(out.startsWith(UNTRUSTED_PREFIX)).toBe(true);
  const data = JSON.parse(out.slice(UNTRUSTED_PREFIX.length + 1)), direct = similarItems("seed", 10, sharedFixtureStore())!;
  expect(data.items.map((i: { id: string }) => i.id)).toEqual(direct.items.map((s) => s.id));
  expect([data.items[0].id, data.items[0].reasons, data.total]).toEqual(["close", direct.reasons.close, direct.total]);

  await expect(TOOL_HANDLERS.search_library(ctx, { similarTo: "nope" })).rejects.toThrow("unknown item; use an itemId from the selection, search_library or get_item");

  const cards = resultItems("search_library", out, (id) => (findSummary(id, sharedFixtureStore()) ? { title: id, cover: null } : null))!;
  const ranked = data.items.map((i: { id: string }) => i.id);
  expect(cards.map((c) => c.itemId)).toEqual(ranked);
  const events: ChatEvent[] = [{ type: "tool_call", callId: "c1", name: "search_library", input: { similarTo: "seed", limit: 10 } }, { type: "tool_result", callId: "c1", name: "search_library", ok: true, summary: "", error: null, items: cards }];
  expect(conversationRefs([{ events }]).map((r) => [r.n, r.itemId, r.source])).toEqual(ranked.map((id: string, i: number) => [i + 1, id, "search"]));
});
