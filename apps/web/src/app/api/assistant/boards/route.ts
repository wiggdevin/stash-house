import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** GET /api/assistant/boards: `{boards: [{id, title, kind user|library, count}]}`, user boards first, at most 500.
 * Saves go only to `kind: "user"` boards. */
import { allBoards } from "@/library/server/catalog";
import { guarded } from "@/library/server/http";
import { withAssistant } from "@/assistant-server/guard";
import { assistantBoard } from "@/assistant-server/view";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  return withAssistant(req, "boards:read", "list_boards", ({ store }) => {
    const all = allBoards(store);
    const ordered = [...all.filter((b) => b.origin === "user"), ...all.filter((b) => b.origin !== "user")];
    return Response.json({ boards: ordered.slice(0, 500).map(assistantBoard), total: all.length });
  });
}

const GET = guarded(handleGET);
const scopedGET = scopedRoute("/api/assistant/boards", "GET", GET);
export { scopedGET as GET };
export const OPTIONS = scopedOptions("/api/assistant/boards");
