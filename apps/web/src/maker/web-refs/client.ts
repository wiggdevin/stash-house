import { appPath } from "@stash/schema";
/** Browser client of /api/web-references (the chat grid). Errors carry the server's plain message. */
import { WebRefSetSchema, type WebRefSet } from "@stash/schema";
import { z } from "zod";

export class WebRefHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "WebRefHttpError";
  }
}

/** The set id in a search_web_references tool line ("8 web references, set wr_…"), or null. */
export function setIdOfSummary(summary: string): string | null {
  return /\bset (wr_[0-9a-f]{16})$/.exec(summary)?.[1] ?? null;
}

export const thumbUrl = (setId: string, index: number) => appPath(`/api/web-references/${setId}/${index}/thumb`);

async function call<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new WebRefHttpError(0, "The local server did not answer.");
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    throw new WebRefHttpError(res.status, typeof o.error === "string" && o.error ? o.error : `Request failed (HTTP ${res.status}).`);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new WebRefHttpError(res.status, "The server sent an answer this page does not understand.");
  return parsed.data;
}

const SavedSchema = z.object({ item: z.object({ id: z.string() }), already: z.boolean() });

export const webRefApi = {
  set: (setId: string, signal?: AbortSignal): Promise<WebRefSet> => call(appPath(`/api/web-references/${setId}`), WebRefSetSchema, { signal }),
  save: (setId: string, index: number): Promise<{ itemId: string; already: boolean }> =>
    call(appPath(`/api/web-references/${setId}/${index}/save`), SavedSchema, { method: "POST" }).then((r) => ({ itemId: r.item.id, already: r.already })),
};
