/**
 * The site plan of one make (Maker-D): plan.json beside the revs. Read leniently (a broken or missing file is an empty
 * plan), written whole through a temp file and a rename, so a reader never sees half a file.
 *
 * Section scroll acts (`scrollRole`) live in plan-roles.json, not in plan.json (review 2z rollback): an older build
 * parses plan.json with a strict section schema that has no `scrollRole` and would drop the whole plan. A plan.json
 * written by this build before the split may still hold roles inline; they are read, and a role in plan-roles.json wins.
 *
 * The two files are replaced one after the other, so plan-roles.json carries the sha-256 of the exact plan.json text it
 * was written with (verify round N3). Roles whose digest does not match the plan.json on disk (a crash between the two
 * writes, or an older build that rewrote plan.json) are ignored.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SitePlanSchema, SiteScrollRoleSchema, type SitePlan } from "@stash/schema";
import { z } from "zod";
import { sitePlanFile, sitePlanRolesFile } from "./paths";

const RolesSchema = z.object({ plan: z.string().regex(/^[0-9a-f]{64}$/), roles: z.record(z.string(), SiteScrollRoleSchema) });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const sitePlanTag = (plan: SitePlan) => `"${digest(JSON.stringify(SitePlanSchema.parse(plan)))}"`;

export const EMPTY_PLAN: SitePlan = { sections: [], palette: null, fontItemIds: [], mode: "static" };

export function readSitePlan(makeId: string): SitePlan {
  const file = sitePlanFile(makeId);
  try {
    if (!existsSync(file)) return EMPTY_PLAN;
    const text = readFileSync(file, "utf8");
    const parsed = SitePlanSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return EMPTY_PLAN;
    const roles = readRoles(makeId, digest(text));
    return { ...parsed.data, sections: parsed.data.sections.map((s) => (roles[s.key] ? { ...s, scrollRole: roles[s.key] } : s)) };
  } catch {
    return EMPTY_PLAN;
  }
}

export function writeSitePlan(makeId: string, plan: SitePlan): SitePlan {
  const clean = SitePlanSchema.parse(plan);
  const keys = clean.sections.map((s) => s.key);
  if (new Set(keys).size !== keys.length) throw new Error("two sections share one key");
  const roles: Record<string, string> = {};
  const sections = clean.sections.map(({ scrollRole, ...s }) => {
    if (scrollRole) roles[s.key] = scrollRole;
    return s;
  });
  // Roles first, tied to the plan text that follows: a crash between the two writes leaves roles the read ignores.
  const text = JSON.stringify({ ...clean, sections });
  writeWhole(sitePlanRolesFile(makeId), JSON.stringify({ plan: digest(text), roles }));
  writeWhole(sitePlanFile(makeId), text);
  return clean;
}

function readRoles(makeId: string, planDigest: string): Record<string, z.infer<typeof SiteScrollRoleSchema>> {
  try {
    const parsed = RolesSchema.safeParse(JSON.parse(readFileSync(sitePlanRolesFile(makeId), "utf8")));
    return parsed.success && parsed.data.plan === planDigest ? parsed.data.roles : {};
  } catch {
    return {};
  }
}

function writeWhole(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}
