// @vitest-environment node
// A made picture that is not in the library yet (a draft) is saved to it when an assistant tool puts it on a canvas,
// whichever tool that is. Real runner, real MCP server (scripted fake CLI), real routes, the real sync server reading
// the real store. No model, no network and no private library.
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { AgentToolName } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { post, tempStore } from "../server/helpers";
import {
  agentIdentity, apiRouter, bounded, chatStream, hookBudget, idRoute, paramRoute, plainRoute, runGuard, scriptedCli, scriptResults, SERVER_STOP_MS,
  SETTLE_JOBS_MS, startSyncHttpOwnPort, stopBudget, syntheticLibrary, writeScript, type Script,
} from "./harness";

process.env.USER ||= "lane8";
const { buildUserItem, getStore, saveUpload } = await import("@stash/data");
const { withFixtureDoc } = await import("../../../../sync/test/fixture");
const { agentGlobals, settleJobs } = await import("@/agent-server/state");
const { solidPng } = await import("@/agent-server/providers/mock");
const { listItems } = await import("@/library/server/catalog");
const chat = await import("@/app/api/agent/chat/route");

const CANVAS = "placed-drafts";
const store = () => getStore(fixtureScope(CANVAS));
const unknownRoutes: string[] = [];
const make = (tail: string) => new RegExp(`^/api/makes/([^/]+)${tail}$`);
const route = apiRouter([
  idRoute(/^\/api\/items\/([^/]+)$/, await import("@/app/api/items/[id]/route")),
  plainRoute(/^\/api\/agent\/undo$/, await import("@/app/api/agent/undo/route")),
  plainRoute(/^\/api\/makes$/, await import("@/app/api/makes/route")),
  paramRoute(make("/brand-kit"), "makeId", await import("@/app/api/makes/[makeId]/brand-kit/route")),
  paramRoute(make("/clip"), "makeId", await import("@/app/api/makes/[makeId]/clip/route")),
  paramRoute(make(""), "makeId", await import("@/app/api/makes/[makeId]/route")),
], unknownRoutes);

let dir = "", lib = "", srv: Awaited<ReturnType<typeof startSyncHttpOwnPort>>;
beforeAll(async () => {
  dir = tempStore("placed-drafts"); lib = syntheticLibrary("placed"); fixtureScope(CANVAS);
  srv = await startSyncHttpOwnPort(dir, route);
}, 120_000);
const guard = runGuard(() => agentGlobals().runs.keys(), (run) => agentIdentity(dir)(run));
const settle = () => bounded("agent jobs to settle", SETTLE_JOBS_MS, settleJobs);
afterEach(async () => { try { await guard.stop(); } finally { await settle(); } }, hookBudget(stopBudget(), SETTLE_JOBS_MS));
afterAll(async () => {
  if (srv) await bounded("the sync server to stop", SERVER_STOP_MS, () => srv.stop());
  for (const d of [dir, lib]) if (d) rmSync(d, { recursive: true, force: true });
}, hookBudget(SERVER_STOP_MS));

let n = 0;
/** A stored picture. Its provider is not "mock": a run refuses mock placeholders in every maker tool. */
function picture(title: string, draft = true): string {
  const up = saveUpload(new Uint8Array(solidPng(64, 48, [20 + 10 * ++n, 90, 160])), store());
  const item = buildUserItem({ kind: "image", title, payload: { media: { root: "store", path: up.path }, width: 64, height: 48 } } as never);
  store().putItem({ ...item, provenance: { ...item.provenance, generation: {
    jobId: `g_${String(n).padStart(32, "0")}`, mode: "generate", provider: "higgsfield", model: "test", prompt: title, sourceItemIds: [],
    canvasId: null, frameId: null, width: 64, height: 48, ...(draft ? { draft: true } : {}),
  } } } as never);
  return item.id;
}
const inLibrary = (id: string) => store().listItems().some((i) => i.id === id) && listItems({ limit: 200 }, store()).items.some((i) => i.id === id);
const drawn = () => withFixtureDoc(srv.sync.hocuspocus, CANVAS, (d) => JSON.stringify(d.getMap("artboards").toJSON()));
async function run(name: string, itemIds: string[], calls: Script["calls"]) {
  const { message, files } = writeScript(dir, name, { hold: false, calls });
  process.env.STASH_CLAUDE_BIN = scriptedCli(dir);
  const { run: tracked, started } = guard.track(files, () => chat.POST(post(`${srv.origin}/api/agent/chat`, {
    scope: { type: "canvas", canvasId: CANVAS }, message, context: { surface: "canvas", selectedNodeIds: [], itemIds }, // a run may use only these
  })));
  const res = await started;
  expect(res.status).toBe(200);
  const stream = (tracked.stream = chatStream(res, async () => {}));
  tracked.runId = (await stream.first("start")).runId;
  await stream.done;
  expect(unknownRoutes).toEqual([]);
  return scriptResults(files).map((r) => ({ name: r.name, isError: r.isError, text: r.text }));
}

