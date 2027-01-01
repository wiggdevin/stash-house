import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SitePlanSchema, SiteScrollRoleSchema, type SitePlan } from "@stash/schema";
import { z } from "zod";
import { sitePlanFile, sitePlanRolesFile } from "./paths";

const RolesSchema = z.object({ plan: z.string().regex(/^[0-9a-f]{64}$/), roles: z.record(z.string(), SiteScrollRoleSchema) });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const sitePlanTag = (plan: SitePlan) => `"${digest(JSON.stringify(SitePlanSchema.parse(plan)))}"`;
export const EMPTY_PLAN: SitePlan = { sections: [], palette: null, fontItemIds: [], mode: "static" };

function stageFile(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try { writeFileSync(tmp, text); return tmp; }
  catch (e) { rmSync(tmp, { force: true }); throw e; }
}

export function readSitePlan(makeId: string): SitePlan {
  try {
    const file = sitePlanFile(makeId);
    if (!existsSync(file)) return EMPTY_PLAN;
    const text = readFileSync(file, "utf8"), parsed = SitePlanSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return EMPTY_PLAN;
    let roles: Record<string, z.infer<typeof SiteScrollRoleSchema>> = Object.create(null);
    try {
      const r = RolesSchema.safeParse(JSON.parse(readFileSync(sitePlanRolesFile(makeId), "utf8")));
      if (r.success && r.data.plan === digest(text)) roles = Object.assign(Object.create(null), r.data.roles);
    } catch { /* ignore */ }
    return { ...parsed.data, sections: parsed.data.sections.map((s) => (Object.hasOwn(roles, s.key) ? { ...s, scrollRole: roles[s.key] } : s)) };
  } catch { return EMPTY_PLAN; }
}

export function writeSitePlan(makeId: string, plan: SitePlan): SitePlan {
  const clean = SitePlanSchema.parse(plan);
  if (new Set(clean.sections.map((s) => s.key)).size !== clean.sections.length) throw new Error("two sections share one key");
  const roles: Record<string, string> = {};
  const sections = clean.sections.map(({ scrollRole, ...s }) => (scrollRole && (roles[s.key] = scrollRole), s));
  const text = JSON.stringify({ ...clean, sections }), rolesText = JSON.stringify({ plan: digest(text), roles });
  const planFile = sitePlanFile(makeId), rolesFile = sitePlanRolesFile(makeId);
  const prevRoles = existsSync(rolesFile) ? readFileSync(rolesFile, "utf8") : null;
  let rolesTmp: string | null = null, planTmp: string | null = null, rolesMoved = false;
  try {
    rolesTmp = stageFile(rolesFile, rolesText);
    planTmp = stageFile(planFile, text);
    renameSync(rolesTmp, rolesFile); rolesTmp = null; rolesMoved = true;
    renameSync(planTmp, planFile); planTmp = null;
    return clean;
  } catch (e) {
    if (rolesMoved) {
      try {
        if (prevRoles === null) rmSync(rolesFile, { force: true });
        else { const restore = stageFile(rolesFile, prevRoles); renameSync(restore, rolesFile); }
      } catch { /* best-effort rollback */ }
    }
    throw e;
  } finally {
    if (rolesTmp) rmSync(rolesTmp, { force: true });
    if (planTmp) rmSync(planTmp, { force: true });
  }
}
