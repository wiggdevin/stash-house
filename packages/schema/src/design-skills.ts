/** The design skills the chat agent works from, and the names people see for them. */
export const DESIGN_SKILLS = {
  app: "App screens", website: "Websites", brand: "Brand", ad: "Ads", motion: "Motion", storyboard: "Storyboards",
  picture: "Pictures", remix: "Remix", components: "Components", critique: "Design review", canvas: "Arranging",
  craft: "Craft and finish",
} as const;
export type DesignSkill = keyof typeof DESIGN_SKILLS;
export const DESIGN_SKILL_NAMES = Object.keys(DESIGN_SKILLS) as [DesignSkill, ...DesignSkill[]];
