import { z } from "zod";
import { nodeId, str } from "./maker/shared";

export const GENUI_SOURCE_MAX = 20_000;
export const GENUI_TARGETS_MAX = 24;
const GENUI_STATE_KEYS_MAX = 32;

export const GenPanelSourceFields = {
  libraryId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  version: z.number().int().min(1).max(9999),
  source: z.string().min(1).max(GENUI_SOURCE_MAX),
} as const;

export const GenPanelStateValueSchema = z.union([str(2000), z.number(), z.boolean(), z.null(), z.array(str(200)).max(50)]);
export const GenPanelStateSchema = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/), GenPanelStateValueSchema)
  .refine((s) => Object.keys(s).length <= GENUI_STATE_KEYS_MAX, { message: `at most ${GENUI_STATE_KEYS_MAX} state keys` });
export type GenPanelState = z.infer<typeof GenPanelStateSchema>;

export const GenPanelTargetIdsSchema = z.array(nodeId).max(GENUI_TARGETS_MAX);
export const GenPanelSchema = z.strictObject({ ...GenPanelSourceFields, targetIds: GenPanelTargetIdsSchema, state: GenPanelStateSchema });
export type GenPanel = z.infer<typeof GenPanelSchema>;
