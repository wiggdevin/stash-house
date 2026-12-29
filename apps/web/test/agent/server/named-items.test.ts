// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CreateItemInputSchema, type ChatRequest } from "@stash/schema";
import { afterAll, expect, it, vi } from "vitest";
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
import { tempStore } from "./helpers";

const dir = tempStore("named-items"), home = join(dir, "home");
mkdirSync(home);
writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
vi.stubEnv("STASH_DATA_HOME", home);
afterAll(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
const { buildInspiration } = await import("@/agent-server/inspiration");
const { buildUserItem } = await import("@stash/data");

const allowed = async (message: string) => (await buildInspiration(fixtureScope(), { scope: { type: "canvas", canvasId: "syn" }, message, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } } as ChatRequest, { agentOrigin: "agent:chat", readCanvas: async () => [] })).allowed;

it("lets a run use items the user names by id in the message, and only ones that exist", async () => {
  const own = sharedFixtureStore().putItem(buildUserItem(CreateItemInputSchema.parse({ kind: "link", title: "Named", payload: { url: "https://example.com/named" } }))).id;
  expect(own).toMatch(/^u_[0-9a-f]{32}$/);
  const unknown = `u_${"0".repeat(32)}`, named = await allowed(`Use \`${own}\` and ${unknown}.`);
  expect([named.has(own), named.has(unknown)]).toEqual([true, false]);
  expect((await allowed("Use my card")).has(own)).toBe(false);
});
