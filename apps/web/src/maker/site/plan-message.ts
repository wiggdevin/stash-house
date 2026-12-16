/**
 * S4a-1 decision 1: the plain line the chat shows for a site planner message (plan.ts buildMessage / rebuildMessage)
 * instead of the internal prompt. The message is parsed into its fields, each id slot held to the grammar its generator
 * makes (below), roles to their enums and names, notes and the title to JSON strings. The message is then made again
 * from those fields with the template of one shipped version (PLAN_VERSIONS, picked by its closing line) and must equal
 * the input exactly. Every other text returns null and shows unchanged (review B1, verify B3).
 *
 * Id slots: one shared grammar ID, the characters every generator uses, so it holds no whitespace, comma, `#` or
 * parenthesis:
 * - item ids: library `savee-<sid>` / `collectui-<slug>` / `rebrand-<tail>` (stash-library-data CONTRACT.md:21), user
 *   and generated `u_<hex32>` (packages/data/src/user-items.ts:24, savee-sync.ts:245, agent-server/jobs.ts:305);
 * - frame ids: uuidv7 (packages/doc/src/ids.ts:3, via maker-ops.ts:68 createFrame);
 * - make ids: `m_<hex32>` (packages/data/src/makes.ts:63).
 * Frame and make ids are not held to their exact form because stored messages and the fixtures use short ids.
 * Section keys: KEY (packages/schema/src/maker/site.ts:110, plan.ts newKey). Parts: PART (packages/data/src/build.ts:209
 * partsFor; the form apps/web/src/canvas/part.tsx:21 resolvePart reads).
 * Legacy edge, accepted: a message whose id holds whitespace, a comma, `#` or a parenthesis (a font id holding the font
 * delimiter, a palette id holding a newline) was never made by a generator and returns null: it shows as typed.
 */
import { PickRoleSchema, SITE_SECTION_TYPES, SiteScrollRoleSchema } from "@stash/schema";
import { directionIds, directionStep, PLAN_BUILD_HEAD, PLAN_REBUILD_TAIL, PLAN_SECTIONS_HEAD, PLAN_VERSIONS, type PlanVersion } from "./plan";

const LINE_MAX = 80;
const JSON_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const ID = "[A-Za-z0-9_-]{1,200}";
const KEY = "[a-z0-9][a-z0-9-]{0,39}";
const PART = String.raw`\w{1,40}(?:\[\d{1,4}\])?`;
const HEX = "#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?";
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TYPES = SITE_SECTION_TYPES.map((t) => escRe(t.label)).join("|");
const ROLES = PickRoleSchema.options.join("|");
const ACTS = SiteScrollRoleSchema.options.join("|");

const BUILD_HEAD = new RegExp(`^${escRe(PLAN_BUILD_HEAD[0])}(${ID})${escRe(PLAN_BUILD_HEAD[1])}$`);
const TITLE = new RegExp(`^Title: (${JSON_STRING})\\.$`);
const REBUILD_HEAD = new RegExp(`^Rebuild only the section with key (${KEY}) of site make (${ID}) \\(current rev (\\d{1,9})\\)${escRe(PLAN_REBUILD_TAIL)}$`);
const SECTION_HEAD = new RegExp(`^\\d{1,3}\\. key (${KEY}) · (.*)$`);
/** What follows the number and key of a section line (build) or "Section: " (rebuild). */
const SECTION_BODY = new RegExp(`^(${TYPES}) · name (${JSON_STRING})(?: · notes (${JSON_STRING}))?(?: · scroll act (${ACTS}))? · references: (.+)$`);
const REF = new RegExp(`^(${ID})(?:#(${PART}))? \\((${ROLES})\\)$`);
const PALETTE_NONE = "Palette: choose one from the references (at most 6 colours).";
const PALETTE = new RegExp(`^Palette(?: \\(from item (${ID})\\))?: (${HEX}(?:, ${HEX})*)\\. Pass it as palette; use bg-p1, text-p2 and so on\\.$`);
const FONTS_NONE = "Fonts: the default (Inter).";
const FONTS = new RegExp(`^Fonts: (${ID}) \\(font-f1, display\\)(?:, (${ID}) \\(font-f2, text\\)(?:, (${ID}) \\(font-f3\\))?)?\\. Pass them as fontItemIds\\.$`);

