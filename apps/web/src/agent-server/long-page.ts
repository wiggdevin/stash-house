import { stat } from "node:fs/promises";
import sharp from "sharp";
import { PICTURE_STOPS_MAX } from "@stash/schema";
import { laySheet, sheetGrid, sheetJpeg } from "@/maker/site/page-sheet";

/** Taller than this for its width is a page, not a screen: the tallest common phone screenshots are 20:9 (2.22). */
const LONG_RATIO = 2.25;
/** Up to this much taller than a view, the ordinary view still keeps two thirds of full size, and its text stays readable. */
const LONG_HEIGHT = 1.5;
const MAX_PIXELS = 100_000_000, SECONDS = 15;

/** A page cut into `stops` equal screens, top to bottom. `columns` is how many of them go side by side on a sheet. */
export interface LongPage { width: number; height: number; stops: number; columns: number }

/** The cut that makes the pictures on the whole sheet widest. No screen is taller than a closer look can show near full size. */
export function cutPage(width: number, height: number, side: number): LongPage | null {
  if (height <= width * LONG_RATIO || height <= side * LONG_HEIGHT) return null;
  const least = Math.ceil(height / Math.max(width, side));
  if (least > PICTURE_STOPS_MAX) return null;
  let best = { stops: 0, columns: 0, width: 0 };
  for (let stops = least; stops <= Math.min(least * 2, PICTURE_STOPS_MAX); stops++) {
    const grid = sheetGrid(stops, { width, height: height / stops }, 1, side);
    if (grid.width > best.width) best = { stops, columns: grid.columns, width: grid.width };
  }
  return best.width ? { width, height, stops: best.stops, columns: best.columns } : null;
}

const open = (file: string) => sharp(file, { limitInputPixels: MAX_PIXELS }).timeout({ seconds: SECONDS });
/** sharp cannot be stopped part way, so an ended run stops waiting for it; its own time limit ends the work. */
const unlessStopped = <T>(work: Promise<T>, signal?: AbortSignal): Promise<T> => (!signal ? work
  : Promise.race([work, new Promise<never>((_, reject) => { if (signal.aborted) reject(signal.reason); else signal.addEventListener("abort", () => reject(signal.reason), { once: true }); })]));

/** How a stored picture is cut when it is a long page, or null for any other picture or one this cannot read. */
export async function longPageOf(file: string, side: number, maxInputBytes: number): Promise<LongPage | null> {
  try {
    if ((await stat(file)).size > maxInputBytes) return null;
    const { width, height, orientation = 1 } = await sharp(file, { limitInputPixels: MAX_PIXELS }).metadata();
    // A picture stored turned would be decoded and turned whole again for every stop, so it stays an ordinary view.
    return orientation === 1 && width * height <= MAX_PIXELS ? cutPage(width, height, side) : null;
  } catch { return null; }
}

/** The whole page on one sheet, or with `wanted` only those stops, in page order and much larger. Always a new JPEG, with its own `columns`. */
export async function longPageSheet(file: string, page: LongPage, size: { side: number; maxBytes: number }, wanted?: readonly number[], signal?: AbortSignal): Promise<{ jpeg: Uint8Array; columns: number }> {
  signal?.throwIfAborted();
  const shown = wanted ?? Array.from({ length: page.stops }, (_, i) => i + 1);
  const edge = (stop: number) => Math.round((stop * page.height) / page.stops);
  const { columns, width } = sheetGrid(shown.length, { width: page.width, height: page.height / page.stops }, 1, size.side);
  const height = Math.max(1, Math.floor((width * page.height) / page.stops / page.width));
  /** The stops after `from`, up to and including `to`, one under the other. */
  const strip = (from: number, to: number) => open(file).extract({ left: 0, top: edge(from), width: page.width, height: edge(to) - edge(from) })
    .resize(width, height * (to - from), { fit: "fill" }).flatten({ background: "#ffffff" }).toColourspace("srgb").raw().toBuffer();
  const work = async () => {
    const screens: Buffer[] = [];
    if (wanted) {
      // One at a time, so stops far apart never bring in the page between them.
      for (const stop of wanted) { signal?.throwIfAborted(); screens.push(await strip(stop - 1, stop)); }
    } else {
      // One pass over the page however many stops there are; each is then a run of whole rows.
      const whole = await strip(0, page.stops), bytes = width * height * 3;
      for (const stop of shown) screens.push(whole.subarray((stop - 1) * bytes, stop * bytes));
    }
    const pictures = screens.map((input) => ({ input, raw: { width, height, channels: 3 as const } }));
    return sheetJpeg(await laySheet(pictures, { columns, width, height }), size.maxBytes);
  };
  return { jpeg: new Uint8Array(await unlessStopped(work(), signal)), columns };
}
