// @vitest-environment node
/** A view answer tells the agent to look again only while a look of that kind is left. Each row is a real server answer, read by the real tool. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "./helpers";

const dir = tempStore("view-look-again");
process.env.STASH_DATA_HOME = join(dir, "library");
mkdirSync(process.env.STASH_DATA_HOME);
writeFileSync(join(process.env.STASH_DATA_HOME, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
vi.mock("@/ephemeral/media", async (orig) => ({ ...(await orig<object>()), readRunAttachment: () => ({ file: "attached.jpg" }) }));

const { createCanvasDoc, createFrame, LOCAL } = await import("@stash/doc");
const { buildUserItem, getStore, saveUpload } = await import("@stash/data");
const { ExportBusyError } = await import("@stash/maker/export");
const { ImageResult, MAX_VIEW_CALLS, TOOL_HANDLERS } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const { VIEW_MAX_ATTACHMENT_CALLS, VIEW_MAX_BYTES, viewAttachments, viewFrames, viewItems } = await import("@/agent-server/view");
type LiveRun = import("@/agent-server/state").LiveRun;
type ToolContext = import("@stash/agent/tools").ToolContext;

const scope = fixtureScope("c1"), store = getStore(scope), ORIGIN = "http://127.0.0.1:5740";
const run = (extra: Partial<LiveRun> = {}) => ({ runId: "r_" + "a".repeat(32), views: 0, scope: "canvas:c1", storeScope: scope, tools: new Set(["view_items", "view_frame"]), ...extra }) as unknown as LiveRun;
/** The smallest bytes the size check accepts as a JPEG, padded to `bytes`. */
const jpeg = (bytes = 0) => new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 100, 0, 80, 0x03]), Buffer.alloc(bytes), Buffer.from([0xff, 0xd9])]));
const HALF = VIEW_MAX_BYTES / 2 + 1;
const upload = (bytes: Uint8Array) => ({ root: "store" as const, path: saveUpload(bytes, store).path });
const drawn = async (width: number, height: number) => upload(await sharp({ create: { width, height, channels: 3, background: "#456" } }).png().toBuffer());
const picture = (media: ReturnType<typeof upload>, width: number, height: number) => store.putItem(buildUserItem({ kind: "image", title: "Picture", owned: true, payload: { media, width, height } })).id;
const still = await drawn(300, 200), long = picture(await drawn(390, 8000), 390, 8000), plain = picture(still, 300, 200);
/** A clip whose file is there but holds no video. */
const junk = upload(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isommp42"), Buffer.from([0, 0, 0, 8]), Buffer.from("moov")]));
const clip = store.putItem({ ...buildUserItem({ kind: "video", title: "Clip", owned: true, payload: { media: junk } }), cover: { media: still, width: 300, height: 200 } } as never).id;
const canvas = createCanvasDoc(), [f1, f2] = [0, 1].map((n) => createFrame(canvas, { makeType: "ad", presetId: "ad-square", x: n * 2000, y: 0 }, LOCAL)) as [string, string];

/** Time runs out when the test says so. */
let clock = new AbortController();
const late = () => { clock.abort(new DOMException("late", "TimeoutError")); };
afterEach(() => { vi.restoreAllMocks(); clock = new AbortController(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Answer = { images: object[]; skipped: { reason: string }[] };
type Row = [name: string, input: Record<string, unknown>, serve: (body: never, held: LiveRun) => Promise<Answer>, plain: string, again: string];
const items = (shrink?: () => Promise<Uint8Array>): Row[2] => ({ items: asked }: { items: { itemId: string }[] }, held) => viewItems(scope, held, asked, shrink);
const attached = (shrink: () => Promise<Uint8Array> = async () => jpeg()): Row[2] => ({ attachments }: { attachments: number[] }, held) => viewAttachments(held, attachments, shrink);
const frames = (render: () => Promise<Uint8Array> = async () => jpeg()): Row[2] => ({ frames: asked }: { frames: string[] }, held) => viewFrames(held, asked, ORIGIN, {
  read: async (_canvas, id) => ({ frame: { id, name: id, width: 1080, height: 1080, makeType: "ad" }, children: [] }) as never, mediaBytes: () => 0,
  render: async () => ({ bytes: Buffer.from(await render()), contentType: "image/jpeg", blocked: [] }),
});
const outOfTime = async () => { late(); throw new Error("stopped"); };
const early = (serve: Row[2]): Row[2] => (body, held) => { late(); return serve(body, held); };

const rows: Row[] = [
  ["a stop the page does not have", { items: [{ itemId: long, stops: [99] }] }, items(), "this page has 8 stops", "Ask for 1 to 8 in another call"],
  ["stops on an ordinary picture", { items: [{ itemId: plain, stops: [1] }] }, items(), "stops works only on a long picture, which this is not", "View it in another call without stops"],
  ["stops on a clip", { items: [{ itemId: clip, stops: [1] }] }, items(), "stops works only on a long picture, which this is not", "View it in another call without stops"],
  ["an item the call had no time for", { items: [{ itemId: plain }] }, early(items()), "this view ran out of time", "Retry in another call"],
  ["an item the time ran out on", { items: [{ itemId: plain }] }, items(outOfTime), "this view ran out of time", "Retry in another call"],
  ["an item over the byte cap", { items: [{ itemId: plain }, { itemId: plain }] }, items(async () => jpeg(HALF)), "the byte cap for one call is reached", "View it in another call"],
  ["a motion window that gave nothing", { items: [{ itemId: clip, motion: { startMs: 0, endMs: 100 } }] }, items(), "sampling this window failed or returned no frames", "Retry a shorter window inside the clip"],
  ["a still in place of a clip", { items: [{ itemId: clip }] }, items(async () => jpeg()), "motion sampling failed or found only one frame (size, time or decode limit). Only a still was returned", "Try a shorter motion window"],
  ["an attachment the call had no time for", { attachments: [1] }, early(attached()), "this view ran out of time", "Retry in another call"],
  ["an attachment the time ran out on", { attachments: [1] }, attached(outOfTime), "this view ran out of time", "Retry in another call"],
  ["an attachment over the byte cap", { attachments: [1, 2] }, attached(async () => jpeg(HALF)), "the byte cap for one call is reached", "Call view_items with attachments: [2]"],
  ["a frame the call had no time for", { frameIds: [f1] }, early(frames()), "this call ran out of time before this frame, so you did not see it", "View it in another call"],
  ["a frame while the renderer is busy", { frameIds: [f1] }, frames(async () => { throw new ExportBusyError("busy"); }), "the renderer is busy, so you did not see it", "Try again in a moment"],
  ["a frame over the byte cap", { frameIds: [f1, f2] }, frames(async () => jpeg(HALF)), "the byte cap for one call is reached, so you did not see it", "View it in another call"],
];

describe("hints to look again", () => {
  it.each(rows)("%s", async (_name, input, serve, fact, again) => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => clock.signal);
    for (const left of [1, 0]) {
      clock = new AbortController();
      const held = run({ attachments: { handles: ["one", "two"], deliveries: new Map(), views: VIEW_MAX_ATTACHMENT_CALLS - 1 - left } } as Partial<LiveRun>);
      let answer: Answer | undefined;
      const ctx: ToolContext = {
        canvas, budget: { generations: 0, removals: 0, views: MAX_VIEW_CALLS - 1 - left },
        config: readConfig({ STASH_API: `${ORIGIN}/api`, STASH_SYNC: "ws://127.0.0.1:5741", STASH_AGENT_NAME: "chat", STASH_AGENT_RUN: held.runId, STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "c1" }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) }),
        api: async (_path, init) => Response.json(answer = await serve(JSON.parse(String(init?.body)) as never, held)),
      };
      const tool = input.frameIds ? TOOL_HANDLERS.view_frame : TOOL_HANDLERS.view_items, { meta } = await tool(ctx, input as never) as InstanceType<typeof ImageResult>;
      const said = (from: { images?: object[]; shown?: object[]; skipped: { reason: string }[] }) => from.skipped[0]?.reason ?? ((from.images ?? from.shown)![0] as { motion: { reason: string } }).motion.reason;
      // A reader that knows only `reason` gets the plain fact, whatever is left.
      expect(said(answer!)).toBe(fact);
      // A look that failed to render is given back, so there is always one left to take.
      expect(said(meta as never)).toBe(left || (answer as { notCounted?: true }).notCounted ? `${fact}. ${again}` : fact);
      expect(JSON.stringify(meta)).not.toContain('"again"');
    }
  });
});