type Ref = { id: string; part: string | undefined; role: string };
type Section = { label: string; name: string; notes: string; act: string | undefined; refs: Ref[] };
type Style = { palette: { itemId: string | undefined; hexes: string } | null; fonts: string[] };

/** A JSON string from the message; null when it does not parse to a string. */
function str(json: string | undefined): string | null {
  if (json === undefined) return null;
  try {
    const v: unknown = JSON.parse(json);
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/** plan.ts `quote`. */
const quote = (s: string) => JSON.stringify(s.replace(/\s+/g, " ").trim());

/** `head` + `value` + `tail` cut to LINE_MAX characters; the value is cut by code points and ends with "…". */
function fit(head: string, value: string, tail = ""): string {
  const room = LINE_MAX - head.length - tail.length;
  if (value.length <= room) return head + value + tail;
  let out = "";
  for (const c of Array.from(value)) {
    if (out.length + c.length > room - 1) break;
    out += c;
  }
  return `${head}${out.trimEnd()}…${tail}`;
}

function parseSection(body: string): Section | null {
  const m = SECTION_BODY.exec(body);
  if (!m) return null;
  const name = str(m[2]);
  const notes = m[3] === undefined ? "" : str(m[3]);
  if (name === null || notes === null) return null;
  const refs: Ref[] = [];
  if (m[5] !== "none") {
    for (const r of m[5]!.split(", ")) {
      const x = REF.exec(r);
      if (!x) return null;
      refs.push({ id: x[1]!, part: x[2], role: x[3]! });
    }
  }
  return { label: m[1]!, name, notes, act: m[4], refs };
}

function parseStyle(palette: string | undefined, fonts: string | undefined): Style | null {
  const p = palette === PALETTE_NONE ? null : PALETTE.exec(palette ?? "");
  const f = fonts === FONTS_NONE ? null : FONTS.exec(fonts ?? "");
  if ((p === null && palette !== PALETTE_NONE) || (f === null && fonts !== FONTS_NONE)) return null;
  return { palette: p ? { itemId: p[1], hexes: p[2]! } : null, fonts: f ? f.slice(1).filter((x): x is string => x !== undefined) : [] };
}

// The templates below are plan.ts buildMessage / rebuildMessage for one version; the frozen fixtures keep them equal.
function sectionBody(s: Section, v: PlanVersion, scroll: boolean): string {
  const refs = s.refs.length ? s.refs.map((r) => `${r.id}${r.part ? `#${r.part}` : ""} (${r.role})`).join(", ") : "none";
  return `${s.label} · name ${quote(s.name)}${s.notes.trim() ? ` · notes ${quote(s.notes)}` : ""}${v.scrollWords && scroll && s.act ? ` · scroll act ${s.act}` : ""} · references: ${refs}`;
}

function styleLines(st: Style): string[] {
  return [
    st.palette ? `Palette${st.palette.itemId ? ` (from item ${st.palette.itemId})` : ""}: ${st.palette.hexes}. Pass it as palette; use bg-p1, text-p2 and so on.` : PALETTE_NONE,
    st.fonts.length ? `Fonts: ${st.fonts.map((id, i) => `${id} (font-f${i + 1}${i === 0 ? ", display" : i === 1 ? ", text" : ""})`).join(", ")}. Pass them as fontItemIds.` : FONTS_NONE,
  ];
}

function steps(sections: readonly Section[], call: string): string {
  const ids = [...new Set(sections.flatMap((s) => s.refs.map((r) => r.id)))];
  return ids.length ? `Steps: 1) call view_items on ${ids.join(", ")} and look at them. 2) call ${call}` : `Steps: call ${call}`;
}

const rules = (v: PlanVersion, scroll: boolean) => [...v.rules, ...(scroll ? v.scrollRules : [])];

/** The direction words of the build call line (S4a-2 versions), from the same calculation as buildMessage. */
function direction(v: PlanVersion, sections: readonly Section[], st: Style): string {
  if (!v.directionWords) return "";
  const refs = [...new Set(sections.flatMap((s) => s.refs.map((r) => r.id)))];
  return directionStep(directionIds(refs, st.palette?.itemId ?? null, st.fonts, v.directionCap), st.palette !== null);
}

function buildLine(message: string, lines: readonly string[], v: PlanVersion): string | null {
  const frame = BUILD_HEAD.exec(lines[0]!)?.[1];
  const title = str(TITLE.exec(lines[1] ?? "")?.[1]);
  if (!frame || title === null || lines[2] !== PLAN_SECTIONS_HEAD) return null;
  const sections: (Section & { key: string })[] = [];
  for (let i = 3; i < lines.length; i++) {
    const head = SECTION_HEAD.exec(lines[i]!);
    if (!head) break;
    const s = parseSection(head[2]!);
    if (!s) return null;
    sections.push({ ...s, key: head[1]! });
  }
  const style = parseStyle(lines[3 + sections.length], lines[4 + sections.length]);
  if (!sections.length || !style) return null;
  for (const scroll of [false, true]) {
    const made = [
      `${PLAN_BUILD_HEAD[0]}${frame}${PLAN_BUILD_HEAD[1]}`,
      `Title: ${quote(title)}.`,
      PLAN_SECTIONS_HEAD,
      ...sections.map((s, i) => `${i + 1}. key ${s.key} · ${sectionBody(s, v, scroll)}`),
      ...styleLines(style),
      ...rules(v, scroll),
      steps(sections, "build_site once"),
      `with frameId ${frame}${v.scrollWords && scroll ? ', mode "scroll"' : ""}, one page "index", and one section per plan section in this order, each with its key and name.${direction(v, sections, style)}`,
      v.buildClosing,
    ].join("\n");
    if (made !== message) continue;
    const n = sections.length;
    return fit("Build site from plan: ", title, `, ${n} ${n === 1 ? "section" : "sections"}`);
  }
  return null;
}

function rebuildLine(message: string, lines: readonly string[], v: PlanVersion): string | null {
  const head = REBUILD_HEAD.exec(lines[0]!);
  const s = lines[1]?.startsWith("Section: ") ? parseSection(lines[1].slice(9)) : null;
  const style = parseStyle(lines[2], lines[3]);
  if (!head || !s || !style) return null;
  const [, key, make, rev] = head;
  for (const scroll of [false, true]) {
    const made = [
      `Rebuild only the section with key ${key} of site make ${make} (current rev ${Number(rev)})${PLAN_REBUILD_TAIL}`,
      `Section: ${sectionBody(s, v, scroll)}`,
      ...styleLines(style),
      ...rules(v, scroll),
      steps([s], "rebuild_site_section"),
      `with makeId ${make}, rev ${Number(rev)}, key ${key}, name ${quote(s.name)} and the new HTML of this one section.`,
      v.rebuildClosing,
    ].join("\n");
    if (made === message) return fit("Rebuild section: ", s.name);
  }
  return null;
}

/** The short line for a site planner message, or null when the text is not exactly one. */
export function sitePlanLine(message: string): string | null {
  const lines = message.split("\n");
  if (lines.length < 5) return null;
  const last = lines.at(-1)!;
  for (const v of PLAN_VERSIONS) {
    const line = v.buildClosing === last ? buildLine(message, lines, v) : v.rebuildClosing === last ? rebuildLine(message, lines, v) : null;
    if (line !== null) return line;
  }
  return null;
}
