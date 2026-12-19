import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { repoRoot } from "@stash/data/config";
import { connectGuard } from "@/agent-server/connect/http";
import { scopedOptions, scopedRoute } from "@/lib/auth/route-boundary";

export const dynamic = "force-dynamic";
const path = "/api/agent/connect/download";
export const GET = scopedRoute(path, "GET", async (req: Request) => {
  const blocked = connectGuard(req);
  if (blocked) return blocked;
  try {
    const bytes = await readFile(join(repoRoot(), "tools/agent-connect/dist/stash-house-companion.zip"));
    return new Response(new Uint8Array(bytes), {
      headers: { "content-type": "application/zip", "content-disposition": "attachment; filename=stash-house-companion.zip", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-checksum-sha256": createHash("sha256").update(bytes).digest("hex") },
    });
  } catch { return Response.json({ error: "Companion package not built" }, { status: 404 }); }
});
export const OPTIONS = scopedOptions(path);
