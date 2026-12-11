/**
 * Full-page capture helper of the site benchmark. Entry reveals (`data-sc-in`) fire once, when the element is scrolled
 * into view; a full-page shot taken at the top shows them blank although a visitor sees them. Scroll down the page once
 * in half-screen steps (instant jumps: the runtime's stylesheet turns smooth scrolling on), reach the very bottom,
 * return to the top and wait until no reveal is pending (a staggered list can take seconds),
 * then take the full shot.
 */
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Runs in the page: reveal transitions still running or waiting on their delay (`data-sc-in`, `data-sc-stagger` children). */
const PENDING = `document.getAnimations().filter((a) => a instanceof CSSTransition && a.playState === "running"
  && a.effect?.target instanceof Element && (a.effect.target.matches("[data-sc-in]") || a.effect.target.parentElement?.matches("[data-sc-stagger]"))).length`;

/**
 * Scroll an open Playwright page through once and back to the top, then wait for every reveal to finish (at least
 * `minMs`, at most `capMs`). Returns how long it waited and how many reveals were still pending at the cap.
 */
export async function scrollThrough(page, { stepMs = 60, minMs = 800, capMs = 6000, pollMs = 100 } = {}) {
  const { height, view } = await page.evaluate("({ height: document.documentElement.scrollHeight, view: window.innerHeight })");
  const step = Math.max(Math.floor(view / 2), 1);
  for (let y = step; y < height; y += step) {
    await page.evaluate(`window.scrollTo({ top: ${y}, behavior: "instant" })`);
    await sleep(stepMs);
  }
  // The last pixels matter: a reveal near the page end fires only there. Jump to the bottom and confirm arrival.
  let atBottom = false;
  for (let i = 0; i < 5 && !atBottom; i++) {
    atBottom = await page.evaluate(`(window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }),
      window.scrollY >= document.documentElement.scrollHeight - window.innerHeight - 1)`);
    await sleep(stepMs);
  }
  await page.evaluate(`window.scrollTo({ top: 0, behavior: "instant" })`);
  const start = Date.now();
  await sleep(minMs);
  let pending = await page.evaluate(PENDING);
  while (pending > 0 && Date.now() - start < capMs) {
    await sleep(pollMs);
    pending = await page.evaluate(PENDING);
  }
  return { waitedMs: Date.now() - start, pending, atBottom };
}
