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
  /** The end of a file name for each style. */
  ending: Readonly<Record<"normal" | "italic", string>>;
}
export const MOTION_FONTS: readonly MotionFont[] = [{
  family: "Inter", names: ["inter", "inter variable"], package: "@fontsource-variable/inter", licenceFile: "LICENSE", licence: "SIL Open Font License 1.1", weight: [100, 900],
  ending: { normal: "-wght-normal.woff2", italic: "-wght-italic.woff2" },
  scripts: [
    { file: "inter-cyrillic-ext", range: "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F" },
    { file: "inter-cyrillic", range: "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116" },
    { file: "inter-greek-ext", range: "U+1F00-1FFF" },
    { file: "inter-greek", range: "U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03FF" },
    { file: "inter-vietnamese", range: "U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB" },
    { file: "inter-latin-ext", range: "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF" },
    { file: "inter-latin", range: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD" },
  ],
}];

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
 */
function drawn(spec: Fonts, asked: Asked): { families: (MotionFont | { token: string } | { generic: string })[]; /** The family asked for first, when it is not drawn. */ missed?: { family: string; instead: string } } {
  const brand = spec.brand?.fonts ?? {}, own = typeof asked === "string" ? undefined : brand[asked.token], token = typeof asked !== "string" && own?.files?.length ? asked.token : undefined;
  const stack = (typeof asked === "string" ? asked : own?.stack ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  const read = stack.map((family) => {
    const font = fontOf(family), file = font ? undefined : Object.keys(brand).find((t) => brand[t]!.files?.length && bare(brand[t]!.stack.split(",")[0]!) === bare(family));
    return font ?? (file !== undefined ? { token: file } : GENERIC.test(family) ? { generic: family } : null);
  });
  const carried = read.find((f) => f && !("generic" in f)) ?? MOTION_FONTS[0]!, families = token === undefined ? read.map((f) => f ?? carried) : [{ token }, ...read.filter((f) => f !== null)], seen = new Set<string>();
  return {
    families: families.filter((f) => { const key = JSON.stringify("names" in f ? f.family : f); return !seen.has(key) && !!seen.add(key); }),
    ...(token === undefined && read.length && !read[0] ? { missed: { family: stack[0]!.replace(/^(["'])(.*)\1$/, "$2"), instead: "names" in carried ? carried.family : `the brand font "${(carried as { token: string }).token}"` } } : {}),
  };
}
/** The `font-family` of a part. */
export const familyCss = (spec: Fonts, scope: string, asked: Asked): string =>
  drawn(spec, asked).families.map((f) => ("generic" in f ? f.generic : `"${"token" in f ? brandFamily(scope, f.token) : ownFamily(scope, f)}"`)).join(",");

const askedIn = (spec: Fonts): Asked[] => [...Object.values(spec.styles).flatMap((s) => (s.fontFamily === undefined ? [] : [s.fontFamily])), ...Object.keys(spec.brand?.fonts ?? {}).map((token) => ({ token }))];
/** The families a piece asks for first and cannot carry, each with the font shown in its place. */
export function fontsLeftBehind(spec: Fonts): { family: string; instead: string }[] {
  const left = new Map(askedIn(spec).flatMap((asked) => { const { missed } = drawn(spec, asked); return missed ? [[missed.family, missed.instead] as const] : []; }));
  return [...left].map(([family, instead]) => ({ family, instead }));
}

export interface MotionFontNeed {
  /** The key to supply the file under, beside the keys of `motionAssets`. */
  key: string; font: MotionFont;
  /** In the package. */
  file: string; style: "normal" | "italic"; range: string; label: string;
}
/** The key to supply the text of a font's licence under. An export that holds the font holds this too. */
export const licenceKey = (f: MotionFont): string => `licence:${slug(f)}`;

/** The font files a piece needs for the words it shows. The basic Latin file is always one of them, for copy that is changed later. */
export function motionFonts(spec: MotionStudioSpec): MotionFontNeed[] {
  const shown = new Set<unknown>(askedIn(spec).flatMap((asked) => drawn(spec, asked).families)), fonts = MOTION_FONTS.filter((f) => shown.has(f));
  if (!fonts.length) return [];
  let said = spec.brand?.name ?? "", slanted = Object.values(spec.styles).some((s) => s.fontStyle === "italic");
  const read = (nodes: readonly MotionNode[]) => { for (const n of nodes) if (typeof n === "string") said += n; else { slanted ||= n.tag === "em" || n.tag === "i"; read(n.children); } };
  read(readMotionMarkup(spec.html).markup.nodes);
  for (const s of spec.slots) if (s.kind === "text") said += s.value;
  for (const t of spec.tracks) if (t.prop === "text") for (const k of t.keys) said += String(k.v);
  // Text may be shown in another case than it is written in.
  const codes = [...new Set([...said, ...said.toUpperCase(), ...said.toLowerCase()])].map((c) => c.codePointAt(0)!);
  return fonts.flatMap((font) => font.scripts.filter((s) => covers(s.range, 0x41) || codes.some((c) => c > 0x7f && covers(s.range, c)))
    .flatMap(({ file, range }) => (slanted ? (["normal", "italic"] as const) : (["normal"] as const))
      .map((style) => ({ key: `family:${file}-${style}`, font, file: `${file}${font.ending[style]}`, style, range, label: `${font.family} (${file}, ${style})` }))));
}
