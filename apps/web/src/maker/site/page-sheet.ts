import sharp from "sharp";
import { ExportLimitError, type PageLike } from "@stash/maker/export";
import { SITE_SHEET_STOPS_MAX } from "@stash/schema";
import type { SiteFacts } from "./position";

/** Longest side of the sheet. An agent judges small type and spacing from it, so it is larger than other views. */
export const SHEET_SIDE = 1568;
const GAP = 12, STEP = 0.9;
/** A band this tall with nothing in it is a stretch of page that shows the visitor nothing. */
const EMPTY_SHARE = 0.4, ROWS = 90, COLUMNS = 64, FLAT = 5;

export type PageSheet = { bytes: Buffer; facts: SiteFacts };

/** Height of the tallest run of rows with nothing in them, as a share of the picture. */
export async function emptyBand(shot: Buffer): Promise<number> {
  const grey = await sharp(shot).greyscale().resize(COLUMNS, ROWS, { fit: "fill" }).raw().toBuffer();
  let run = 0, longest = 0;
  for (let y = 0; y < ROWS; y++) {
    const row = grey.subarray(y * COLUMNS, (y + 1) * COLUMNS);
    run = Math.max(...row) - Math.min(...row) <= FLAT ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest / ROWS;
}

/** What the pictures left out, for a page too long for overlapping stops within the time a view may take. */
function unseen(travel: number, stops: number, height: number): string | undefined {
  const apart = stops > 1 ? travel / (stops - 1) : 0;
  if (Math.round(apart) <= height) return undefined;
  const gaps = Array.from({ length: stops - 1 }, (_, i) => `${Math.round(apart * i + height)} to ${Math.round(apart * (i + 1))}`);
  return `This page is too long to picture in full. These parts, in px from the top, are in no picture and were not checked: ${gaps.join(", ")}. Say so instead of calling the whole page checked.`;
}

/** How many times sharper than the window a sheet needs its pictures, so the few in a closer look are not blown up. */
export const sheetScale = (width: number, close?: readonly number[]) => (close && width < 800 ? 2 : 1);

/**
 * Scrolls the page top to bottom the way a visitor does and puts one picture per stop on a single sheet. With `close`,
 * only those stops (counted from 1) are on it, in page order and near full size.
 */
export async function pageSheet(page: PageLike, view: { width: number; height: number }, close?: readonly number[]): Promise<PageSheet> {
  if (!page.evaluate) throw new ExportLimitError("site inspection unavailable");
  const size = (await page.evaluate(async () => {
    await document.fonts.ready;
    return { height: document.documentElement.scrollHeight, viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth };
  }, undefined)) as { height: number; viewport: number; scrollWidth: number };
  const travel = Math.max(0, size.height - view.height), stops = Math.min(SITE_SHEET_STOPS_MAX, Math.ceil(travel / (view.height * STEP)) + 1);
  const wanted = close ? [...new Set(close)].sort((a, b) => a - b) : Array.from({ length: stops }, (_, i) => i + 1);
  if (wanted.at(-1)! > stops) throw new ExportLimitError(`at this width the page has ${stops} stop${stops === 1 ? "" : "s"}`);
  const shots: Buffer[] = [];
  for (let i = 0; i < stops; i++) {
    await page.evaluate(async (top: number) => {
      const from = scrollY;
      for (let k = 1; k <= 4; k++) { scrollTo({ top: from + ((top - from) * k) / 4, behavior: "instant" }); await new Promise(requestAnimationFrame); }
      const clips = Array.from(document.querySelectorAll<HTMLVideoElement>("video[data-sc-scrub]"));
      const until = performance.now() + 900, rest = performance.now() + 350;
      while (performance.now() < rest || (performance.now() < until && clips.some((v) => v.seeking))) await new Promise(requestAnimationFrame);
    }, stops === 1 ? 0 : (travel * i) / (stops - 1));
    if (wanted.includes(i + 1)) shots.push(await page.screenshot({ type: "jpeg", quality: 80, fullPage: false, timeout: 12_000 }));
  }
  const wide = view.width > view.height, columns = Math.min(shots.length, close ? (wide ? 2 : 4) : wide ? 3 : 6), rows = Math.ceil(shots.length / columns);
  const width = Math.floor(Math.min(view.width * sheetScale(view.width, close), (SHEET_SIDE - GAP * (columns + 1)) / columns, (((SHEET_SIDE - GAP * (rows + 1)) / rows) * view.width) / view.height));
  const height = Math.round((width * view.height) / view.width);
  const tiles = await Promise.all(shots.map(async (shot, i) => ({
    input: await sharp(shot).resize(width, height, { fit: "fill" }).toBuffer(),
    left: GAP + (i % columns) * (width + GAP), top: GAP + Math.floor(i / columns) * (height + GAP),
  })));
  const bytes = await sharp({ create: { width: columns * (width + GAP) + GAP, height: rows * (height + GAP) + GAP, channels: 3, background: "#808080" } }).composite(tiles).jpeg({ quality: 78 }).toBuffer();
  const note = unseen(travel, stops, view.height);
  const empty = (await Promise.all(shots.map(emptyBand))).flatMap((share, i) => (share >= EMPTY_SHARE ? [{ stop: wanted[i]!, percent: Math.round(share * 100) }] : []));
  return {
    bytes,
    facts: {
      viewport: size.viewport, scrollWidth: size.scrollWidth, ...(size.scrollWidth > size.viewport ? { overflow: `index overflows ${size.viewport} by ${size.scrollWidth - size.viewport} px` } : {}),
      progress: null, travel, ...(note ? { note } : {}), counts: [], stops, screensTall: Math.round((size.height / view.height) * 10) / 10, empty,
    },
  };
}
