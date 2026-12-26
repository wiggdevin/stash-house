/**
 * The open fonts a piece can carry with it. They are the unchanged files of an installed package, one for each script,
 * so a piece takes only the files its words need. To add a family, install its package and add its lines here.
 */
import type { MotionStudioSpec, MotionStudioStyle } from "@stash/schema";
import { readMotionMarkup, type MotionNode } from "./markup";

export interface MotionFont {
  family: string;
  /** Lower case: every name a spec may use for it. */
  names: readonly string[];
  /** The package with its files (in `files/`) and its licence. */
  package: string; licenceFile: string; licence: string;
  weight: readonly [number, number];
  /** `file` without the style and the ending. `range` is the unicode-range the package gives it. */
  scripts: readonly { file: string; range: string }[];
  /** The end of a file name for each style. A font without an italic file is leaned by the browser, about 14 degrees; see `leansUpright`. */
  ending: Readonly<{ normal: string; italic?: string }>;
  /** For the model that picks one. */
  goodFor: string;
}
/** The unicode-range the packages give each script. */
const RANGES = {
  "cyrillic-ext": "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F",
  cyrillic: "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116",
  "greek-ext": "U+1F00-1FFF",
  greek: "U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03FF",
  vietnamese: "U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB",
  "latin-ext": "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
  latin: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
} as const;
const UPRIGHT = { normal: "-wght-normal.woff2" }, BOTH = { ...UPRIGHT, italic: "-wght-italic.woff2" };
const open = (family: string, name: string, weight: MotionFont["weight"], ending: MotionFont["ending"], scripts: readonly (keyof typeof RANGES)[], goodFor: string): MotionFont => ({
  family, names: [family.toLowerCase(), `${family.toLowerCase()} variable`], package: `@fontsource-variable/${name}`, licenceFile: "LICENSE", licence: "SIL Open Font License 1.1",
  weight, ending, scripts: scripts.map((s) => ({ file: `${name}-${s}`, range: RANGES[s] })), goodFor,
});
/** The first is shown in place of a family that cannot travel, when the stack names no other of these. */
export const MOTION_FONTS: readonly MotionFont[] = [
  open("Inter", "inter", [100, 900], BOTH, ["cyrillic-ext", "cyrillic", "greek-ext", "greek", "vietnamese", "latin-ext", "latin"], "a plain sans with a tall x-height, for interfaces, running text and neutral headlines such as Helvetica or Arial"),
  open("League Spartan", "league-spartan", [100, 900], UPRIGHT, ["vietnamese", "latin-ext", "latin"], "a geometric sans with round o and c, for headlines such as Futura, heavy ones above all"),
  open("Sofia Sans Extra Condensed", "sofia-sans-extra-condensed", [1, 1000], BOTH, ["cyrillic-ext", "cyrillic", "greek", "latin-ext", "latin"], "a very narrow sans, for tall, tight headlines, prices and labels"),
  open("Playfair Display", "playfair-display", [400, 900], BOTH, ["cyrillic", "vietnamese", "latin-ext", "latin"], "a serif with thick and hairline strokes, for elegant headlines such as Didot or Bodoni"),
  open("JetBrains Mono", "jetbrains-mono", [100, 800], BOTH, ["cyrillic-ext", "cyrillic", "greek", "vietnamese", "latin-ext", "latin"], "letters all of one width, for code, terminals and technical labels"),
];

