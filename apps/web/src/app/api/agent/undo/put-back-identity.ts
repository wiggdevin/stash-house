import { RowIdentitySchema, type StoreAgentChange } from "@stash/schema";

/**
 * Whether a put-back carries #11's row identities (1825ed0): every kit member and pick it names, as it writes it back
 * and as the undo left it, and every kit member, pick and favorite it lists as an item's known dependent
 * (`member:<row key>#<identity>`, `pick:…`, `favorite:<user>#<identity>`). Only then can the undo route tell the row
 * the undo left from one a person removed and made again since, with the same contents, order and times: its check
 * compares rows whole, identities included (readChangeRows reads each kit member and pick with its identity). A
 * put-back taken before rows had identities lacks them, and a row nothing has touched since still has none, so that
 * row would read as the same; its dependents are tagged with arrival numbers or `-` instead. Such a put-back is never
 * replayed.
 */
export function carriesRowIdentities(change: StoreAgentChange): boolean {
  const rows = [...change.rows.memberships, ...change.rows.picks].flatMap((d) => [d.before, d.after]);
  const tagged = (change.knownDependents ?? []).flatMap((k) => k.dependents).filter((t) => /^(member|pick|favorite):/.test(t));
  return rows.every((r) => r === null || RowIdentitySchema.safeParse(r.identity).success)
    && tagged.every((t) => RowIdentitySchema.safeParse(t.slice(t.lastIndexOf("#") + 1)).success);
}
