import { WebRefSetSchema } from "@stash/schema";
import { ToolError } from "../errors";
import { untrusted } from "../untrusted";
import type { ToolHandlers } from "../tools";
import { call, post, takeMakerBudget } from "./http";

type Names = "search_web_references";

export const handlers: Pick<ToolHandlers, Names> = {
  async search_web_references(ctx, input) {
    takeMakerBudget(ctx, "webSearches");
    const json = await call<unknown>(ctx, "/web-references/search", post(input), (m) => m);
    const set = WebRefSetSchema.safeParse(json);
    if (!set.success) throw new ToolError("the Stash House web API sent an answer the web reference tool cannot read");
    return untrusted({
      setId: set.data.id, used: set.data.used, source: set.data.source, coverage: set.data.coverage ?? "exact",
      results: set.data.results.map((r) => ({ index: r.index, title: r.title, studio: r.studio, tags: r.tags, awards: r.awards, liveUrl: r.liveUrl, kind: r.kind ?? "site" })),
      note: "Shown to the user as a grid in the chat; he saves the ones he wants. You cannot save them. Describe what you found in a line or two. coverage: exact = every filter applied, approximate = the used field says what was not applied, none = nothing matched (try fewer filters).",
    });
  },
};

export const descriptions: Record<Names, string> = {
  search_web_references: "Search website design references (one call reads one Awwwards listing page or the local Inspo catalogue; at most 3 calls per run). q: plain words such as a style, industry or technology (\"portfolio\", \"ecommerce\", \"webgl\"). Optional filters: award (sotd, sotm, soty, nominees, developer, honorable, ecommerce, portfolio, typography), tags (up to 5), technology (\"three.js\"), color (#RRGGBB, Awwwards only). source \"awwwards\" (default) or \"inspo\" (a local catalogue of sites and component patterns: no network, so no screenshots; kind \"site\" or \"component\"). Answers titles, studios, tags, awards, kind and a coverage field (exact, approximate or none); the user sees the cards in the chat and saves the ones he wants.",
};
