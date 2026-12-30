/** The tools that save a site page, and the mark each puts at the end of its summary to say which make it saved. The server writes the mark; the chat reads it to find the page an answer built. */
export const SITE_MAKE_TOOLS: ReadonlySet<string> = new Set(["build_site", "edit_site", "rebuild_site_section", "change_site", "duplicate_site"]);
export const MAKE_MARK = /, make ([A-Za-z0-9_-]{1,100})$/;
export const makeMark = (makeId: unknown): string => (typeof makeId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(makeId) ? `, make ${makeId}` : "");
