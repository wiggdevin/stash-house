import sharp, { type OverlayOptions } from "sharp";
import { ExportLimitError, type PageLike } from "@stash/maker/export";
import { SITE_CLOSE_STOPS_MAX, SITE_SHEET_STOPS_MAX } from "@stash/schema";
import { MOTION_OFF_UNFINISHED, motionOffProblems } from "./motion-off";
import type { SiteFacts } from "./position";
import { finishEntrances, SETTLE_MS, settlePage, SHEET_SETTLE_MS } from "./settle";

/** Longest side of the sheet. An agent judges small type and spacing from it, so it is larger than other views. */
export const SHEET_SIDE = 1568;
const GAP = 12, STEP = 0.9;
/** Under what one view may send (VIEW_MAX_BYTES), so a busy page never costs a look and shows nothing. */
export const SHEET_MAX_BYTES = 1_400_000;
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

/** The stops a slow page left no time for, and how to look at them. */
const unreached = (done: number, wanted: readonly number[], stops: number): string =>
  `The page was slow, so the time ran out: only ${done === 1 ? `stop ${wanted[0]} is` : `stops ${wanted.slice(0, done).join(", ")} are`} pictured, of ${stops}. Not seen: ${wanted.slice(done).join(", ")}. Look at those with site.stops, at most ${SITE_CLOSE_STOPS_MAX} in a call, or say they were not checked.`;

/** How many times sharper than the window a sheet needs its pictures, so the few in a closer look are not blown up. */
export const sheetScale = (width: number, close?: readonly number[]) => (close && width < 800 ? 2 : 1);

type SheetGrid = { columns: number; width: number; height: number };

/** The widest a picture can be on a sheet of `count`, and how many go side by side to get there. */
export function sheetGrid(count: number, view: { width: number; height: number }, scale = 1, side = SHEET_SIDE): SheetGrid {
  let best = { columns: 1, width: 0, height: 0 };
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const width = Math.floor(Math.min(view.width * scale, (side - GAP * (columns + 1)) / columns, (((side - GAP * (rows + 1)) / rows) * view.width) / view.height));
    if (width >= best.width) best = { columns, width, height: Math.round((width * view.height) / view.width) };
  }
  return best;
}

/** Lays pictures of one size on a grey sheet, left to right then down. */
export const laySheet = (pictures: readonly OverlayOptions[], { columns, width, height }: SheetGrid) =>
  sharp({ create: { width: columns * (width + GAP) + GAP, height: Math.ceil(pictures.length / columns) * (height + GAP) + GAP, channels: 3, background: "#808080" } })
    .composite(pictures.map((p, i) => ({ ...p, left: GAP + (i % columns) * (width + GAP), top: GAP + Math.floor(i / columns) * (height + GAP) })))
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });

/** The sheet as a JPEG that fits in one view: softer first, then smaller. */
export async function sheetJpeg(sheet: { data: Buffer; info: { width: number; height: number } }, maxBytes = SHEET_MAX_BYTES): Promise<Buffer> {
  const open = () => sharp(sheet.data, { raw: { width: sheet.info.width, height: sheet.info.height, channels: 3 } });
  let bytes = Buffer.alloc(0);
  for (const quality of [78, 64, 50]) if ((bytes = await open().jpeg({ quality }).toBuffer()).byteLength <= maxBytes) return bytes;
  for (let share = 0.8; bytes.byteLength > maxBytes && share > 0.2; share *= 0.8) bytes = await open().resize(Math.round(sheet.info.width * share)).jpeg({ quality: 50 }).toBuffer();
  return bytes;
}

/** How long past `until` the checks after the last picture may take: the pictures are safe by then, and stay so. */
const LAST_CHECKS_MS = 2000;

/** What the work gives, or nothing when it is not done before `until`. Work that was not is left to end by itself. */
async function inTime<T>(work: Promise<T>, until: number): Promise<T | undefined> {
  if (until === Infinity) return work;
  let timer: NodeJS.Timeout | undefined;
  work.catch(() => undefined);
  try { return await Promise.race([work, new Promise<undefined>((done) => { timer = setTimeout(done, Math.max(0, until - performance.now()), undefined); })]); }
  finally { clearTimeout(timer); }
}

/**
 * Scrolls the page top to bottom the way a visitor does and puts one picture per stop on a single sheet. With `close`,
 * only those stops (counted from 1) are on it, in page order and near full size. Past `until` (performance.now) it stops
 * and lays the pictures it has, naming the stops it did not reach: a slow page costs some of the look, not all of it.
 */
