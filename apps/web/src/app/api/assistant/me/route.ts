import { scopedOptions } from "@/lib/api-kit";
import { assistantAllowance, assistantGrantAllowance, assistantRoute, assistantSaveSwitchedOn } from "@/assistant-server/guard";
import { ASSISTANT_API_VERSION } from "@/assistant-server/view";

export const dynamic = "force-dynamic";
const path = "/api/assistant/me";
export const GET = assistantRoute(path, "GET", null, "get_library_access", ({ credential, store }) =>
  Response.json({ scopes: credential.scopes, ...assistantAllowance(store, credential.id), ...assistantGrantAllowance(store, credential), expiresAt: credential.expiresAt, savingOn: assistantSaveSwitchedOn(), version: ASSISTANT_API_VERSION }),
);
export const OPTIONS = scopedOptions(path);
