import { scopedOptions } from "@/lib/api-kit";
import { allBoards } from "@/library/server/catalog";
import { assistantRoute } from "@/assistant-server/guard";
import { assistantBoard } from "@/assistant-server/view";

export const dynamic = "force-dynamic";
const path = "/api/assistant/boards";
export const GET = assistantRoute(path, "GET", "boards:read", "list_boards", ({ store }) => {
  const all = allBoards(store);
  return Response.json({ boards: [...all.filter((b) => b.origin === "user"), ...all.filter((b) => b.origin !== "user")].slice(0, 500).map(assistantBoard), total: all.length });
});
export const OPTIONS = scopedOptions(path);
