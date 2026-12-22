// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeImageBytes } from "@/insights-server/analyze";
import { setOllamaTransport } from "@/insights-server/ollama";
import { BadMediaError, captionJpeg, withTempFile, pixelStage } from "@/insights-server/pixels";
import { hexDistance } from "@/insights-server/vision";
import { fakeOllama, syntheticImage } from "./fake-ollama";

afterEach(() => setOllamaTransport(null));

// 128x128, left half #1A4FBC, right half #E8552A, made with avifenc: cut into 2x2 tiles, half transparent, and both.
const AVIF = {
  tiles: "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAHabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAFZpbG9jAAAAAEQAAAUAAQAAAAEAAAICAAAACAACAAAAAQAAAgoAAAAsAAMAAAABAAACNgAAACsABAAAAAEAAAIKAAAALAAFAAAAAQAAAjYAAAArAAAAkGlpbmYAAAAAAAUAAAAaaW5mZQIAAAAAAQAAZ3JpZENvbG9yAAAAABppbmZlAgAAAQACAABhdjAxQ29sb3IAAAAAGmluZmUCAAABAAMAAGF2MDFDb2xvcgAAAAAaaW5mZQIAAAEABAAAYXYwMUNvbG9yAAAAABppbmZlAgAAAQAFAABhdjAxQ29sb3IAAAAAIGlyZWYAAAAAAAAAFGRpbWcAAQAEAAIAAwAEAAUAAACZaXBycAAAAF9pcGNvAAAAFGlzcGUAAAAAAAAAgAAAAIAAAAAQcGl4aQAAAAADCAgIAAAAE2NvbHJuY2x4AAEADQAGgAAAABRpc3BlAAAAAAAAAEAAAABAAAAADGF2MUOBIAAAAAAAMmlwbWEAAAAAAAAABQABAwECAwACBAQChQMAAwQEAoUDAAQEBAKFAwAFBAQChQMAAABnbWRhdAAAAQEAgACAEgAKCTgVf/2kBDQaQDIdF4JjBMJJJJMoAAAAwhApoio8PR1ARiisG660YkASAAoJOBV//aQENBpAMhwXgmMEwkkkkygAAADCECmiPOryWUgZd2mjtGJA",
  clear: "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAGGbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAHHAAAAPwACAAAAAQAAAa4AAAAZAAAAQmlpbmYAAAAAAAIAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAACAABhdjAxQWxwaGEAAAAAGmlyZWYAAAAAAAAADmF1eGwAAgABAAEAAADDaXBycAAAAJ1pcGNvAAAAFGlzcGUAAAAAAAAAgAAAAIAAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAAAAAAE2NvbHJuY2x4AAEADQAGgAAAAA5waXhpAAAAAAEIAAAADGF2MUOBABwAAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1zOmF1eGlsaWFyeTphbHBoYQAAAAAeaXBtYQAAAAAAAAACAAEEAQKDBAACBAEFhgcAAABgbWRhdBIACgYYGb//YVAyDRGQBhhAvMzxMo8R0WASAAoJOBm//2kBDQaQMjAR4JjBMJJJJMoAAAAAwhApoio8PR1ARiisG660Yg22xeALQPwVLBLcf2TsCe5Yv+Q=",
  both: "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAM4bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAJxpbG9jAAAAAEQAAAoAAQAAAAEAAANgAAAACAACAAAAAQAAA30AAAAsAAMAAAABAAADqQAAACsABAAAAAEAAAN9AAAALAAFAAAAAQAAA6kAAAArAAYAAAABAAADYAAAAAgABwAAAAEAAANoAAAAFQAIAAAAAQAAA2gAAAAVAAkAAAABAAADaAAAABUACgAAAAEAAANoAAAAFQAAARJpaW5mAAAAAAAKAAAAGmluZmUCAAAAAAEAAGdyaWRDb2xvcgAAAAAaaW5mZQIAAAEAAgAAYXYwMUNvbG9yAAAAABppbmZlAgAAAQADAABhdjAxQ29sb3IAAAAAGmluZmUCAAABAAQAAGF2MDFDb2xvcgAAAAAaaW5mZQIAAAEABQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAAGAABncmlkQWxwaGEAAAAAGmluZmUCAAABAAcAAGF2MDFBbHBoYQAAAAAaaW5mZQIAAAEACAAAYXYwMUFscGhhAAAAABppbmZlAgAAAQAJAABhdjAxQWxwaGEAAAAAGmluZmUCAAABAAoAAGF2MDFBbHBoYQAAAABCaXJlZgAAAAAAAAAUZGltZwABAAQAAgADAAQABQAAABRkaW1nAAYABAAHAAgACQAKAAAADmF1eGwABgABAAEAAAENaXBycAAAALFpcGNvAAAAFGlzcGUAAAAAAAAAgAAAAIAAAAAQcGl4aQAAAAADCAgIAAAAE2NvbHJuY2x4AAEADQAGgAAAABRpc3BlAAAAAAAAAEAAAABAAAAADGF2MUOBIAAAAAAADnBpeGkAAAAAAQgAAAA4YXV4QwAAAAB1cm46bXBlZzptcGVnQjpjaWNwOnN5c3RlbXM6YXV4aWxpYXJ5OmFscGhhAAAAAAxhdjFDgQAcAAAAAFRpcG1hAAAAAAAAAAoAAQMBAgMAAgQEAoUDAAMEBAKFAwAEBAQChQMABQQEAoUDAAYDAQYHAAcEBAaIBwAIBAQGiAcACQQEBogHAAoEBAaIBwAAAHxtZGF0AAABAQCAAIASAAoGGBV//YVAMgkWQBhhALzM8YASAAoJOBV//aQENBpAMh0XgmMEwkkkkygAAADCECmiKjw9HUBGKKwbrrRiQBIACgk4FX/9pAQ0GkAyHBeCYwTCSSSTKAAAAMIQKaI86vJZSBl3aaO0YkA=",
};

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

  // Saved files keep their extension, and ffmpeg weighs it: a .jpg was read by a demuxer the bounds refuse.
  it("decodes a saved file under any name, right or wrong for its type", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-pixels-test-"));
    try {
      for (const [name, format] of [["a.jpg", "jpg"], ["a.jpeg", "jpg"], ["a.JPG", "jpg"], ["%03d.jpg", "jpg"], ["wrong.png", "jpg"], ["wrong.webp", "jpg"], ["a.png", "png"], ["wrong.jpg", "png"]] as const) {
        const file = join(dir, name);
        writeFileSync(file, syntheticImage("E8552A", "1ABC9C", "120x80", format));
        await expect(pixelStage(file), name).resolves.toMatchObject({ width: 120, height: 80 });
        expect((await captionJpeg(file)).length, name).toBeGreaterThan(100);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // ffmpeg assembles these from several streams: one stream alone is a corner of the tiled ones.
  it("reads an AVIF whole when it is cut into tiles, has transparency, or both", async () => {
    for (const [name, data] of Object.entries(AVIF)) {
      const { r, jpeg } = await withTempFile(new Uint8Array(Buffer.from(data, "base64")), async (f) => ({ r: await pixelStage(f), jpeg: await captionJpeg(f) }));
      expect([r.width, r.height], name).toEqual([128, 128]);
      const seen = await withTempFile(jpeg, (f) => pixelStage(f));
      expect([seen.width, seen.height], name).toEqual([128, 128]);
      for (const hex of ["1a4fbc", "e8552a"]) for (const p of [r.palette, seen.palette]) {
        expect(Math.min(...p.map((c) => hexDistance(c.hex, hex))), `${name} ${hex}`).toBeLessThan(0.08);
      }
    }
  });

  it("reads a picture larger than a video frame may be, and refuses one past its own limit", async () => {
    const big = await withTempFile(syntheticImage("E8552A", "1ABC9C", "5000x5000", "jpg"), async (f) => ({ r: await pixelStage(f), jpeg: await captionJpeg(f) }));
    expect([big.r.width, big.r.height, big.jpeg.length > 100]).toEqual([5000, 5000, true]);
    await expect(withTempFile(syntheticImage("E8552A", "1ABC9C", "8200x8200", "jpg"), (f) => pixelStage(f))).rejects.toBeInstanceOf(BadMediaError);
  }, 30_000);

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
