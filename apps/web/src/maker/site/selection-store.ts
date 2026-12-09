/**
 * The site element Devin clicked in a site preview, shared with the canvas agent layer, which sends it as
 * `context.siteSelection` so a chat message can edit that element (edit_site). One value per tab; the site editor
 * sets it on click and clears it when the selection goes away or the editor unmounts.
 */
import { AgentContextSchema, type AgentContext } from "@stash/schema";

export type SiteSelectionContext = NonNullable<AgentContext["siteSelection"]>;

const Schema = AgentContextSchema.shape.siteSelection.unwrap();
let current: SiteSelectionContext | null = null;

export function getSiteSelection(): SiteSelectionContext | null {
  return current;
}

/** Stores a valid selection (text cut to the schema cap); anything invalid clears it. */
export function setSiteSelection(next: SiteSelectionContext | null): void {
  if (!next) {
    current = null;
    return;
  }
  const parsed = Schema.safeParse({ ...next, text: next.text.slice(0, 500) });
  current = parsed.success ? parsed.data : null;
}

/** Clears the selection only when it still belongs to this make (another editor may have set a newer one). */
export function clearSiteSelection(makeId: string): void {
  if (current?.makeId === makeId) current = null;
}
