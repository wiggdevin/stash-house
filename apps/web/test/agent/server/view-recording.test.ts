// @vitest-environment node
/** A saved site template is a picture and a film of the site moving. The agent learns of the film from the picture, and gets it when it asks how the site moves. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "./helpers";

const dir = tempStore("view-recording");
process.env.STASH_DATA_HOME = join(dir, "library");
mkdirSync(process.env.STASH_DATA_HOME);
writeFileSync(join(process.env.STASH_DATA_HOME, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
const { sampleMotion } = vi.hoisted(() => ({ sampleMotion: vi.fn() }));
vi.mock("@/agent-server/motion-samples", async (orig) => ({ ...(await orig<object>()), sampleMotion }));

const { buildUserItem, getStore, saveUpload } = await import("@stash/data");
const { ImageResult, MAX_VIEW_CALLS, TOOL_HANDLERS } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const { viewItems } = await import("@/agent-server/view");
const { recordingOf } = await import("@/agent-server/sources");
type LiveRun = import("@/agent-server/state").LiveRun;

const scope = fixtureScope("c1"), store = getStore(scope);
const held = () => ({ runId: "r_" + "a".repeat(32), views: 0, scope: "canvas:c1", storeScope: scope, tools: new Set(["view_items"]) }) as unknown as LiveRun;
const upload = (bytes: Uint8Array) => ({ root: "store" as const, path: saveUpload(bytes, store).path });
const png = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#456" } }).png().toBuffer(), jpeg = await sharp(png).jpeg().toBuffer();
const still = upload(png), film = upload(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isommp42"), Buffer.from([0, 0, 0, 8]), Buffer.from("moov")]));
const template = (assets: object[]) => store.putItem({ ...buildUserItem({ kind: "site-template", title: "Moving site", owned: true, payload: { demoUrl: "https://example.com/", pages: [{ name: "Home", url: "https://example.com/", media: { media: still, width: 300, height: 200 } }], tech: [], palette: [] } }), assets } as never);
const asset = (kind: string, media: object) => ({ kind, label: "Preview", role: "preview", media, poster: null, width: 300, height: 200, durationS: null, sourceUrl: null, chapterStart: null, tags: [] });
const moving = template([asset("image", still), asset("video", film)]), quiet = template([asset("image", still)]), lost = template([asset("video", { root: "store", path: "uploads/gone.mp4" })]);
const clip = store.putItem(buildUserItem({ kind: "video", title: "Clip", owned: true, payload: { media: film } }));
const window = { startMs: 0, endMs: 2000 };

beforeEach(() => { sampleMotion.mockReset().mockResolvedValue({ jpeg, motion: { kind: "sampled", columns: 4, frameTimesMs: [0, 500], analyzedFrames: 2, largestChangesMs: [500], lastFrameMs: 500, coverage: "clip" } }); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("names the recording of a template, and none for a clip, a template without a film or one whose film is gone", () => {
  expect([moving, quiet, lost, clip].map((item) => recordingOf(item, store))).toEqual(["assets[1]", null, null, null]);
});

it("shows a template as a still that names its film, and the film when asked for it or for motion", async () => {
  const seen = async (item: object) => (await viewItems(scope, held(), [{ itemId: moving.id, ...item }] as never)).images.map(({ data: _data, title: _title, ...rest }) => rest)[0]!;
  const first = await seen({});
  expect(first).toMatchObject({ part: null, recording: "assets[1]" });
  expect(first).not.toHaveProperty("motion");
  expect(sampleMotion).not.toHaveBeenCalled();
  for (const ask of [{ part: "assets[1]" }, { motion: window }, { part: "cover", motion: window }]) {
    const film = await seen(ask);
    expect(film).toMatchObject({ part: "assets[1]", motion: { kind: "sampled", coverage: "clip" } });
    expect(film).not.toHaveProperty("recording");
  }
  expect(sampleMotion.mock.calls.map(([, asked]) => asked)).toEqual([undefined, window, window]);
});

it("still says so when a template has no film to sample", async () => {
  const { images, skipped } = await viewItems(scope, held(), [{ itemId: quiet.id, motion: window }] as never);
  expect(images).toEqual([]);
  expect(skipped).toMatchObject([{ itemId: quiet.id, part: null, reason: "this window has no accessible local source. Motion was not inspected" }]);
});

it.each([[1, true], [0, false]])("with %i looks left, the agent is told how to see the film: %s", async (left, told) => {
  const run = held(), origin = "http://127.0.0.1:5740";
  const { meta } = await TOOL_HANDLERS.view_items({
    canvas: null, budget: { generations: 0, removals: 0, views: MAX_VIEW_CALLS - 1 - left },
    config: readConfig({ STASH_API: `${origin}/api`, STASH_SYNC: "ws://127.0.0.1:5741", STASH_AGENT_NAME: "chat", STASH_AGENT_RUN: run.runId, STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "c1" }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) }),
    api: async (_path: string, init?: RequestInit) => Response.json(await viewItems(scope, run, JSON.parse(String(init?.body)).items)),
  } as never, { items: [{ itemId: moving.id }] } as never) as InstanceType<typeof ImageResult>;
  expect(meta).toMatchObject({ shown: [{ itemId: moving.id, recording: "assets[1]" }] });
  expect(String((meta as { note: string }).note).includes("part set to the value of recording")).toBe(told);
});
