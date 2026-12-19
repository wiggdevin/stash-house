import { appPath } from "./app-path";
import type { StoreScope } from "./auth";
import type { MediaRef } from "./primitives";

export const encodeMediaPath = (path: string): string =>
  path.split("/").filter((s) => s.length > 0).map(encodeURIComponent).join("/");

export function mediaUrl(ref: MediaRef, scope?: Pick<StoreScope, "workspaceId">, mode?: "open" | "google"): string {
  if (ref.root === "remote") return ref.url;
  const path = `/media/${ref.root}/${encodeMediaPath(ref.path)}`;
  return mode !== undefined
    ? mode === "google" && scope && /^[A-Za-z0-9_-]{1,128}$/.test(scope.workspaceId) ? `/w/${scope.workspaceId}${path}` : path
    : appPath(path, scope && process.env.STASH_AUTH_MODE === "google" ? scope : undefined);
}

export const joinLibraryPath = (folder: string, file: string): string =>
  `${folder.replace(/\/+$/, "")}/${file.replace(/^\.?\/+/, "")}`;
