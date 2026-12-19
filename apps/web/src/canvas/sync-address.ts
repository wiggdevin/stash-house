import { isLoopbackHost, readRemoteOpen } from "@stash/schema";

export type RuntimeCanvasSyncPolicy = { localOrigins: readonly string[]; remoteOrigin?: string; remoteSyncHost?: string };
export const CANVAS_SYNC_ATTRIBUTE = "data-stash-canvas-sync";

const loopbackPage = (origin: string) => {
  const u = new URL(origin);
  return u.origin === origin && u.protocol === "http:" && isLoopbackHost(u.hostname);
};

export function chooseCanvasSyncUrl(pageOrigin: string, rawPolicy: string | null, localUrl: string): string | null {
  if (rawPolicy === null) return localUrl;
  try {
    const policy = JSON.parse(rawPolicy) as RuntimeCanvasSyncPolicy;
    if (!Array.isArray(policy.localOrigins) || !policy.localOrigins.every((o) => typeof o === "string" && loopbackPage(o))) return null;
    if (policy.localOrigins.includes(pageOrigin)) {
      const u = new URL(localUrl);
      return (u.protocol === "ws:" || u.protocol === "wss:") && isLoopbackHost(u.hostname) && !u.username && !u.password && !u.hash ? localUrl : null;
    }
    const remote = readRemoteOpen("open", { STASH_OPEN_REMOTE_ORIGIN: policy.remoteOrigin, STASH_OPEN_REMOTE_SYNC_HOST: policy.remoteSyncHost });
    return remote.origin === pageOrigin && remote.syncHost ? "wss://" + remote.syncHost : null;
  } catch { return null; }
}
