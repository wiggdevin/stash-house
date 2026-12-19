import { z } from "zod";
import { BRAND_MAKER_TOOL_INPUTS } from "./brand";
import { CANVAS_MAKER_PENDING, CANVAS_MAKER_TOOL_INPUTS } from "./canvas";
import { CLIP_MAKER_PENDING, CLIP_MAKER_TOOL_INPUTS } from "./clip";
import { LIBRARY_MAKER_TOOL_INPUTS } from "./library";
import { SITE_MAKER_PENDING, SITE_MAKER_TOOL_INPUTS } from "./site";
import { STORYBOARD_MAKER_TOOL_INPUTS } from "./storyboard";
import { APP_MAKER_TOOL_INPUTS } from "./app";
import { MOTION_MAKER_TOOL_INPUTS } from "./motion";
import { WebRefAwardSchema, WebRefKindSchema, WebRefSourceSchema } from "./web-refs";
import { Hex6Schema } from "../primitives";
import { trimStr } from "./shared";

export const WEB_REFERENCE_TOOL_INPUTS = {
  search_web_references: z.strictObject({
    q: trimStr(200), limit: z.number().int().min(1).max(12).optional(),
    source: WebRefSourceSchema.exclude(["21st"]).optional(), award: WebRefAwardSchema.optional(),
    tags: z.array(trimStr(40)).max(5).optional(), color: Hex6Schema.optional(),
    technology: trimStr(40).optional(), kind: WebRefKindSchema.optional(),
  }),
} as const;

export const MAKER_TOOL_INPUTS = {
  ...CANVAS_MAKER_TOOL_INPUTS, ...LIBRARY_MAKER_TOOL_INPUTS, ...BRAND_MAKER_TOOL_INPUTS,
  ...SITE_MAKER_TOOL_INPUTS, ...CLIP_MAKER_TOOL_INPUTS, ...WEB_REFERENCE_TOOL_INPUTS,
  ...STORYBOARD_MAKER_TOOL_INPUTS, ...APP_MAKER_TOOL_INPUTS, ...MOTION_MAKER_TOOL_INPUTS,
} as const;
export type MakerToolName = keyof typeof MAKER_TOOL_INPUTS;

const MAKER_LIBRARY_SCOPE_TOOLS: readonly MakerToolName[] = ["get_facets", "search_web_references"];
export const MAKER_CANVAS_TOOLS: readonly MakerToolName[] = (Object.keys(MAKER_TOOL_INPUTS) as MakerToolName[]).filter(
  (n) => !MAKER_LIBRARY_SCOPE_TOOLS.includes(n),
);
export const MAKER_TOOLS_PENDING: readonly MakerToolName[] = [...CANVAS_MAKER_PENDING, ...SITE_MAKER_PENDING, ...CLIP_MAKER_PENDING];
export const MAKER_RUN_CAPS = { exports: 6, siteBuilds: 4, siteEdits: 20, renders: 2, nodes: 400, webSearches: 3 } as const;