export async function pageSheet(page: PageLike, view: { width: number; height: number }, close?: readonly number[], until = Infinity): Promise<PageSheet> {
  if (!page.evaluate) throw new ExportLimitError("site inspection unavailable");
  const measure = async () => (await page.evaluate!(() => ({ height: document.documentElement.scrollHeight, viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth }), undefined)) as { height: number; viewport: number; scrollWidth: number };
  // An entrance that grows something changes how tall the page is, so it has to be over before the stops are worked out.
  await finishEntrances(page);
  const size = await measure();
  const travel = Math.max(0, size.height - view.height), stops = Math.min(SITE_SHEET_STOPS_MAX, Math.ceil(travel / (view.height * STEP)) + 1);
  const wanted = close ? [...new Set(close)].sort((a, b) => a - b) : Array.from({ length: stops }, (_, i) => i + 1);
  if (wanted.at(-1)! > stops) throw new ExportLimitError(`at this width the page has ${stops} stop${stops === 1 ? "" : "s"}`);
  const shots: Buffer[] = [];
  let wait = SHEET_SETTLE_MS;
  // Every stop on the way is visited, because scrolling is what sets a page off. Nothing below the last one wanted is.
  const visit = async (i: number): Promise<true> => {
    await page.evaluate!(async (top: number) => {
      const from = scrollY;
      for (let k = 1; k <= 4; k++) { scrollTo({ top: from + ((top - from) * k) / 4, behavior: "instant" }); await new Promise(requestAnimationFrame); }
      const clips = Array.from(document.querySelectorAll<HTMLVideoElement>("video[data-sc-scrub]"));
      const until = performance.now() + 900, rest = performance.now() + 350;
      while (performance.now() < rest || (performance.now() < until && clips.some((v) => v.seeking))) await new Promise(requestAnimationFrame);
    }, stops === 1 ? 0 : (travel * i) / (stops - 1));
    if (!wanted.includes(i + 1)) return true;
    wait -= await settlePage(page, Math.max(0, Math.min(SETTLE_MS, wait)));
    shots.push(await page.screenshot({ type: "jpeg", quality: 80, fullPage: false, timeout: 12_000 }));
    return true;
  };
  // A picture that runs into its own limit ends the look the same way, once there is something to show.
  const tooSlow = (e: unknown): undefined => { if (shots.length && e instanceof Error && e.name === "TimeoutError") return undefined; throw e; };
  let slow = false;
  for (let i = 0; i < wanted.at(-1)! && !slow; i++) slow = !(await inTime(visit(i).catch(tooSlow), until));
  // A stop that was given up on may still finish; what it brings comes too late for this sheet.
  const taken = shots.slice(), shown = wanted.slice(0, taken.length), cut = taken.length < wanted.length;
  if (!taken.length) throw new ExportLimitError("the page was too slow to picture in time");
  // Something that enters from the side makes the page too wide until it has arrived.
  const last = until + LAST_CHECKS_MS, { viewport, scrollWidth } = (cut ? undefined : await inTime(measure(), last)) ?? size;
  const grid = sheetGrid(taken.length, view, sheetScale(view.width, close));
  const bytes = await sheetJpeg(await laySheet(await Promise.all(taken.map(async (shot) => ({ input: await sharp(shot).resize(grid.width, grid.height, { fit: "fill" }).toBuffer() }))), grid));
  // The sheet is made by now, and a check that goes wrong must not cost the picture.
  const note = [cut ? unreached(taken.length, wanted, stops) : undefined, unseen(travel, stops, view.height)].filter(Boolean).join(" ");
  const motionOff = close ? [] : cut ? [MOTION_OFF_UNFINISHED] : (await inTime(motionOffProblems(page).catch(() => [MOTION_OFF_UNFINISHED]), last)) ?? [MOTION_OFF_UNFINISHED];
  const empty = (await Promise.all(taken.map(emptyBand))).flatMap((share, i) => (share >= EMPTY_SHARE ? [{ stop: shown[i]!, percent: Math.round(share * 100) }] : []));
  return {
    bytes,
    facts: {
      viewport, scrollWidth, ...(scrollWidth > viewport ? { overflow: `index overflows ${viewport} by ${scrollWidth - viewport} px` } : {}),
      progress: null, travel, ...(note ? { note } : {}), counts: [], stops, ...(close || cut ? { shownStops: shown } : {}), screensTall: Math.round((size.height / view.height) * 10) / 10, empty,
      ...(motionOff.length ? { motionOff } : {}),
    },
  };
}
