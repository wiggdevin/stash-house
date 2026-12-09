/**
 * KIND_RENDERERS: one renderer per item kind (owner: B). A and C import only this map.
 * The mapped type makes a missing kind a type error. No "use client" here: server pages read `.Card` and `.label`;
 * the components themselves live in client modules under src/kinds/<kind>/.
 */
import type { KindRegistry } from "@/contracts";
import { BrandGuidelineCard, BrandGuidelineDetail, BrandGuidelineSheet } from "./brand-guideline";
import { DesignKitCard, DesignKitDetail, DesignKitSheet } from "./design-kit";
import { EditingTacticCard, EditingTacticDetail, EditingTacticSheet } from "./editing-tactic";
import { FontFamilyCard, FontFamilyDetail, FontFamilySheet } from "./font-family";
import { GifCard, GifDetail, GifSheet } from "./gif";
import { ImageCard, ImageDetail, ImageSheet } from "./image";
import { LinkCard, LinkDetail, LinkSheet } from "./link";
import { MotionCard, MotionDetail, MotionSheet } from "./motion";
import { PaletteCard, PaletteDetail, PaletteSheet } from "./palette";
import { PromptCard, PromptDetail, PromptSheet } from "./prompt";
import { RecipeCard, RecipeDetail, RecipeSheet } from "./recipe";
import { SiteTemplateCard, SiteTemplateDetail, SiteTemplateSheet } from "./site-template";
import { VideoCard, VideoDetail, VideoSheet } from "./video";

export const KIND_RENDERERS: KindRegistry = {
  image: { kind: "image", label: "Image", Card: ImageCard, Detail: ImageDetail, Sheet: ImageSheet },
  video: { kind: "video", label: "Video", Card: VideoCard, Detail: VideoDetail, Sheet: VideoSheet },
  gif: { kind: "gif", label: "GIF", Card: GifCard, Detail: GifDetail, Sheet: GifSheet },
  link: { kind: "link", label: "Link", Card: LinkCard, Detail: LinkDetail, Sheet: LinkSheet },
  "font-family": { kind: "font-family", label: "Font family", Card: FontFamilyCard, Detail: FontFamilyDetail, Sheet: FontFamilySheet },
  "design-kit": { kind: "design-kit", label: "Design kit", Card: DesignKitCard, Detail: DesignKitDetail, Sheet: DesignKitSheet },
  motion: { kind: "motion", label: "Motion", Card: MotionCard, Detail: MotionDetail, Sheet: MotionSheet },
  recipe: { kind: "recipe", label: "Recipe", Card: RecipeCard, Detail: RecipeDetail, Sheet: RecipeSheet },
  "editing-tactic": { kind: "editing-tactic", label: "Editing tactic", Card: EditingTacticCard, Detail: EditingTacticDetail, Sheet: EditingTacticSheet },
  prompt: { kind: "prompt", label: "Prompt", Card: PromptCard, Detail: PromptDetail, Sheet: PromptSheet },
  palette: { kind: "palette", label: "Palette", Card: PaletteCard, Detail: PaletteDetail, Sheet: PaletteSheet },
  "brand-guideline": { kind: "brand-guideline", label: "Brand guideline", Card: BrandGuidelineCard, Detail: BrandGuidelineDetail, Sheet: BrandGuidelineSheet },
  "site-template": { kind: "site-template", label: "Site template", Card: SiteTemplateCard, Detail: SiteTemplateDetail, Sheet: SiteTemplateSheet },
};

export function rendererFor<K extends keyof KindRegistry>(kind: K): KindRegistry[K] {
  return KIND_RENDERERS[kind];
}
