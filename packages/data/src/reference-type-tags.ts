import { REFERENCE_TYPES, type ReferenceType } from "@stash/schema";

const SINGLE: Record<ReferenceType, string> = {
  logo: "logo|wordmark|monogram|symbol|symbol text|logo mark|brand mark|abstract mark|character mark|lion logo|oval logo|red tag logo|lockups",
  typography: "typography|type|typographic|typeface|type specimen|specimen|custom type|bespoke typeface|variable|variable type|serif|sans serif|slab|slab serif|flared-serif|high-contrast-serif|high contrast serif|didone|grotesk|neo-grotesk|geometric sans|humanist|mono|script|blackletter|condensed|condensed-font|condensed type|narrow type|extended-type|italic|italics|ligature|ink-traps|alphabet|letterform|lettering|hand lettering|calligraphy|bold-type|bold type|heavy-type|heavy type|stacked type|mixed type|mixed-fonts|retro-type|bubble-type|curved type|circular-type|living-type",
  ui: "ui|interface|ui components|ui kit|app ui|design system|mobile-app|mobile app|app screens|mobile screens|product screens|ecommerce-app|health-app|dashboard|button|buttons|form|modal|navigation|nav|navigation bar|header-navigation|sidebar|menu|dropdown|slider|range-slider|date-picker|file-upload|progress-bar|notification|dynamic-island|onboarding|settings-page|user-profile|profile card|booking interface|checkout|cta",
  web: "web|website|web-page|web design|landing-page|mobile website|pricing|template|webgl",
  motion: "motion|motion graphics|motion-design|animation|funny-animation|transition|kinetic|morph",
  illustration: "illustration|illustrative|illustration set|spot illustrations|flat illustration|line illustration|character illustration|illustrated cards|hand-drawn|hand-drawn animals|line-art|line drawing|marker drawing|characters|cartoon|cartoon face|pixel-art|engraving|linocut",
  photo: "photography|product-photography|product photography|studio photography|portrait|portraits|flat-lay",
  icon: "icon|icons|icon-set|app icon|app-icon|pictogram|pictograms",
  palette: "palette|color-palette|colour palette|swatches|color swatches|hex codes|colour ramps",
  "3d": "3d|render|3d space|3d hand",
  packaging: "packaging|label-sleeve|box|boxes|gift-box|beauty box|shipping box|mailer|multipack|can|cans|carton|juice carton|bottle|glass bottle|jars|honey jar|tin|tubs|wrapper|wrappers",
  print: "print|poster|posters|event posters|framed posters|framed prints|magazine|billboard|outdoor advertising|flyer|stationery|business-card",
};
const MULTI: ReadonlyArray<readonly [string, readonly ReferenceType[]]> = [
  ["3d logo", ["logo", "3d"]], ["animated logo", ["logo", "motion"]], ["logo animation", ["logo", "motion"]], ["logo-reveal", ["logo", "motion"]],
  ["kinetic-typography", ["typography", "motion"]], ["kinetic type", ["typography", "motion"]],
  ["ui-interaction", ["ui", "motion"]], ["micro-interaction", ["ui", "motion"]],
  ["web-animation", ["web", "motion"]], ["scroll", ["web", "motion"]], ["scroll-animation", ["web", "motion"]], ["scroll-transition", ["web", "motion"]],
  ["scroll-driven-3d", ["web", "motion", "3d"]], ["character-animation", ["motion", "illustration"]], ["3d icons", ["icon", "3d"]],
];

export const REFERENCE_TYPE_TAGS: ReadonlyArray<readonly [tag: string, types: readonly ReferenceType[]]> = [
  ...(Object.entries(SINGLE) as [ReferenceType, string][]).flatMap(([t, s]) => s.split("|").map((tag) => [tag, [t]] as const)),
  ...MULTI,
];
const BY_TAG = new Map(REFERENCE_TYPE_TAGS), ORDER = new Map<ReferenceType, number>(REFERENCE_TYPES.map((t, i) => [t, i]));

export function deriveReferenceTypes(tags: readonly string[]): ReferenceType[] {
  const out = new Set<ReferenceType>();
  for (const tag of tags) for (const t of BY_TAG.get(tag.trim().toLowerCase()) ?? []) out.add(t);
  return [...out].sort((a, b) => ORDER.get(a)! - ORDER.get(b)!);
}
