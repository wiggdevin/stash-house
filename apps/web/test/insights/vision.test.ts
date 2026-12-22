// @vitest-environment node
import { describe, expect, it } from "vitest";
import { cosine, descriptorSimilarity, dhash, FRAME_SIDE, hamming, hexDistance, hexToOklab, kmeansPalette, nearColorDistance, oklabToHex, paletteSimilarity, VISUAL_DESCRIPTOR_LENGTH, visualDescriptor } from "@/insights-server/vision";

/** A FRAME_SIDE square frame: left half one colour, right half another. */
function halves(a: [number, number, number], b: [number, number, number], split = 0.5): Uint8Array {
  const f = new Uint8Array(FRAME_SIDE * FRAME_SIDE * 3);
  for (let i = 0; i < FRAME_SIDE * FRAME_SIDE; i++) f.set(i % FRAME_SIDE < FRAME_SIDE * split ? a : b, i * 3);
  return f;
}

describe("vision math", () => {
  it("round-trips colours through OKLab and measures perceived distance", () => {
    for (const hex of ["e8552a", "1abc9c", "000000", "ffffff", "3355ff"]) expect(oklabToHex(hexToOklab(hex))).toBe(hex);
    expect(hexDistance("e8552a", "e0602f")).toBeLessThan(0.05);
    expect(hexDistance("e8552a", "1abc9c")).toBeGreaterThan(0.2);
  });

  it("k-means finds the two colours with their weights, deterministically, at most six", () => {
    const f = halves([232, 85, 42], [26, 188, 156], 0.75), p = kmeansPalette(f);
    expect(p.map((c) => c.hex)).toEqual(["e8552a", "1abc9c"]);
    expect(p.map((c) => c.weight)).toEqual([0.75, 0.25]);
    expect(kmeansPalette(f)).toEqual(p);
    const noisy = new Uint8Array(FRAME_SIDE * FRAME_SIDE * 3).map((_, i) => (i * 7919) % 256);
    expect(kmeansPalette(noisy).length).toBeLessThanOrEqual(6);
  });

  it("descriptor, dHash and similarity tell like from unlike", () => {
    const a = halves([232, 85, 42], [240, 160, 60]), b = halves([224, 96, 47], [242, 160, 60]), c = halves([26, 188, 156], [20, 40, 160]);
    expect(visualDescriptor(a)).toHaveLength(VISUAL_DESCRIPTOR_LENGTH);
    expect(descriptorSimilarity(visualDescriptor(a), visualDescriptor(b))).toBeGreaterThan(descriptorSimilarity(visualDescriptor(a), visualDescriptor(c)));
    expect(dhash(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(hamming(dhash(a), dhash(b))).toBeLessThanOrEqual(hamming(dhash(a), dhash(c)));
    const pa = kmeansPalette(a), pb = kmeansPalette(b), pc = kmeansPalette(c);
    expect(paletteSimilarity(pa, pb)).toBeGreaterThan(0.6);
    expect(paletteSimilarity(pa, pc)).toBeLessThan(0.2);
    expect([cosine([1, 0], [1, 0]), cosine([1, 0], [0, 1]), cosine([0, 0], [1, 1])]).toEqual([1, 0, 0]);
  });

  it("near colour: close swatches rank by distance, far ones never match", () => {
    const pal = [{ hex: "e8552a", weight: 0.6 }, { hex: "1abc9c", weight: 0.4 }];
    expect(nearColorDistance("e8552a", pal)).toBeLessThan(nearColorDistance("d04020", pal));
    expect(nearColorDistance("3355ff", pal)).toBe(Infinity);
  });
});
