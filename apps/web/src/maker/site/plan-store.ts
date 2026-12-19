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

function writeWhole(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function readSitePlan(makeId: string): SitePlan {
  try {
    const file = sitePlanFile(makeId);
    if (!existsSync(file)) return EMPTY_PLAN;
    const text = readFileSync(file, "utf8");
    const parsed = SitePlanSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return EMPTY_PLAN;
    let roles: Record<string, z.infer<typeof SiteScrollRoleSchema>> = {};
    try {
      const r = RolesSchema.safeParse(JSON.parse(readFileSync(sitePlanRolesFile(makeId), "utf8")));
      if (r.success && r.data.plan === digest(text)) roles = r.data.roles;
    } catch { /* ignore */ }
    return { ...parsed.data, sections: parsed.data.sections.map((s) => (roles[s.key] ? { ...s, scrollRole: roles[s.key] } : s)) };
  } catch { return EMPTY_PLAN; }
}

export function writeSitePlan(makeId: string, plan: SitePlan): SitePlan {
  const clean = SitePlanSchema.parse(plan);
  if (new Set(clean.sections.map((s) => s.key)).size !== clean.sections.length) throw new Error("two sections share one key");
  const roles: Record<string, string> = {};
  const sections = clean.sections.map(({ scrollRole, ...s }) => (scrollRole && (roles[s.key] = scrollRole), s));
  const text = JSON.stringify({ ...clean, sections });
  writeWhole(sitePlanRolesFile(makeId), JSON.stringify({ plan: digest(text), roles }));
  writeWhole(sitePlanFile(makeId), text);
  return clean;
}
