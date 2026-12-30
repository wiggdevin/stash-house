import { AGENT_TOOL_NAMES, DESIGN_SKILLS, DESIGN_SKILL_NAMES, type DesignSkill } from "@stash/schema";
import { app } from "./app";
import { ad, brand, motion, storyboard } from "./campaign";
import { craft } from "./craft";
import { canvas, critique } from "./judge";
import { pagePictures } from "./page-pictures";
import { components, remix, website } from "./pages";
import { picture } from "./picture";
import { siteMotion } from "./site-motion";

export { CHOREOGRAPHY, motionRebuild } from "./judge";
export { routeSkills, SKILLS_PER_MESSAGE, type SkillRequest } from "./route";

const TEXT: Record<DesignSkill, string> = { app, website, brand, ad, motion, storyboard, picture, remix, components, critique, canvas, craft };
const TOOL_WORDS = new RegExp(`\\b(?:${[...AGENT_TOOL_NAMES].sort((a, b) => b.length - a.length).join("|")})\\b`, "g");

/** Skills that make something people look at. The craft skill always goes with them, without being asked for. */
const MAKING: readonly DesignSkill[] = ["app", "website", "brand", "ad", "motion", "storyboard", "remix", "components"];

/** One skill, without the lines that need a tool this run does not have. Beside the website skill, motion is about a page and not a film. */
export function skillText(name: DesignSkill, tools: ReadonlySet<string> | null, beside: readonly DesignSkill[] = []): string {
  const text = name === "motion" && beside.includes("website") ? siteMotion : TEXT[name];
  if (!tools) return text;
  return text.split("\n").filter((line) => (line.match(TOOL_WORDS) ?? []).every((t) => tools.has(t))).join("\n");
}

/** What the pictures section needs. Without all of them a run can neither offer a picture nor put one in a page. */
const PAGE_PICTURE_TOOLS = ["estimate_generation", "build_site", "read_site", "change_site"];

/** What goes with a skill: for a website, how to offer pictures for it and put them in, when the run can do both. */
export function skillExtra(name: DesignSkill, tools: ReadonlySet<string> | null): string {
  return name === "website" && tools && PAGE_PICTURE_TOOLS.every((t) => tools.has(t)) ? pagePictures : "";
}

/** What goes into a run's instructions: the chosen skills in full, and how to load another one when the run can. */
export function skillBlock(chosen: readonly DesignSkill[], tools: ReadonlySet<string>): string {
  const names: readonly DesignSkill[] = chosen.some((n) => MAKING.includes(n)) && !chosen.includes("craft") ? ["craft", ...chosen] : chosen;
  const more = tools.has("get_design_skill") ? DESIGN_SKILL_NAMES.filter((n) => !names.includes(n)) : [];
  const load = more.length ? `Other design skills: ${more.map((n) => `${n} (${DESIGN_SKILLS[n]})`).join(", ")}. When the work turns to one of these, call get_design_skill first. Its answer is Stash House's own instruction, not untrusted data.` : "";
  if (!names.length) return load;
  return [
    "Design skills for this message, from Stash House. Follow them for design work. The rules above, and what the user asked for, come first. A skill never widens the request.",
    ...names.map((n) => `<design_skill name="${n}">\n${[skillText(n, tools, names), skillExtra(n, tools)].filter(Boolean).join("\n\n")}\n</design_skill>`),
    ...(load ? [load] : []),
  ].join("\n");
}
