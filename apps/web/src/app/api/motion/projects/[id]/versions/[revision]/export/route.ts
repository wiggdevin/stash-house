import { AgentHttpError } from "@/agent-server/errors";
import { exportProject, mp4Stream } from "@/agent-server/motion/exports";
import { motionRoute, NO_STORE, revisionOf } from "@/agent-server/motion/http";
import { NDJSON_HEADERS, requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/versions/[revision]/export";
/**
 * One file to save. It is never shown as a page of this app: a direct visit downloads it, and if it were opened it would
 * have no origin. An MP4 takes a while to make, so its answer is lines of progress with the file after them; whoever
 * closes it stops the work.
 */
export const GET = motionRoute(path, "GET", async (req, { params }: { params: Promise<{ id: string; revision: string }> }) => {
  const { id, revision } = await params, kind = new URL(req.url).searchParams.get("kind"), scope = requestStoreScope(req), v = revisionOf(revision);
  if (kind === "mp4") {
    const quit = new AbortController(), stop = () => quit.abort(), answer = await mp4Stream(scope, id, v, quit.signal);
    if (req.signal.aborted) stop(); else req.signal.addEventListener("abort", stop, { once: true });
    return new Response(new ReadableStream<Uint8Array>({
      async pull(c) { const r = await answer.next(); if (r.done) c.close(); else c.enqueue(r.value); },
      async cancel() { stop(); await answer.return(); },
    }), { headers: NDJSON_HEADERS });
  }
  if (kind !== "html" && kind !== "react") throw new AgentHttpError(400, "kind is html, react or mp4");
  const { name, type, parts } = exportProject(scope, id, v, kind);
  return new Response(new Blob(parts as BlobPart[]), { headers: {
    ...NO_STORE, "content-type": type, "content-disposition": `attachment; filename="${name.replace(/[^\w.-]/g, "")}"`,
    "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff",
  } });
});
export const OPTIONS = scopedOptions(path);
