import type { ItemsPage } from "@stash/schema";
import type { InfiniteData, QueryFunctionContext, QueryKey } from "@tanstack/react-query";
import { ApiError, ApiPendingError } from "./api-client";

export const waitForPicture = {
  retry: (attempt: number, e: Error) => e instanceof ApiPendingError && attempt < 15,
  retryDelay: (_attempt: number, e: Error) => e instanceof ApiPendingError ? e.retryAfterMs : 1000,
};

/** Append to the mounted grid even when the server has discarded its ranking.
 * Walk the new ranking past already visible items, without decoding any cursor. */
export async function readPage<T extends ItemsPage>(
  { client, queryKey, pageParam, signal }: QueryFunctionContext<QueryKey, string | null>,
  load: (cursor: string | null, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  try { return await load(pageParam, signal); }
  catch (e) {
    if (!pageParam || !(e instanceof ApiError && e.status === 410 && e.code === "cursor_expired")) throw e;
    const pages = client.getQueryData<InfiniteData<T>>(queryKey)?.pages ?? [];
    const seen = new Set(pages.flatMap(page => page.items.map(item => item.id)));
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const fresh = await load(cursor, signal);
      const items = fresh.items.filter(item => !seen.has(item.id));
      cursor = fresh.pageInfo.nextCursor;
      if (items.length || !cursor) return { ...fresh, items };
      if (cursors.has(cursor)) throw e;
      cursors.add(cursor);
    }
  }
}
