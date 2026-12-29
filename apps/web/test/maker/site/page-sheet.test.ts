// @vitest-environment node
import sharp from "sharp";
import { expect, it } from "vitest";
import { AGENT_TOOL_INPUTS } from "@stash/schema";
import type { ImageResult } from "@stash/agent/tools";
import { resolveChromium } from "@stash/maker/export";
import { emptyBand } from "@/maker/site/page-sheet";
import { setup, T } from "./scroll-lab";

const stripes = '<div class="h-[900px] bg-[repeating-linear-gradient(90deg,#000_0_40px,#fff_40px_80px)]"></div>';

it.skipIf(!resolveChromium())("shows the whole page on one sheet and names the stops that are mostly blank", async () => {
  const f = setup();
  await f.write(stripes + '<div class="h-[900px]"></div>' + stripes);
  const input = AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width: 1440, whole: true } });
  const result = (await T.view_frame(f.ctx, input)) as ImageResult;
  expect(result.meta).toMatchObject({ skipped: [], shown: [{ site: { viewport: 1440, stops: 4, screensTall: 3, empty: [{ stop: 2 }, { stop: 3 }] } }] });
  const size = await sharp(Buffer.from(result.images[0]!.data, "base64")).metadata();
  expect(result.meta).not.toMatchObject({ shown: [{ site: { note: expect.anything() } }] });
  expect([size.format, size.width! > 1500 && size.width! <= 1568, size.height! < size.width! / 2]).toEqual(["jpeg", true, true]);
}, 30000);

it.skipIf(!resolveChromium())("says in plain words which parts of a very long page no picture shows", async () => {
  const f = setup();
  // 20 screens at 900 px, and the one from 900 to 1500 px is broken: it falls between the first two of the twelve pictures
  await f.write(stripes + '<div class="h-[600px]"></div>' + '<div class="h-[16500px] bg-[repeating-linear-gradient(90deg,#000_0_40px,#fff_40px_80px)]"></div>');
  const input = AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width: 1440, whole: true } });
  const { site } = ((await T.view_frame(f.ctx, input)) as ImageResult & { meta: { shown: { site: { stops: number; empty: unknown[]; note?: string } }[] } }).meta.shown[0]!;
  expect(site).toMatchObject({ stops: 12, empty: [] });
  expect(site.note).toMatch(/^This page is too long to picture in full\. .* not checked: 900 to 1555, 2455 to 3109, .*, 16445 to 17100\. /);
}, 60000);

it.skipIf(!resolveChromium())("shows chosen stops near full size, and says how many there are when one does not exist", async () => {
  const f = setup();
  await f.write(stripes + '<div class="h-[900px]"></div>' + stripes);
  const look = async (site: object) => (await T.view_frame(f.ctx, AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { whole: true, ...site } }))) as ImageResult;
  const width = async (r: ImageResult) => (await sharp(Buffer.from(r.images[0]!.data, "base64")).metadata()).width!;
  const one = await look({ width: 1440, stops: [2] });
  expect(one.meta).toMatchObject({ skipped: [], shown: [{ site: { stops: 4, empty: [{ stop: 2 }] } }] });
  expect(await width(one)).toBe(1440 + 24);
  const phone = await look({ width: 390, stops: [4, 1, 4] });
  expect(phone.meta).toMatchObject({ skipped: [], shown: [{ site: { viewport: 390 } }] });
  // two pictures, each wider than a phone's own 390 px, so its small type is readable
  expect(await width(phone)).toBeGreaterThan(1400);
  expect((await look({ width: 1440, stops: [1, 9] })).meta).toMatchObject({ shown: [], skipped: [{ reason: expect.stringContaining("the page has 4 stops") }] });
}, 60000);

it("measures the tallest empty band, not every quiet row", async () => {
  const bar = await sharp({ create: { width: 640, height: 90, channels: 3, background: "#000" } }).png().toBuffer();
  const shot = await sharp({ create: { width: 1280, height: 900, channels: 3, background: "#fff" } }).composite([{ input: bar, left: 0, top: 450 }]).jpeg().toBuffer();
  expect(await emptyBand(shot)).toBeCloseTo(0.5, 1);
});

it("does not mix a whole page with one scroll scene", () => {
  expect(AGENT_TOOL_INPUTS.view_frame.safeParse({ frameIds: ["f"], site: { whole: true, act: 0, progress: 0.5 } }).success).toBe(false);
});

it("takes stops only with the whole page, four at most", () => {
  const ok = (site: object) => AGENT_TOOL_INPUTS.view_frame.safeParse({ frameIds: ["f"], site }).success;
  expect([ok({ whole: true, stops: [1, 12] }), ok({ stops: [1] }), ok({ whole: true, stops: [] }), ok({ whole: true, stops: [1, 2, 3, 4, 5] }), ok({ whole: true, stops: [0] }), ok({ whole: true, stops: [13] })]).toEqual([true, false, false, false, false, false]);
});
