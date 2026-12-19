import { PickRoleSchema, SITE_SECTION_TYPES, SiteScrollRoleSchema } from "@stash/schema";
import {
  directionIds, directionStep, FONTS_NONE, formatSectionBody, formatSteps, formatStyleLines, PALETTE_NONE,
  PLAN_BUILD_HEAD, PLAN_REBUILD_TAIL, PLAN_SECTIONS_HEAD, PLAN_VERSIONS, planQuote, type PlanVersion,
} from "./plan";

const LINE_MAX = 80, JSON_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const ID = "[A-Za-z0-9_-]{1,200}", KEY = "[a-z0-9][a-z0-9-]{0,39}", PART = String.raw`\w{1,40}(?:\[\d{1,4}\])?`, HEX = "#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?";
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const BUILD_HEAD = new RegExp(`^${escRe(PLAN_BUILD_HEAD[0])}(${ID})${escRe(PLAN_BUILD_HEAD[1])}$`);
const TITLE = new RegExp(`^Title: (${JSON_STRING})\\.$`);
const REBUILD_HEAD = new RegExp(`^Rebuild only the section with key (${KEY}) of site make (${ID}) \\(current rev (\\d{1,9})\\)${escRe(PLAN_REBUILD_TAIL)}$`);
const SECTION_HEAD = new RegExp(`^\\d{1,3}\\. key (${KEY}) · (.*)$`);
const SECTION_BODY = new RegExp(`^(${SITE_SECTION_TYPES.map((t) => escRe(t.label)).join("|")}) · name (${JSON_STRING})(?: · notes (${JSON_STRING}))?(?: · scroll act (${SiteScrollRoleSchema.options.join("|")}))? · references: (.+)$`);
const REF = new RegExp(`^(${ID})(?:#(${PART}))? \\((${PickRoleSchema.options.join("|")})\\)$`);
const PALETTE = new RegExp(`^Palette(?: \\(from item (${ID})\\))?: (${HEX}(?:, ${HEX})*)\\. Pass it as palette; use bg-p1, text-p2 and so on\\.$`);
const FONTS = new RegExp(`^Fonts: (${ID}) \\(font-f1, display\\)(?:, (${ID}) \\(font-f2, text\\)(?:, (${ID}) \\(font-f3\\))?)?\\. Pass them as fontItemIds\\.$`);

type Section = { label: string; name: string; notes: string; act: string | undefined; refs: { itemId: string; part: string | undefined; role: string }[] };
type Style = { palette: { itemId: string | undefined; hexes: string } | null; fonts: string[] };

function str(json: string | undefined): string | null {
  if (json === undefined) return null;
  try { const v: unknown = JSON.parse(json); return typeof v === "string" ? v : null; } catch { return null; }
}
function fit(head: string, value: string, tail = ""): string {
  const room = LINE_MAX - head.length - tail.length;
  if (value.length <= room) return head + value + tail;
  let out = "";
  for (const c of Array.from(value)) { if (out.length + c.length > room - 1) break; out += c; }
  return `${head}${out.trimEnd()}…${tail}`;
}

function parseSection(body: string): Section | null {
  const m = SECTION_BODY.exec(body);
  if (!m) return null;
  const name = str(m[2]), notes = m[3] === undefined ? "" : str(m[3]);
  if (name === null || notes === null) return null;
  const refs: Section["refs"] = [];
  if (m[5] !== "none") {
    for (const r of m[5]!.split(", ")) {
      const x = REF.exec(r);
      if (!x) return null;
      refs.push({ itemId: x[1]!, part: x[2], role: x[3]! });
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

const refIdsOf = (sections: readonly Section[]) => [...new Set(sections.flatMap((s) => s.refs.map((r) => r.itemId)))];

function buildLine(message: string, lines: readonly string[], v: PlanVersion): string | null {
  const frame = BUILD_HEAD.exec(lines[0]!)?.[1], title = str(TITLE.exec(lines[1] ?? "")?.[1]);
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
  const ids = refIdsOf(sections);
  const dir = v.directionWords ? directionStep(directionIds(ids, style.palette?.itemId ?? null, style.fonts, v.directionCap), style.palette !== null) : "";
  for (const scroll of [false, true]) {
    const made = [
      `${PLAN_BUILD_HEAD[0]}${frame}${PLAN_BUILD_HEAD[1]}`, `Title: ${planQuote(title)}.`, PLAN_SECTIONS_HEAD,
      ...sections.map((s, i) => `${i + 1}. key ${s.key} · ${formatSectionBody(s.label, s.name, s.notes, s.act, s.refs, v.scrollWords && scroll)}`),
      ...formatStyleLines(style.palette, style.fonts), ...v.rules, ...(scroll ? v.scrollRules : []), formatSteps(ids, "build_site once"),
      `with frameId ${frame}${v.scrollWords && scroll ? ', mode "scroll"' : ""}, one page "index", and one section per plan section in this order, each with its key and name.${dir}`,
      v.buildClosing,
    ].join("\n");
    if (made === message) return fit("Build site from plan: ", title, `, ${sections.length} ${sections.length === 1 ? "section" : "sections"}`);
  }
  return null;
}

function rebuildLine(message: string, lines: readonly string[], v: PlanVersion): string | null {
  const head = REBUILD_HEAD.exec(lines[0]!), s = lines[1]?.startsWith("Section: ") ? parseSection(lines[1].slice(9)) : null, style = parseStyle(lines[2], lines[3]);
  if (!head || !s || !style) return null;
  const [, key, make, rev] = head;
  for (const scroll of [false, true]) {
    const made = [
      `Rebuild only the section with key ${key} of site make ${make} (current rev ${Number(rev)})${PLAN_REBUILD_TAIL}`,
      `Section: ${formatSectionBody(s.label, s.name, s.notes, s.act, s.refs, v.scrollWords && scroll)}`,
      ...formatStyleLines(style.palette, style.fonts), ...v.rules, ...(scroll ? v.scrollRules : []), formatSteps(refIdsOf([s]), "rebuild_site_section"),
      `with makeId ${make}, rev ${Number(rev)}, key ${key}, name ${planQuote(s.name)} and the new HTML of this one section.`,
      v.rebuildClosing,
    ].join("\n");
    if (made === message) return fit("Rebuild section: ", s.name);
  }
  return null;
}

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