const bare = (family: string) => family.trim().replace(/^(["'])(.*)\1$/, "$2").toLowerCase();
const fontOf = (family: string): MotionFont | undefined => MOTION_FONTS.find((f) => f.names.includes(bare(family)));
const covers = (range: string, code: number): boolean => range.split(",").some((r) => { const [from, to = from] = r.slice(2).split("-").map((h) => parseInt(h, 16)); return code >= from! && code <= to!; });
const slug = (f: MotionFont) => f.names[0]!.replace(/[^a-z0-9]+/g, "-");

const inScope = (scope: string, name: string) => `${scope.replace(/[^a-z0-9-]/gi, "")}-${name}`;
/** The name a font has inside one piece, so that a page with a font of the same name keeps its own. */
export const ownFamily = (scope: string, f: MotionFont): string => inScope(scope, `font-${slug(f)}`);
/** The same for the files of a brand font. */
export const brandFamily = (scope: string, token: string): string => inScope(scope, token);

type Fonts = Pick<MotionStudioSpec, "styles" | "brand">;
type Asked = NonNullable<MotionStudioStyle["fontFamily"]>;
/** Names that stand for a kind of font. In quotes they are the name of a family. */
const GENERIC = /^(?:system-ui|ui-(?:sans-serif|serif|monospace|rounded)|(?:sans-)?serif|monospace|cursive|fantasy|math|emoji|fangsong|inherit|initial|unset|revert|revert-layer)$/i;
/**
 * What is drawn for a font of the spec: files the piece carries, and generic names. Any other family would be drawn only
 * where it is installed, so it is never asked for: the carried font of the stack takes its place, or the first one there is.
 * That first one also stands behind every other carried font, for the scripts they lack.
 */
function drawn(spec: Fonts, asked: Asked): { families: (MotionFont | { token: string } | { generic: string })[]; /** The family asked for first, when it is not drawn. */ missed?: { family: string; instead: string } } {
  const brand = spec.brand?.fonts ?? {}, own = typeof asked === "string" ? undefined : brand[asked.token], token = typeof asked !== "string" && own?.files?.length ? asked.token : undefined;
  const stack = (typeof asked === "string" ? asked : own?.stack ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  const read = stack.map((family) => {
    const font = fontOf(family), file = font ? undefined : Object.keys(brand).find((t) => brand[t]!.files?.length && bare(brand[t]!.stack.split(",")[0]!) === bare(family));
    return font ?? (file !== undefined ? { token: file } : GENERIC.test(family) ? { generic: family } : null);
  });
  const carried = read.find((f) => f && !("generic" in f)) ?? MOTION_FONTS[0]!, families = token === undefined ? read.map((f) => f ?? carried) : [{ token }, ...read.filter((f) => f !== null)], seen = new Set<string>();
  const last = families.findLastIndex((f) => "names" in f);
  if (last >= 0) families.splice(last + 1, 0, MOTION_FONTS[0]!);
  return {
    families: families.filter((f) => { const key = JSON.stringify("names" in f ? f.family : f); return !seen.has(key) && !!seen.add(key); }),
    ...(token === undefined && read.length && !read[0] ? { missed: { family: stack[0]!.replace(/^(["'])(.*)\1$/, "$2"), instead: "names" in carried ? carried.family : `the brand font "${(carried as { token: string }).token}"` } } : {}),
  };
}
/** The `font-family` of a part. */
export const familyCss = (spec: Fonts, scope: string, asked: Asked): string =>
  drawn(spec, asked).families.map((f) => ("generic" in f ? f.generic : `"${"token" in f ? brandFamily(scope, f.token) : ownFamily(scope, f)}"`)).join(",");

const askedIn = (spec: Fonts): Asked[] => [...new Map([...Object.values(spec.styles).flatMap((s) => (s.fontFamily === undefined ? [] : [s.fontFamily])), ...Object.keys(spec.brand?.fonts ?? {}).map((token) => ({ token }))].map((asked) => [JSON.stringify(asked), asked] as const)).values()];
/** The families a piece asks for first and cannot carry, each with the font shown in its place. */
export function fontsLeftBehind(spec: Fonts): { family: string; instead: string }[] {
  const left = new Map(askedIn(spec).flatMap((asked) => { const { missed } = drawn(spec, asked); return missed ? [[JSON.stringify(missed), missed] as const] : []; }));
  return [...left.values()];
}

export interface MotionFontNeed {
  /** The key to supply the file under, beside the keys of `motionAssets`. */
  key: string; font: MotionFont;
  /** In the package. */
  file: string; style: "normal" | "italic"; range: string; label: string;
}
/** The key to supply the text of a font's licence under. An export that holds the font holds this too. */
export const licenceKey = (f: MotionFont): string => `licence:${slug(f)}`;

const isFont = (f: ReturnType<typeof drawn>["families"][number]): f is MotionFont => "names" in f;
/** The font a part asks for itself, not one it takes from the part around it. */
const asks = (style: MotionStudioStyle | undefined): Asked | undefined => (typeof style?.fontFamily === "string" && /^\s*(?:inherit|unset|revert|revert-layer)\s*$/i.test(style.fontFamily) ? undefined : style?.fontFamily);
/** The characters that none of these fonts have. */
const lackedBy = (fonts: readonly MotionFont[], codes: readonly number[]): number[] => codes.filter((c) => !fonts.some((f) => f.scripts.some((s) => covers(s.range, c))));
/** The fonts that a part shown in italic is drawn in: the first of its stack, and one behind it for what those before it lack. */
function italicFonts(spec: MotionStudioSpec, nodes: readonly MotionNode[], codes: readonly number[]): Set<MotionFont> {
  const found = new Set<MotionFont>(), parts = new Map<string, { asked: Asked | undefined; italic: boolean }>();
  const see = (asked: Asked | undefined, italic: boolean) => { if (italic && asked !== undefined) drawn(spec, asked).families.filter(isFont).forEach((f, i, all) => { if (!i || lackedBy(all.slice(0, i), codes).length) found.add(f); }); return { asked, italic }; };
  const read = (list: readonly MotionNode[], from: { asked: Asked | undefined; italic: boolean }) => { for (const n of list) if (typeof n !== "string") {
    const style = n.part === undefined ? undefined : spec.styles[n.part], own = see(asks(style) ?? from.asked, style?.fontStyle ? style.fontStyle === "italic" : from.italic || n.tag === "em" || n.tag === "i");
    if (n.part !== undefined) parts.set(n.part, own);
    read(n.children, own);
  } };
  read(nodes, { asked: undefined, italic: false });
  // A letter or a word of a split part, such as `title.3`.
  for (const [name, style] of Object.entries(spec.styles)) if (!parts.has(name)) { const whole = parts.get(name.slice(0, name.lastIndexOf("."))); see(asks(style) ?? whole?.asked, style.fontStyle ? style.fontStyle === "italic" : whole?.italic ?? false); }
  return found;
}

/**
 * The font files a piece needs for the words it shows. The basic Latin file of the font a part is drawn in is always one
 * of them, for copy that is changed later. A font further down a stack brings only the scripts that those before it lack.
 */
export function motionFonts(spec: MotionStudioSpec): MotionFontNeed[] {
  const stacks = askedIn(spec).map((asked) => drawn(spec, asked).families), fonts = MOTION_FONTS.filter((f) => stacks.some((s) => s.includes(f)));
  if (!fonts.length) return [];
  let said = spec.brand?.name ?? "", slanted = Object.values(spec.styles).some((s) => s.fontStyle === "italic");
  const { nodes } = readMotionMarkup(spec.html).markup, read = (list: readonly MotionNode[]) => { for (const n of list) if (typeof n === "string") said += n; else { slanted ||= n.tag === "em" || n.tag === "i"; read(n.children); } };
  read(nodes);
  for (const s of spec.slots) if (s.kind === "text") said += s.value;
  for (const t of spec.tracks) if (t.prop === "text") for (const k of t.keys) said += String(k.v);
  // Text may be shown in another case than it is written in. Turkish and Azeri have a dotted capital I and a small one without a dot.
  const cased = /\blang\s*=\s*["']?(?:tr|az)\b/i.test(spec.html) ? said.toLocaleUpperCase("tr") + said.toLocaleLowerCase("tr") : "";
  const codes = [...new Set([...said, ...said.toUpperCase(), ...said.toLowerCase(), ...cased])].map((c) => c.codePointAt(0)!).filter((c) => c > 0x7f), italic = fonts.length > 1 ? italicFonts(spec, nodes, codes) : undefined;
  return fonts.flatMap((font) => {
    const before = stacks.filter((s) => s.includes(font)).map((s) => s.slice(0, s.indexOf(font)).filter(isFont)), first = before.some((b) => !b.length);
    const lacking = first ? codes : before.flatMap((b) => lackedBy(b, codes));
    const styles = (italic ? italic.has(font) : slanted) && font.ending.italic !== undefined ? (["normal", "italic"] as const) : (["normal"] as const);
    return font.scripts.filter((s) => (first && covers(s.range, 0x41)) || lacking.some((c) => covers(s.range, c)))
      .flatMap(({ file, range }) => styles.map((style) => ({ key: `family:${file}-${style}`, font, file: `${file}${font.ending[style]}`, style, range, label: `${font.family} (${file}, ${style})` })));
  });
}
/** Whether a font of the piece has no italic file, so that the browser must be allowed to lean its letters. The page around an exported piece may forbid it. */
export const leansUpright = (needs: readonly MotionFontNeed[]): boolean => needs.some((n) => n.font.ending.italic === undefined);
