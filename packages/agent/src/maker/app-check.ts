/** `part` marks a replaced section, which is judged on its type and lettering only. */
type Screen = { path: string; html: string; part?: boolean };

const BIG_TYPE = 40;
const WARPED = /(?:^|[\s"'])-?(?:[a-z-]+:)*(?:-?skew-[xy]-|-?rotate-[xy]-|perspective-|-?scale-[xy]-|\[transform:[^\]]*(?:skew|matrix|perspective|rotate[XY]|scale[XY]))/i;
const NAMED_SIZES: Record<string, number> = { "5xl": 48, "6xl": 60, "7xl": 72, "8xl": 96, "9xl": 128 };

/** What keeps a phone screen from looking like an iPhone app, as far as its HTML can tell. Each line names its screen. */
export function appProblems(screens: readonly Screen[]): string[] {
  const out: string[] = [];
  for (const { path, html, part } of screens) {
    const say = (what: string) => out.push(`${part ? "section" : "screen"} "${path}": ${what}`);
    if (WARPED.test(html)) say("slanted, stretched, mirrored or perspective parts; an app sets its words straight and at one width");
    const sizes = [...html.matchAll(/(?<![\w-])text-(?:\[(\d+(?:\.\d+)?)px\]|(5xl|6xl|7xl|8xl|9xl)(?![\w-]))/g)].map((m) => (m[1] ? Number(m[1]) : NAMED_SIZES[m[2]!]!));
    // An icon's size is a text size too, and a large play button is fine.
    const icons = new Set([...html.matchAll(/ios-icon[^"]*?text-\[(\d+(?:\.\d+)?)px\]/g)].map((m) => Number(m[1])));
    const big = Math.max(0, ...sizes.filter((n) => !icons.has(n))), small = Math.min(99, ...sizes);
    if (big > BIG_TYPE) say(`type at ${big}px reads as a poster; the largest title in an app is 34 to ${BIG_TYPE}px`);
    if (small < 10) say(`type at ${small}px is too small to read; 10px is the least, for tab labels only`);
    if (part) continue;
    if (!/h-\[844px\]/.test(html)) say("its root is not 844px high, so it does not fill the phone");
    if (!html.includes("ios-icon")) say("no icons; controls and rows need them to look tappable");
    if (path !== "index" && !/<nav[\s>]/.test(html) && !/>\s*(?:chevron_left|xmark|arrow_left)[a-z_]*\s*</.test(html)) say("no way back: add a back or close button, or the tab bar");
  }
  return out.length ? [...out, "fix these screens with change_site before you show the app, unless the user asked for that look"] : [];
}
