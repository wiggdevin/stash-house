import { ExportLimitError, type PageLike } from "@stash/maker/export";

/** Longest one picture waits for entrances the site runtime is still playing. */
export const SETTLE_MS = 1500;
/** The same for a whole-page sheet, over all its stops: a sheet of twelve has to fit in the time one render may take. */
export const SHEET_SETTLE_MS = 3000;
/**
 * What the runtime starts and times itself (scrollcraft.css): the opacity and transform of reveals, of their staggered
 * children, and of a film's swap with its poster. Everything else it drives (cues, kinetic text, wipes, parallax, pans, counters in a scene) is worked out
 * from the scroll position and has no clock, so there is nothing to wait for and nothing here moves it.
 */
const RUNTIME_TIMED = "[data-sc-in], [data-sc-stagger] > *, video[data-sc-scrub], .sc-stage__poster";

/**
 * Brings a page to rest, as a visitor sees it once every entrance has arrived. The page's own finite CSS entrances jump to
 * their end. The runtime's, and its numbers that count up, are waited for, `waitMs` at most, and then jump too. Endless loops, scroll timelines, paused
 * effects and film time are left alone. Returns the ms it took.
 */
export const settlePage = (page: PageLike, waitMs = SETTLE_MS): Promise<number> => rest(page, waitMs);

/** Only the page's own entrances, without waiting for the runtime. Also works on a page whose scripts are off. */
export async function finishEntrances(page: PageLike): Promise<void> { await rest(page, null); }

async function rest(page: PageLike, waitMs: number | null): Promise<number> {
  if (!page.evaluate) throw new ExportLimitError("site inspection unavailable");
  return (await page.evaluate(async ({ timed, waitMs }: { timed: string; waitMs: number | null }) => {
    const from = performance.now();
    // With scripts off a page gets no animation frames, and waiting for one would never end.
    const scripts = !matchMedia("(scripting: none)").matches, started = new Set<Element>();
    await document.fonts.ready;
    // A counter outside a scene ticks on frames, not as a CSS effect. This is the runtime's own rule for when one starts.
    const watch = new IntersectionObserver((all) => all.forEach((e) => e.isIntersecting && started.add(e.target)), { rootMargin: "0px 0px -10% 0px", threshold: 0.5 });
    const ends = (c: Element) => c.getAttribute("data-sc-count")!.trim().split(/\s+/), decimals = (like = "") => (like.includes(".") ? like.length - like.indexOf(".") - 1 : 0);
    // A number has 100 decimals at most. Asked for more, the runtime fails and leaves the count as it stands on the page.
    const counters = scripts && waitMs !== null ? Array.from(document.querySelectorAll("[data-sc-count]")).filter((c) => !c.closest("[data-sc-act]") && decimals(ends(c)[1]) <= 100) : [];
    counters.forEach((c) => watch.observe(c));
    // The start (0) or end (1) of a count as the runtime writes it (formatNum): decimals as the end has them, and commas from 10,000 up even when it has none.
    const written = (c: Element, which: 0 | 1) => {
      const like = ends(c)[1] ?? "0", n = parseFloat((ends(c)[which] ?? "0").replace(/,/g, "")) || 0, text = n.toFixed(decimals(like));
      return like.includes(",") || Math.abs(n) >= 10_000 ? text.replace(/\B(?<!\.\d*)(?=(\d{3})+(?!\d))/g, ",") : text;
    };
    // One that began at an earlier stop may be half out of view by now, so being past its start counts too.
    const counting = () => counters.filter((c) => c.textContent !== written(c, 1) && (started.has(c) || c.textContent !== written(c, 0)));
    // Ending one entrance can start another (a colour handed down to a child), so look again until four frames in a row are
    // quiet, and give up after twelve rounds of ending things.
    try {
      for (let quiet = 0, rounds = 12; quiet < 4 && rounds > 0;) {
        if (scripts) await new Promise(requestAnimationFrame);
        const late = waitMs !== null && performance.now() - from >= waitMs;
        const running = counting();
        let ended = false, waiting = !late && running.length > 0;
        // The runtime goes on ticking and has no way to be told to stop, so its later writes to this element land nowhere.
        if (late) for (const c of running) {
          const end = (c.textContent = written(c, 1));
          Object.defineProperty(c, "textContent", { configurable: true, get: () => end, set: () => {} });
        }
        for (const a of document.getAnimations()) {
          const css = a instanceof CSSTransition, effect = a.effect as KeyframeEffect | null;
          if (!(css || a instanceof CSSAnimation) || !effect || a.playState !== "running" || a.timeline !== document.timeline || !Number.isFinite(effect.getComputedTiming().endTime)) continue;
          if (scripts && css && /^(opacity|transform)$/.test(a.transitionProperty) && !effect.pseudoElement && effect.target?.matches(timed) && !late) waiting ||= waitMs !== null;
          else if (a.playbackRate !== 0) { a.finish(); ended = true; } // at speed 0 it stands still and has no end to go to
        }
        if (ended) rounds--;
        quiet = ended || waiting ? 0 : quiet + 1;
      }
    } finally { watch.disconnect(); }
    return performance.now() - from;
  }, { timed: RUNTIME_TIMED, waitMs })) as number;
}
