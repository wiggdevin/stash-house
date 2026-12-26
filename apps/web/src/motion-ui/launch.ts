import { appPath } from "@stash/schema";
import type { Model, ProjectSummary } from "./client";

export const projectPath = (id: string) => `/motion/${encodeURIComponent(id)}`;

export function projectTitle(project: ProjectSummary, component?: string) {
  const name = project.source?.name?.trim();
  if (name) return name;
  const request = project.request.trim().replace(/\s+/g, " ");
  for (const candidate of [project.title, component]) {
    const title = candidate?.replace(/^Motion reference ·\s*(?=\S)/, "").trim();
    if (title && !title.endsWith("…") && title !== request) return title;
  }
  if (!project.source) return "Untitled";
  const seconds = Math.round(project.source.durationMs / 1000);
  return `Video · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Only the transition from an explicit Create can start a run. Reload and
// history navigation must never spend a second run on an unfinished project.
type Launch = { maker?: Model; auditor?: Model; fixRounds: number };
let pending: (Launch & { path: string }) | undefined;
export function launchPath(id: string, lineup: Launch) {
  pending = { path: appPath(projectPath(id)), ...lineup };
  return pending.path;
}
export function takeLaunch(id: string) {
  if (pending?.path !== appPath(projectPath(id))) return;
  const launch = pending;
  pending = undefined;
  return launch;
}
