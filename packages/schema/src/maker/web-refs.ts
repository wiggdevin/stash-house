import { z } from "zod";
import { str } from "./shared";

export const WEB_REF_MAX = 12;
export const WEB_REF_SET_ID = /^wr_[0-9a-f]{16}$/;
export const WebRefSourceSchema = z.enum(["awwwards", "inspo", "21st"]);
export const WebRefKindSchema = z.enum(["site", "component"]);
export type WebRefKind = z.infer<typeof WebRefKindSchema>;
export const WebRefAwardSchema = z.enum(["sotd", "sotm", "soty", "nominees", "developer", "honorable", "ecommerce", "portfolio", "typography"]);
export type WebRefAward = z.infer<typeof WebRefAwardSchema>;
const WebRefCoverageSchema = z.enum(["exact", "approximate", "none"]);
export type WebRefCoverage = z.infer<typeof WebRefCoverageSchema>;

export const WebRefResultSchema = z.object({
  index: z.number().int().min(0).max(WEB_REF_MAX - 1), slug: str(120), title: str(200),
  studio: str(120).nullable(), tags: z.array(str(60)).max(20), awards: z.array(str(60)).max(8),
  pageUrl: str(300), liveUrl: str(2048).nullable(), savedItemId: str(100).nullable(), kind: WebRefKindSchema.optional(),
});
export type WebRefResult = z.infer<typeof WebRefResultSchema>;

export const WebRefSetSchema = z.object({
  id: z.string().regex(WEB_REF_SET_ID), source: WebRefSourceSchema, q: str(200), used: str(80),
  createdAt: z.string(), results: z.array(WebRefResultSchema).max(WEB_REF_MAX), coverage: WebRefCoverageSchema.optional(),
});
export type WebRefSet = z.infer<typeof WebRefSetSchema>;
