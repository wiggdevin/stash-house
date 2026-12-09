/**
 * Maker panel slots (integrator). One file per make type under ./panels, so builders never edit the same file:
 * board = Maker-A, ad and brand-kit = Maker-C, site = Maker-D, clip = Maker-E; wave 3: storyboard = S1, app-screen = A1,
 * motion = M1 (stubs from W3-0 until each builder lands).
 */
import type { MakeType } from "@stash/schema";
import { Panel as ad } from "./panels/ad";
import { Panel as appScreen } from "./panels/app-screen";
import { Panel as board } from "./panels/board";
import { Panel as brandKit } from "./panels/brand-kit";
import { Panel as clip } from "./panels/clip";
import { Panel as motion } from "./panels/motion";
import { Panel as site } from "./panels/site";
import { Panel as storyboard } from "./panels/storyboard";
import { Overlay as appOverlay } from "./app/overlay";
import { Overlay as motionOverlay } from "./motion/overlay";
import { Overlay as siteOverlay } from "./site/overlay";
import { Overlay as storyboardOverlay } from "./storyboard/overlay";
import type { MakerOverlay, MakerPanel } from "./types";

export const MAKER_PANELS: Record<MakeType, MakerPanel | null> = { ad, "brand-kit": brandKit, site, clip, board, storyboard, "app-screen": appScreen, motion };

/**
 * Canvas overlays CanvasHost renders above the frames in world space, one entry per wave-3 builder: S1 shot cards
 * under shot frames, A1 flow arrows between linked screens, M1 the player over a motion frame, S2a the site frame bar,
 * start card and progress. Null until built.
 */
export const MAKER_OVERLAYS: readonly { id: string; Overlay: MakerOverlay | null }[] = [
  { id: "storyboard", Overlay: storyboardOverlay },
  { id: "app-screen", Overlay: appOverlay },
  { id: "motion", Overlay: motionOverlay },
  { id: "site", Overlay: siteOverlay },
];
