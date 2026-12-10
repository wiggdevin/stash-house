/**
 * Maker-layer route scaffold (integrator). Every maker route checks the caller first, then answers 501 until its
 * builder replaces the handler. The UI treats 501 as "not available yet" (agent-ui/client.ts).
 */
import { openPlaceProblem } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { guarded, rejectForeignCaller } from "@/library/server/http";

export type MakerArea = "Maker-A" | "Maker-B" | "Maker-C" | "Maker-D" | "Maker-E";

/**
 * Caller check for the read-only site preview route only. The preview iframe is sandboxed without
 * allow-same-origin, so its own CSS, image, font and link requests come from an opaque origin and carry
 * `Sec-Fetch-Site: cross-site`; rejectForeignCaller would refuse them. The Host must still be loopback or the configured remote open host.
 */
export function rejectForeignHost(req: Request): Response | null {
  const cfg = readAuthConfig();
  return openPlaceProblem(cfg.mode === "open" ? cfg.remote ?? {} : {}, {headers:req.headers}, "host")
    ? Response.json({ error: "forbidden: host is not loopback" }, { status: 403 }) : null;
}

// Dynamic routes receive { params }; the stub never reads it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function notBuiltRoute(area: MakerArea, what: string, opts: { hostOnly?: boolean } = {}): (req: Request, ctx?: any) => Promise<Response> {
  return guarded(async (req: Request) => {
    const denied = opts.hostOnly ? rejectForeignHost(req) : rejectForeignCaller(req);
    if (denied) return denied;
    return Response.json({ error: `not built yet: ${what} (${area})` }, { status: 501 });
  });
}
