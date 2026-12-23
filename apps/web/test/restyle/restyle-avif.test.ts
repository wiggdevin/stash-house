// @vitest-environment node
// Real ffmpeg: an AVIF layout end to end with real palettes, and what happens without ffmpeg. The mock provider, no network.
import { rmSync } from "node:fs";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { tempStore } from "../agent/server/helpers";
import { fixtureScope } from "../fixture-store";
import { AVIF } from "../insights/avif-fixtures";
import { emptyLibrary, savedImage } from "./helpers";

const tool = vi.hoisted(() => ({ missing: false }));
vi.mock("@stash/maker/clip", async (original) => {
  const real = await original<typeof import("@stash/maker/clip")>();
  return { ...real, resolveFfmpeg: (...a: Parameters<typeof real.resolveFfmpeg>) => (tool.missing ? null : real.resolveFfmpeg(...a)) };
});
const dir = tempStore("restyle-avif");
emptyLibrary();
const { mockProvider, solidPng } = await import("@/agent-server/providers/mock");
const { settleJobs } = await import("@/agent-server/state");
const { createRestyle, getRestyle, settleRestyles, startRestyle } = await import("@/restyle/server/service");
const scope = fixtureScope();
const png = (title: string, rgb: [number, number, number]) => savedImage(scope, title, new Uint8Array(solidPng(320, 320, rgb)), { width: 320, height: 320 }).id;
const avif = savedImage(scope, "Tiles", new Uint8Array(Buffer.from(AVIF.tiles, "base64")), { width: 128, height: 128 }).id;
afterEach(() => { tool.missing = false; vi.restoreAllMocks(); });
afterAll(async () => { await settleRestyles(); await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

it("restyles an AVIF layout and scores real pictures", async () => {
  const set = await createRestyle(scope, { style: { itemId: png("Style", [200, 40, 40]) }, layouts: [{ itemId: avif }] }), real = mockProvider.follow.bind(mockProvider);
  vi.spyOn(mockProvider, "follow").mockImplementation(async (id, input) => ({ ...(await real(id, input)), bytes: solidPng(320, 320, [200, 40, 40]), width: 320, height: 320 }));
  const submit = vi.spyOn(mockProvider, "submit");
  startRestyle(scope, set.id, { quoteId: set.quote!.id, total: set.quote!.total });
  await settleRestyles();
  expect((submit.mock.calls[0]![0] as unknown as { sourceFiles: string[] }).sourceFiles[0]).toMatch(/source\.png$/);
  expect(getRestyle(scope, set.id).rows[0]).toMatchObject({ state: "done", scores: { colour: { score: 1, pass: true }, matches: false } });
});

it("without ffmpeg refuses the AVIF alone, and leaves colours unchecked on the rest", async () => {
  tool.missing = true;
  const set = await createRestyle(scope, { style: { itemId: png("Style two", [20, 40, 200]) }, layouts: [{ itemId: avif }, { itemId: png("Plain", [9, 9, 9]) }] });
  expect(set.quote).toMatchObject({ total: 1, items: [{ credits: null, refused: expect.stringContaining("ffmpeg, which is not installed") }, { credits: 1 }] });
  startRestyle(scope, set.id, { quoteId: set.quote!.id, total: 1 });
  await settleRestyles();
  expect(getRestyle(scope, set.id).rows).toMatchObject([{ state: "failed" }, { state: "done", scores: { colour: null, matches: false, note: expect.stringContaining("ffmpeg is not installed") } }]);
});
