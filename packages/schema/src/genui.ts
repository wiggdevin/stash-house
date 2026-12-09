import { z } from "zod";

/**
 * Generated UI (contract: docs/CONTRACT.md "Generated UI"; roadmap 2026-12-08 "Settled design" 1 and 4).
 * A panel is OpenUI Lang text (`source`) written by the agent for one named component library (`libraryId`) at one
 * library `version`. The source is data: the client renders it only through the closed library, never as HTML or
 * script. Owner: integrator; wave 1 slice 1A fills the libraries and the renderer.
 */

/** Longest panel source the app keeps (chat event, saved panel, live-panel node). */
export const GENUI_SOURCE_MAX = 20_000;
/** Most frames one pinned panel controls. */
export const GENUI_TARGETS_MAX = 24;
/** Most keys in a pinned panel's state map. */
export const GENUI_STATE_KEYS_MAX = 32;

/** One library per surface: "chat", "ad", "site", ... (apps/web/src/genui/lib/<surface>/). */
export const GenLibraryIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
/** The library version the source was written for; a reader that does not know it shows one muted line. */
export const GenLibraryVersionSchema = z.number().int().min(1).max(9999);

/** The three fields every panel carries: the chat event, the saved panel and the live-panel node. */
export const GenPanelSourceFields = {
  libraryId: GenLibraryIdSchema,
  version: GenLibraryVersionSchema,
  source: z.string().min(1).max(GENUI_SOURCE_MAX),
} as const;
export const GenPanelSourceSchema = z.strictObject(GenPanelSourceFields);
export type GenPanelSource = z.infer<typeof GenPanelSourceSchema>;

/** A state value: small scalars or a short list of short strings (ids, hexes). No nested objects. */
export const GenPanelStateValueSchema = z.union([
  z.string().max(2000),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string().max(200)).max(50),
]);
export const GenPanelStateKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/);
export const GenPanelStateSchema = z
  .record(GenPanelStateKeySchema, GenPanelStateValueSchema)
  .refine((s) => Object.keys(s).length <= GENUI_STATE_KEYS_MAX, { message: `at most ${GENUI_STATE_KEYS_MAX} state keys` });
export type GenPanelState = z.infer<typeof GenPanelStateSchema>;

/** Node ids a pinned panel controls, set at pin time. A deleted target makes a click do nothing. */
export const GenPanelTargetIdsSchema = z.array(z.string().min(1).max(100)).max(GENUI_TARGETS_MAX);

/** A pinned panel: immutable source + libraryId + version, its targets and a small typed state map. */
export const GenPanelSchema = z.strictObject({
  ...GenPanelSourceFields,
  targetIds: GenPanelTargetIdsSchema,
  state: GenPanelStateSchema,
});
export type GenPanel = z.infer<typeof GenPanelSchema>;
