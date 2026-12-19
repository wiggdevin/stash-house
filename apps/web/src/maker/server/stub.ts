import { openPlaceProblem } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";

export function rejectForeignHost(req: Request): Response | null {
  const cfg = readAuthConfig();
  return openPlaceProblem(cfg.mode === "open" ? cfg.remote ?? {} : {}, { headers: req.headers }, "host")
    ? Response.json({ error: "forbidden: host is not loopback" }, { status: 403 }) : null;
}
