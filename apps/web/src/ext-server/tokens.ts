import type { StoreScope } from "@stash/schema";
/** Read-only list of extension tokens for the /connect-extension page. The hash never leaves packages/data. */
import { getStore, listCredentials } from "@stash/data";

export interface ExtTokenRow {
  id: string;
  name: string;
  browser: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
}

export function listExtensionTokens(storeScope: StoreScope): ExtTokenRow[] {
  return listCredentials(getStore(storeScope), "extension").map(({ id, name, browser, createdAt, lastUsedAt, expiresAt, revokedAt }) => ({
    id,
    name,
    browser,
    createdAt,
    lastUsedAt,
    expiresAt,
    revokedAt,
  }));
}
