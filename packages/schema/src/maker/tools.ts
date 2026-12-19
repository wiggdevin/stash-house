import { z } from "zod";
import { BRAND_MAKER_PENDING, BRAND_MAKER_TOOL_INPUTS } from "./brand";
import { CANVAS_MAKER_PENDING, CANVAS_MAKER_TOOL_INPUTS } from "./canvas";
import { CLIP_MAKER_PENDING, CLIP_MAKER_TOOL_INPUTS } from "./clip";
import { LIBRARY_MAKER_PENDING, LIBRARY_MAKER_TOOL_INPUTS } from "./library";
import { SITE_MAKER_PENDING, SITE_MAKER_TOOL_INPUTS } from "./site";
import { STORYBOARD_MAKER_PENDING, STORYBOARD_MAKER_TOOL_INPUTS } from "./storyboard";
import { APP_MAKER_PENDING, APP_MAKER_TOOL_INPUTS } from "./app";
import { MOTION_MAKER_PENDING, MOTION_MAKER_TOOL_INPUTS } from "./motion";
import { WebRefAwardSchema, WebRefKindSchema, WebRefSourceSchema } from "./web-refs";
import { Hex6Schema } from "../primitives";

/**
 * Maker agent tools (contract: docs/CONTRACT.md "Maker layer: agent tools"). Owner: integrator; each area owns its
 * own *_TOOL_INPUTS and *_PENDING in its file. No maker tool makes a model call or spends money.
 */

/**
 * search_web_references (2026-12-10): one Awwwards listing search through the web server (a port of the MIT
 * awwwards-mcp search and detail parsers, apps/web/src/maker/web-refs). The model gets titles, tags and a set id;
 * the user saves picks from the chat grid. The agent cannot save, fetch a page or name a URL.
 */
export const WEB_REFERENCE_TOOL_INPUTS = {
  search_web_references: z.strictObject({
    q: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(12).optional(),
    /**
     * Wave 1 filters (inspo.md slices 1-2; all optional, so q-only calls work as before). `source` defaults to
     * awwwards; `award`, `tags`, `color` and `technology` filter the Awwwards listing; `kind` picks site screens or
     * component crops in the Inspo catalogue. A 21st.dev search runs only from the Direction panel (links only), so
     * the agent cannot ask for one here.
     */
    source: WebRefSourceSchema.exclude(["21st"]).optional(),
    award: WebRefAwardSchema.optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(5).optional(),
    color: Hex6Schema.optional(),
    technology: z.string().trim().min(1).max(40).optional(),
    kind: WebRefKindSchema.optional(),
  }),
} as const;
export const WEB_REFERENCE_PENDING: readonly (keyof typeof WEB_REFERENCE_TOOL_INPUTS)[] = [];

export const MAKER_TOOL_INPUTS = {
  ...CANVAS_MAKER_TOOL_INPUTS,
  ...LIBRARY_MAKER_TOOL_INPUTS,
  ...BRAND_MAKER_TOOL_INPUTS,
  ...SITE_MAKER_TOOL_INPUTS,
  ...CLIP_MAKER_TOOL_INPUTS,
  ...WEB_REFERENCE_TOOL_INPUTS,
  ...STORYBOARD_MAKER_TOOL_INPUTS,
  ...APP_MAKER_TOOL_INPUTS,
  ...MOTION_MAKER_TOOL_INPUTS,
} as const;
export type MakerToolName = keyof typeof MAKER_TOOL_INPUTS;

/** Maker tools that work without a canvas (library scope too). Every other maker tool needs canvas scope. */
export const MAKER_LIBRARY_SCOPE_TOOLS: readonly MakerToolName[] = ["get_facets", "search_web_references"];
export const MAKER_CANVAS_TOOLS: readonly MakerToolName[] = (Object.keys(MAKER_TOOL_INPUTS) as MakerToolName[]).filter(
  (n) => !MAKER_LIBRARY_SCOPE_TOOLS.includes(n),
);

/** Tools no run is offered yet (registered by no MCP server, allowed by no runner). Builders empty their part. */
export const MAKER_TOOLS_PENDING: readonly MakerToolName[] = [
  ...CANVAS_MAKER_PENDING,
  ...LIBRARY_MAKER_PENDING,
  ...BRAND_MAKER_PENDING,
  ...SITE_MAKER_PENDING,
  ...CLIP_MAKER_PENDING,
  ...WEB_REFERENCE_PENDING,
  ...STORYBOARD_MAKER_PENDING,
  ...APP_MAKER_PENDING,
  ...MOTION_MAKER_PENDING,
];

/** Per-run caps of the heavy maker tools (counted in the MCP server's ToolContext.budget; web routes cap again). */
export const MAKER_RUN_CAPS = {
  exports: 6,
  siteBuilds: 4,
  siteEdits: 20,
  renders: 2,
  /** Native nodes one run may add (text, layer, shape, swatch, frames). */
  nodes: 400,
  /** search_web_references calls (each reads one Awwwards listing page). */
  webSearches: 3,
} as const;