/** Every assistant tool that puts a picture that already exists on a canvas. */
const TOOLS = ["place_item", "place_assets", "add_layer", "replace_image", "make_storyboard", "make_app_screens", "make_clip", "compose_ad", "make_brand_kit"] as const satisfies readonly AgentToolName[];
type Tool = (typeof TOOLS)[number];
const table = <T,>(f: (t: Tool) => T) => Object.fromEntries(TOOLS.map((t) => [t, f(t)])) as Record<Tool, T>;

it("saves every draft a tool places to the library, whichever tool it is", { timeout: 60_000 }, async () => {
  const base = picture("Already saved", false);
  // Two for a tool that takes several. A brand kit draws only a picture that reads as a logo.
  const ids = table((t) => (["place_assets", "make_storyboard", "make_app_screens", "make_clip"].includes(t) ? [1, 2] : [1]).map((i) => picture(t === "make_brand_kit" ? "Logo mark" : `Draft ${i} for ${t}`)));
  const saved = (t: Tool) => ids[t].map(inLibrary), all = (is: boolean) => table((t) => ids[t].map(() => is));
  expect(table(saved)).toEqual(all(false));

  const results = await run("each-tool", [base, ...Object.values(ids).flat()], [
    ["place_item", { itemId: ids.place_item[0] }],
    ["place_assets", { operationId: "placed-drafts-1", items: ids.place_assets.map((itemId) => ({ itemId })) }],
    ["create_frame", { makeType: "board", presetId: "board-free", name: "Layers" }],
    ["add_layer", { frameId: { $ref: "2.frameId" }, itemId: ids.add_layer[0] }],
    ["add_layer", { frameId: { $ref: "2.frameId" }, itemId: base }],
    ["replace_image", { nodeId: { $ref: "4.nodeId" }, itemId: ids.replace_image[0] }],
    ["make_storyboard", { title: "Board", presetId: "sb-wide", shots: ids.make_storyboard.map((itemId, i) => ({ caption: `Shot ${i + 1}`, itemId })) }],
    ["make_app_screens", { title: "App", presetId: "app-iphone", screens: ids.make_app_screens.map((referenceItemId, i) => ({ name: `Screen ${i + 1}`, referenceItemId })) }],
    ["make_clip", { presetId: "clip-wide", segments: ids.make_clip.map((itemId) => ({ itemId, durationS: 2 })) }],
    ["compose_ad", { presetId: "ad-square", headline: "Hello there", backgroundItemId: ids.compose_ad[0] }],
    ["make_brand_kit", { name: "Ember", palette: ["#111111", "#f5f2ec", "#ff5500"], sourceItemIds: ids.make_brand_kit }],
  ]);
  expect(results.filter((r) => r.isError)).toEqual([]);
  // Each tool really drew its pictures. The canvas shows a clip's first one; the rest are in the clip's own timeline.
  const canvas = await drawn();
  expect(table((t) => ids[t].map((id) => canvas.includes(id)))).toEqual({ ...all(true), make_clip: [true, false] });
  expect(table(saved)).toEqual(all(true));
});

it("leaves a draft alone when the assistant only reads it, is refused, or uses it without drawing it", { timeout: 60_000 }, async () => {
  const read = picture("Only read"), refused = picture("Refused"), source = picture("Colour source");
  const results = await run("not-placed", [read, refused, source], [
    ["get_item", { itemId: read }],
    ["place_item", { itemId: refused, part: "assets[7]" }],
    ["make_brand_kit", { name: "Sea", palette: ["#111111", "#f5f2ec", "#0055ff"], sourceItemIds: [source] }],
  ]);
  expect(results.map((r) => [r.name, r.isError])).toEqual([["get_item", false], ["place_item", true], ["make_brand_kit", false]]);
  expect(results[1]!.text).toContain("part");
  const canvas = await drawn();
  expect([read, refused, source].map((id) => [canvas.includes(id), inLibrary(id)])).toEqual([[false, false], [false, false], [false, false]]);
});
