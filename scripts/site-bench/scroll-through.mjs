/** Scroll through a Playwright page once to trigger entry reveals, return to top, and wait for transitions. */
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const PENDING = `document.getAnimations().filter((a) => a instanceof CSSTransition && a.playState === "running"
  && a.effect?.target instanceof Element && (a.effect.target.matches("[data-sc-in]") || a.effect.target.parentElement?.matches("[data-sc-stagger]"))).length`;

export async function scrollThrough(page, { stepMs = 60, minMs = 800, capMs = 6000, pollMs = 100 } = {}) {
  const { height, view } = await page.evaluate("({ height: document.documentElement.scrollHeight, view: window.innerHeight })");
  const step = Math.max(Math.floor(view / 2), 1);
  for (let y = step; y < height; y += step) { await page.evaluate(`window.scrollTo({ top: ${y}, behavior: "instant" })`); await sleep(stepMs); }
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
  while (pending > 0 && Date.now() - start < capMs) { await sleep(pollMs); pending = await page.evaluate(PENDING); }
  return { waitedMs: Date.now() - start, pending, atBottom };
}
