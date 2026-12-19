/**
 * Minimal subset of packages/schema/src/maker/site.ts at a12716a (S3b-1 branch point) needed for the WARN 8
 * backwards-compatibility check on SiteStateSchema and SiteWriteResponseSchema.
 */
/* eslint-disable */
import { z } from "zod";
import { HexSchema } from "../../../../../../packages/schema/src/primitives";
import { MakeIdSchema } from "../../../../../../packages/schema/src/maker/makes";
import { SitePagePathSchema } from "../../../../../../packages/schema/src/maker/nodes";
import { itemId } from "../../../../../../packages/schema/src/maker/shared";

const MAX_HTML = 40_000;
const Key = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const Shared = z.strictObject({ html: z.string().min(1).max(MAX_HTML) });
const Section = z.strictObject({ name: z.string().trim().min(1).max(80), html: z.string().min(1).max(MAX_HTML), key: Key.optional() });
const Page = z.strictObject({ path: SitePagePathSchema, title: z.string().trim().min(1).max(120), sections: z.array(Section).min(1).max(24) });
const Spec = z.strictObject({
  title: z.string().trim().min(1).max(120), lang: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("en"),
  palette: z.array(HexSchema).max(12), fontItemIds: z.array(itemId).max(3), pages: z.array(Page).min(1).max(6),
  mode: z.enum(["static", "scroll"]).default("static"), header: Shared.optional(), footer: Shared.optional(),
});
const PageInfo = z.object({ path: z.string(), title: z.string(), file: z.string() });
const Version = z.object({
  rev: z.number().int().min(1), kind: z.enum(["build", "edit", "restore", "section"]), createdAt: z.string(),
  note: z.string().max(200), pages: z.array(PageInfo), bytes: z.number().int().nonnegative(),
  fromRev: z.number().int().min(1).nullable(), warnings: z.array(z.string().max(300)).max(50),
  source: z.enum(["spec", "canvas"]).nullable().default(null),
});
export const SiteStateSchema = z.object({
  makeId: MakeIdSchema, title: z.string(), canvasId: z.string(), frameId: z.string(), rev: z.number().int().min(0),
  pages: z.array(PageInfo), versions: z.array(Version), spec: Spec.nullable(),
  lastExport: z.object({ rev: z.number().int().min(1), folder: z.string(), files: z.number().int(), bytes: z.number().int() }).nullable(),
});
export const SiteWriteResponseSchema = z.object({ state: SiteStateSchema, version: Version });
