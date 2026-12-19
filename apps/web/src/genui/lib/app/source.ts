import { GENUI_TARGETS_MAX } from "@stash/schema";
import { z } from "zod";
import { formatRootCall, parseRootProps, plainText, uniqueIds } from "../source-util";

export const appLibraryId = "app", appVersion = 1;
export const flowMapProps = z.strictObject({ title: plainText(100, 1), frameIds: uniqueIds(GENUI_TARGETS_MAX) });
export const readFlowMap = (source: string) => parseRootProps(source, "FlowMap", ["title", "frameIds"], flowMapProps, 4096);
export const flowMapSource = (p: z.infer<typeof flowMapProps>) => formatRootCall("FlowMap", [p.title, p.frameIds]);
export const appProgram = (source: string) => { const p = readFlowMap(source); return p ? flowMapSource(p) : null; };
