/**
 * Stable element ids (`data-stash-id`, STASH_ID_PATTERN). One allocator per page: `s` + page digit + a base-36
 * counter, so a rebuild of the same spec gives the same ids and two pages never share one. A one-section rebuild
 * starts past the page's highest id (`start`), so every other element keeps its id.
 */
export function idAllocator(pageIndex: number, start = 0): () => string {
  let n = start;
  const page = pageIndex.toString(36);
  return () => `s${page}${(n++).toString(36).padStart(3, "0")}`;
}
