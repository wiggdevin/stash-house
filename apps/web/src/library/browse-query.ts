import { ListItemsQuerySchema, type ListItemsQuery } from "@stash/schema";

type Params = Record<string, string | string[] | undefined>;

/** No paging and no "more like this" seed in page filter links. Validate each URL field like the existing search page does. */
export function browseQuery(params: Params): ListItemsQuery {
  const values = Object.entries(ListItemsQuerySchema.shape).flatMap(([key, schema]) => {
    if (key === "limit" || key === "cursor" || key === "similarTo") return [];
    const raw = params[key];
    if (key === "type" && Array.isArray(raw)) return [];
    const parsed = schema.safeParse(Array.isArray(raw) ? raw[0] : raw);
    return parsed.success && parsed.data !== undefined && parsed.data !== "" ? [[key, parsed.data]] : [];
  });
  return ListItemsQuerySchema.parse(Object.fromEntries(values));
}
