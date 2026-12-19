import { authenticate, work, WORKER } from "@/agent-server/connect/broker";
import { connectError, connectGuard, reply } from "@/agent-server/connect/http";
import { scopedOptions, scopedRoute } from "@/lib/auth/route-boundary";
import { readJson } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/agent/connect/companion";
export const POST = scopedRoute(path, "POST", async (req: Request) => {
  const blocked = connectGuard(req);
  if (blocked) return blocked;
  try {
    const c = authenticate(req, "companion");
    const parsed = WORKER.safeParse(await readJson(req, 160 * 1024));
    return parsed.success ? reply(work(c, parsed.data)) : Response.json({ error: "Bad request" }, { status: 400 });
  } catch (e) { return connectError(e); }
});
export const OPTIONS = scopedOptions(path);
