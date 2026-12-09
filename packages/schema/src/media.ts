import { appPath } from "./app-path";
import type { StoreScope } from "./auth";
import type { MediaRef } from "./primitives";

/** Encode a relative path one segment at a time. Font files have brackets, some names have spaces. */
export function encodeMediaPath(path: string): string {
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Browser URL for a media ref. The web app serves:
 *   /media/library/<path>  from STASH_DATA_HOME (read-only)
 *   /media/store/<path>    from the stash-studio store folder
 * Remote refs return their own URL.
 */
export function mediaUrl(ref: MediaRef, scope?: Pick<StoreScope,"workspaceId">, mode?: "open"|"google"): string {
  const scoped=(path:string)=>mode!==undefined
    ? mode==="google"&&scope&&/^[A-Za-z0-9_-]{1,128}$/.test(scope.workspaceId)?"/w/"+scope.workspaceId+path:path
    : appPath(path,scope&&process.env.STASH_AUTH_MODE==="google"?scope:undefined);
  switch (ref.root) {
    case "library":
      return scoped(`/media/library/${encodeMediaPath(ref.path)}`);
    case "store":
      return scoped(`/media/store/${encodeMediaPath(ref.path)}`);
    case "remote":
      return ref.url;
  }
}

/** Join a packet folder and a packet-relative file ("assets/x.png") into a library path. */
export function joinLibraryPath(folder: string, file: string): string {
  const a = folder.replace(/\/+$/, "");
  const b = file.replace(/^\.?\/+/, "");
  return `${a}/${b}`;
}
