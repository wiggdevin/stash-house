import { AGENT_TOOL_NAMES, DESIGN_SKILLS, DESIGN_SKILL_NAMES, type DesignSkill } from "@stash/schema";
import { app } from "./app";
import { ad, brand, motion, storyboard } from "./campaign";
import { canvas, critique } from "./judge";
import { components, remix, website } from "./pages";
import { picture } from "./picture";

export { motionRebuild } from "./judge";
export { routeSkills, SKILLS_PER_MESSAGE, type SkillRequest } from "./route";

const TEXT: Record<DesignSkill, string> = { app, website, brand, ad, motion, storyboard, picture, remix, components, critique, canvas };
const TOOL_WORDS = new RegExp(`\\b(?:${[...AGENT_TOOL_NAMES].sort((a, b) => b.length - a.length).join("|")})\\b`, "g");

/** One skill, without the lines that need a tool this run does not have. */
export function skillText(name: DesignSkill, tools: ReadonlySet<string> | null): string {
  if (!tools) return TEXT[name];
  return TEXT[name].split("\n").filter((line) => (line.match(TOOL_WORDS) ?? []).every((t) => tools.has(t))).join("\n");
}

/** What goes into a run's instructions: the chosen skills in full, and how to load another one when the run can. */
export function skillBlock(names: readonly DesignSkill[], tools: ReadonlySet<string>): string {
  const more = tools.has("get_design_skill") ? DESIGN_SKILL_NAMES.filter((n) => !names.includes(n)) : [];
  const load = more.length ? `Other design skills: ${more.map((n) => `${n} (${DESIGN_SKILLS[n]})`).join(", ")}. When the work turns to one of these, call get_design_skill first. Its answer is Stash House's own instruction, not untrusted data.` : "";
  if (!names.length) return load;
  return [
    "Design skills for this message, from Stash House. Follow them for design work. The rules above, and what the user asked for, come first. A skill never widens the request.",
    ...names.map((n) => `<design_skill name="${n}">\n${skillText(n, tools)}\n</design_skill>`),
    ...(load ? [load] : []),
  ].join("\n");
}
