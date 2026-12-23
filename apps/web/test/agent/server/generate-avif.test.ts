// @vitest-environment node
// Real ffmpeg on small synthetic AVIFs; the mock provider, no network.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { AVIF } from "../../insights/avif-fixtures";
import { emptyLibrary, savedImage } from "../../restyle/helpers";
import { post, tempStore, withApproval } from "./helpers";

const tool = vi.hoisted(() => ({ missing: false }));
vi.mock("@stash/maker/clip", async (original) => {
  const real = await original<typeof import("@stash/maker/clip")>();
  return { ...real, resolveFfmpeg: (...a: Parameters<typeof real.resolveFfmpeg>) => (tool.missing ? null : real.resolveFfmpeg(...a)) };
});
const dir = tempStore("generate-avif");
emptyLibrary();
const { mockProvider } = await import("@/agent-server/providers/mock");
const { settleJobs } = await import("@/agent-server/state");
const { resolveSource, snapshotSources, sourceDigests } = await import("@/agent-server/sources");
const { pixelStage } = await import("@/insights-server/pixels");
const { hexDistance } = await import("@/insights-server/vision");
const generate = await import("@/app/api/generate/route"), estimate = await import("@/app/api/generate/estimate/route");
afterEach(() => { vi.restoreAllMocks(); tool.missing = false; });
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

const saved = (data: string) => savedImage(fixtureScope(), "Tiles", new Uint8Array(Buffer.from(data, "base64")), { width: 128, height: 128 });
const remix = (itemId: string) => ({ mode: "remix", prompt: "avif", sources: [{ itemId }], maxCredits: 1 });

it("sends the provider a whole PNG made from an AVIF, and approves the file as it was saved", async () => {
  for (const data of Object.values(AVIF)) {
    const item = saved(data), source = resolveSource(fixtureScope(), { itemId: item.id }), snap = await snapshotSources([source]);
    try {
      expect(source.mime).toBe("image/avif");
      expect(snap.digests).toEqual(await sourceDigests([source]));
      const sent = snap.sources[0]!, px = await pixelStage(sent.file);
      expect([basename(sent.file), sent.mime, readFileSync(sent.file).subarray(1, 4).toString(), px.width, px.height]).toEqual(["source.png", "image/png", "PNG", 128, 128]);
      for (const hex of ["1a4fbc", "e8552a"]) expect(Math.min(...px.palette.map((p) => hexDistance(p.hex, hex)))).toBeLessThan(0.08);
    } finally { await snap.cleanup(); }
    const submit = vi.spyOn(mockProvider, "submit");
    const res = await generate.POST(post("/api/generate", await withApproval(remix(item.id))));
    expect(res.status).toBe(202);
    await settleJobs();
    expect((submit.mock.calls[0]![0] as unknown as { sourceFiles: string[] }).sourceFiles.map((f) => basename(f))).toEqual(["source.png"]);
    submit.mockRestore();
  }
});

it("still refuses an AVIF that changed after the estimate", async () => {
  const item = saved(AVIF.tiles), body = await withApproval(remix(item.id)), file = resolveSource(fixtureScope(), { itemId: item.id }).file, before = readFileSync(file);
  try {
    writeFileSync(file, Buffer.from(AVIF.both, "base64"));
    const res = await generate.POST(post("/api/generate", body));
    expect([res.status, (await res.json()).code]).toEqual([409, "estimate_changed"]);
  } finally { writeFileSync(file, before); }
});

it("says an AVIF cannot be converted when ffmpeg is missing, before a price is given", async () => {
  const item = saved(AVIF.clear);
  tool.missing = true;
  const res = await estimate.POST(post("/api/generate/estimate", { mode: "remix", prompt: "avif", sources: [{ itemId: item.id }] }));
  expect([res.status, (await res.json()).error]).toEqual([503, expect.stringContaining("ffmpeg, which is not installed")]);
});
