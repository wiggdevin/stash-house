import { appPath } from "@stash/schema";
/** Browser calls of the inspiration direction routes (handlers.ts). Answers are parsed before use. */
import { z } from "zod";
import { directionProps } from "@/genui/lib/direction/source";

const DirectionAnswer = z.object({ direction: directionProps, libraryId: z.literal("direction"), version: z.literal(1), source: z.string().max(2048) });
export type DirectionAnswer = z.infer<typeof DirectionAnswer>;

const ComponentRefSchema = z.object({
  id: z.number(),
  name: z.string().max(100),
  url: z.string().regex(/^https:\/\/21st\.dev\//),
  from: z.string().max(80).nullable(),
  used: z.string().max(80).nullable(),
  motion: z.boolean(),
});
export type ComponentRefView = z.infer<typeof ComponentRefSchema>;
const ComponentAnswer = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("results"), query: z.string(), results: z.array(ComponentRefSchema).max(8) }),
  z.object({ mode: z.literal("links"), query: z.string(), reason: z.enum(["no_key", "refused", "unavailable"]), home: z.literal("https://21st.dev/") }),
]);
/** `local_only` is the browser's own reason: the server refuses this search (403) outside the Mac running Stash House. */
export type ComponentAnswer = z.infer<typeof ComponentAnswer> | { mode: "links"; query: string; reason: "local_only"; home: "https://21st.dev/" };

class InspoHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function post<T>(path: string, body: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const error = (json as { detail?: unknown; error?: unknown } | null) ?? null;
    throw new InspoHttpError(typeof error?.detail === "string" ? error.detail : typeof error?.error === "string" ? error.error : `request failed (${res.status})`, res.status);
  }
  return schema.parse(json);
}

export const inspoApi = {
  direction: (itemIds: readonly string[], signal?: AbortSignal) => post(appPath("/api/inspo/direction"), { itemIds }, DirectionAnswer, signal),
  components: (q: string, signal?: AbortSignal): Promise<ComponentAnswer> =>
    post(appPath("/api/inspo/components"), { q }, ComponentAnswer, signal).catch((e: unknown) => {
      if (e instanceof InspoHttpError && e.status === 403) return { mode: "links", query: q, reason: "local_only", home: "https://21st.dev/" } as const;
      throw e;
    }),
};
