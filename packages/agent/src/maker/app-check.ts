/** `part` marks a piece of a screen (an added section, new classes), which is judged on its type and lettering only. */
export type Screen = { path: string; html: string; part?: boolean };

const BIG_TYPE = 40;
const WARPED = /(?:^|\s)-?(?:[a-z-]+:)*(?:-?skew-[xy]-|-?rotate-[xy]-|perspective-|-?scale-[xy]-|\[transform:\S{0,200}?(?:skew|matrix|perspective|rotate[XY]|scale[XY]))/i;
const SIZE = /(?:^|\s)(?:[a-z-]+:)*!?text-(?:\[(\d+(?:\.\d+)?)px\]|(5xl|6xl|7xl|8xl|9xl))(?=[!/\s]|$)/g;
const NAMED_SIZES: Record<string, number> = { "5xl": 48, "6xl": 60, "7xl": 72, "8xl": 96, "9xl": 128 };
const TAG = /<([a-z][a-z0-9]*)((?:\s+[^\s"'<>=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*)\s*\/?>/gi;
const CLASS = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const ICON = /(?:^|\s)!?ios-icon!?(?=\s|$)/;
/** A bar with something to tap, a back or close icon, or a control that says so. */
const WAY_BACK = [
  /<nav[\s>][^]{0,8000}?<(?:a|button)[\s>]/i,
  />\s*(?:chevron_left|xmark|arrow_left)[a-z_]*\s*</,
  /aria-label\s*=\s*["'](?:go )?(?:back|close|cancel|done|dismiss)\b/i,
  /<(?:a|button)\b[^<>]*>\s*(?:<span\b[^<>]*>\s*)?(?:back|close|cancel|done)\s*</i,
];

/** A scene that plays as the visitor scrolls is taller than the phone by design, and its stage fills it. */
const SCROLL_SCENE = /^\s*<[a-z][a-z0-9]*\b[^<>]*\sdata-sc-act\s*=\s*["'](?:scrub|pin)["']/i;

/** What keeps a phone screen from looking like an iPhone app, as far as its HTML can tell. Each line names its screen. */
export function appProblems(screens: readonly Screen[]): string[] {
  const out: string[] = [];
  for (const { path, html, part } of screens) {
    const say = (what: string) => out.push(`${part ? "part" : "screen"} "${path}": ${what}`);
    let big = 0, small = 99, warped = false, icons = false, full = false;
    for (const [, , attrs] of html.matchAll(TAG)) {
      const m = CLASS.exec(attrs ?? ""), classes = m?.[1] ?? m?.[2];
      if (!classes) continue;
      warped ||= WARPED.test(classes);
      full ||= classes.split(/\s+/).includes("h-[844px]");
      // An icon's size is a text size too, and a large play button is fine.
      if (ICON.test(classes)) { icons = true; continue; }
      for (const s of classes.matchAll(SIZE)) { const n = s[1] ? Number(s[1]) : NAMED_SIZES[s[2]!]!; big = Math.max(big, n); small = Math.min(small, n); }
    }
    if (warped) say("slanted, stretched, mirrored or perspective parts; an app sets its words straight and at one width");
    if (big > BIG_TYPE) say(`type at ${big}px reads as a poster; the largest title in an app is 34 to ${BIG_TYPE}px (an icon may be larger)`);
    if (small < 10) say(`type at ${small}px is too small to read; 10px is the least, for tab labels only`);
    if (part) continue;
    if (!full && !SCROLL_SCENE.test(html)) say("its root is not 844px high, so it does not fill the phone");
    if (!icons) say("no icons; controls and rows need them to look tappable");
    if (path !== "index" && !WAY_BACK.some((re) => re.test(html))) say("no way back: add a back or close button, or the tab bar");
  }
  return out.length ? [...out, "fix these screens with change_site before you show the app, unless the user asked for that look"] : [];
}
