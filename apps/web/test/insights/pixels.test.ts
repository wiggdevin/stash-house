// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { analyzeImageBytes } from "@/insights-server/analyze";
import { setOllamaTransport } from "@/insights-server/ollama";
import { BadMediaError, withTempFile, pixelStage } from "@/insights-server/pixels";
import { hexDistance } from "@/insights-server/vision";
import { fakeOllama, syntheticImage } from "./fake-ollama";

afterEach(() => setOllamaTransport(null));

describe("pixel stage (ffmpeg)", () => {
  it("decodes png and jpeg to size, palette, descriptor and dHash", async () => {
    for (const format of ["png", "jpg"] as const) {
      const r = await withTempFile(syntheticImage("E8552A", "1ABC9C", "120x80", format), (f) => pixelStage(f));
      expect([r.width, r.height, r.descriptor.length, r.dhash.length]).toEqual([120, 80, 56, 16]);
      expect(r.palette.length).toBeGreaterThan(0);
      expect(r.palette.length).toBeLessThanOrEqual(6);
      expect(Math.min(...r.palette.map((p) => hexDistance(p.hex, "e8552a")))).toBeLessThan(0.08);
    }
  });

  it("refuses what is not a picture", async () => {
    await expect(withTempFile(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), (f) => pixelStage(f))).rejects.toBeInstanceOf(BadMediaError);
    await expect(withTempFile(new Uint8Array(4000).fill(7), (f) => pixelStage(f))).rejects.toBeInstanceOf(BadMediaError);
  });

  it("analyses query bytes with the model, and without it keeps the pixel features", async () => {
    const img = syntheticImage("E8552A", "F2A03C");
    setOllamaTransport(fakeOllama().transport);
    const f = await analyzeImageBytes(img);
    expect([f.caption?.title, f.embedding?.length, f.version]).toEqual(["Sunset over a calm ocean", 16, 1]);
    setOllamaTransport(fakeOllama({ down: () => true }).transport);
    const g = await analyzeImageBytes(img);
    expect([g.caption, g.embedding, g.palette]).toEqual([null, null, f.palette]);
  });
});
