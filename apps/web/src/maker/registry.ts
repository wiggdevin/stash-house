import type { MakeType } from "@stash/schema";
import { Panel as ad } from "./panels/ad";
import { Panel as appScreen } from "./panels/app-screen";
import { Panel as board } from "./panels/board";
import { Panel as brandKit } from "./panels/brand-kit";
import { ClipPanel as clip } from "./clip/ClipPanel";
import { Panel as motion } from "./panels/motion";
import { Panel as site } from "./panels/site";
import { Panel as storyboard } from "./panels/storyboard";
import { Overlay as appOverlay } from "./app/overlay";
import { Overlay as motionOverlay } from "./motion/overlay";
import { Overlay as siteOverlay } from "./site/overlay";
import { Overlay as storyboardOverlay } from "./storyboard/overlay";
import type { MakerOverlay, MakerPanel } from "./types";

export const MAKER_PANELS: Record<MakeType, MakerPanel | null> = { ad, "brand-kit": brandKit, site, clip, board, storyboard, "app-screen": appScreen, motion };

export const MAKER_OVERLAYS: readonly { id: string; Overlay: MakerOverlay | null }[] = [
  { id: "storyboard", Overlay: storyboardOverlay },
  { id: "app-screen", Overlay: appOverlay },
  { id: "motion", Overlay: motionOverlay },
  { id: "site", Overlay: siteOverlay },
];
