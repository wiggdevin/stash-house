import { AdTemplateIdSchema, type AdTemplateId } from "@stash/schema";
import { z } from "zod";
import { formatRootCall, parseRootProps, plainText } from "../source-util";

export const adLibraryId = "ad", adVersion = 1;
export const contactSheetProps = z.strictObject({
  headline: plainText(200, 1),
  templates: z.array(AdTemplateIdSchema).length(3).refine((t) => new Set(t).size === t.length, "three different templates"),
});
export const readAdSheet = (source: string) => parseRootProps(source, "AdContactSheet", ["headline", "templates"], contactSheetProps, 1024);
export const adSheetSource = (headline: string, templates: readonly AdTemplateId[]) => formatRootCall("AdContactSheet", [headline, templates]);
export const adProgram = (source: string) => { const p = readAdSheet(source); return p ? adSheetSource(p.headline, p.templates) : null; };
