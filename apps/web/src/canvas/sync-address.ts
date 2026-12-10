import { isLoopbackHost, readRemoteOpen } from "@stash/schema";

export type RuntimeCanvasSyncPolicy = {
  localOrigins: readonly string[];
  remoteOrigin?: string;
  remoteSyncHost?: string;
};

export const CANVAS_SYNC_ATTRIBUTE = "data-stash-canvas-sync";

function loopbackPage(origin: string): boolean {
  const url = new URL(origin);
  return url.origin === origin && url.protocol === "http:" && isLoopbackHost(url.hostname);
}

/** The absent attribute preserves the existing build-time URL, including Google and local previews.
 * Once a policy is present, only an exact known page origin can select a connection. */
export function chooseCanvasSyncUrl(pageOrigin: string, rawPolicy: string | null, localUrl: string): string | null {
  if (rawPolicy === null) return localUrl;
  try {
    const policy = JSON.parse(rawPolicy) as RuntimeCanvasSyncPolicy;
    if (!Array.isArray(policy.localOrigins) || !policy.localOrigins.every(origin => typeof origin === "string" && loopbackPage(origin))) return null;
    if (policy.localOrigins.includes(pageOrigin)) {
      const url = new URL(localUrl);
      return (url.protocol === "ws:" || url.protocol === "wss:") && isLoopbackHost(url.hostname) &&
        !url.username && !url.password && !url.hash ? localUrl : null;
    }
    const remote = readRemoteOpen("open", {
      STASH_OPEN_REMOTE_ORIGIN: policy.remoteOrigin, STASH_OPEN_REMOTE_SYNC_HOST: policy.remoteSyncHost,
    });
    return remote.origin === pageOrigin && remote.syncHost ? "wss://" + remote.syncHost : null;
  } catch { return null; }
}
