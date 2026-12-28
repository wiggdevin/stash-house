// Synthetic pictures for the taste tests: two looks that share neither colour nor layout, and what lies between them.
import { crc32, deflateSync } from "node:zlib";
import { FRAME_SIDE } from "@/insights-server/vision";

type Rgb = [number, number, number];
/** One 64x64 rgb24 frame, painted by a function of the pixel's place in 0..1. */
export const frame = (paint: (x: number, y: number) => Rgb): Uint8Array => {
  const out = new Uint8Array(FRAME_SIDE ** 2 * 3);
  for (let y = 0; y < FRAME_SIDE; y++) for (let x = 0; x < FRAME_SIDE; x++) out.set(paint(x / FRAME_SIDE, y / FRAME_SIDE), (y * FRAME_SIDE + x) * 3);
  return out;
};
/** Orange bands on the left half, a little different for each n. */
export const warm = (n: number) => frame((x) => (x < 0.45 + (n % 5) / 50 ? [235 - n, 120 + n, 40] : [70 + n, 25, 10]));
/** Pale blue over deep blue, a little different for each n. */
export const cool = (n: number) => frame((_, y) => (y < 0.45 + (n % 5) / 50 ? [170 - n, 205, 240 - n] : [15, 40 + n, 120]));
/** Halfway between warm and cool at every pixel. */
export const between = () => { const a = warm(0), b = cool(0); return a.map((v, i) => Math.round((v + b[i]!) / 2)); };

export function png(rgb: Uint8Array): Uint8Array {
  const row = FRAME_SIDE * 3, raw = Buffer.alloc((row + 1) * FRAME_SIDE), head = Buffer.alloc(13);
  for (let y = 0; y < FRAME_SIDE; y++) raw.set(rgb.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  head.writeUInt32BE(FRAME_SIDE, 0); head.writeUInt32BE(FRAME_SIDE, 4); head.set([8, 2, 0, 0, 0], 8);
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); out.set(body, 4); out.writeUInt32BE(crc32(body), body.length + 4); return out; };
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}
