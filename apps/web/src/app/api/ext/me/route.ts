import { scopedOptions } from "@/lib/api-kit";
import { extRoute } from "@/ext-server/guard";

export const dynamic = "force-dynamic";
const path = "/api/ext/me";
export const GET = extRoute(path, "GET", null, (_req, c) =>
  Response.json({ tokenId: c.id, name: c.name, browser: c.browser, scopes: c.scopes, expiresAt: c.expiresAt, server: "stash-house", apiVersion: 1, capabilities: { referenceType: true } }),
);
export const OPTIONS = scopedOptions(path);
