import { ListItemsQuerySchema, type ListItemsQuery } from "@stash/schema";

export function browseQuery(params: Record<string, string | string[] | undefined>): ListItemsQuery {
  const values = Object.entries(ListItemsQuerySchema.shape).flatMap(([key, schema]) => {
    if (key === "limit" || key === "cursor" || key === "similarTo") return [];
    const raw = params[key];
    if (key === "type" && Array.isArray(raw)) return [];
    const parsed = schema.safeParse(Array.isArray(raw) ? raw[0] : raw);
    return parsed.success && parsed.data !== undefined && parsed.data !== "" ? [[key, parsed.data]] : [];
  });
  return ListItemsQuerySchema.parse(Object.fromEntries(values));
}
