# Agent research API (`POST /api/agent/research`)

The web research route behind the agent's `research_web` and `save_web_asset` tools and the chat's research results
grid. Code: `apps/web/src/app/api/agent/research/route.ts`, `apps/web/src/agent-server/research.ts`. Shared types:
`packages/schema/src/agent-research.ts`.

## Search (`action` absent or `"search"`)

Body: `query` and/or `url` (one is required), `mode` (`search`, `fetch` or `images`), `sources`, `limit` (1 to 50).

**Sources.** Canonical ids are `url`, `web`, `inspo`, `awwwards` and `21st`. Accepted aliases are `page` and
`fetch` (url), `search` and `images` (web), `catalog` and `local` (inspo), and `21st.dev` and `twentyfirst` (21st).
An unknown name is a 400 with `reason: "unknown_source"`. No `sources` field, or an empty list, means every source.

**Skips and refusals.** A chosen source that cannot run for this request is listed in `sources.skipped` with its
reason: `no url given`, `fetch mode inspects the url only`, `needs a text query`, `21st.dev has no image results` or
`not available`. If none of the chosen sources can run, the answer is a 400 with `reason: "source_unusable"`.
`mode: "fetch"` with a text query and without `url` among the chosen sources is a 400 with
`reason: "source_conflict"`, returned before anything is fetched. With no text query, `web` still inspects a `url`
given on its own.

**Answer.** `results`, `warnings`, `retrievedAt` and `sources` (`requested`, `searched`, `skipped` and `failed`,
where each failure carries `retryable`). Every result has:
- `id`: `rr_` plus 16 hex characters of the normalised URL's sha256. The id is stable across calls.
- `savable`: true only when the URL passes the checks that saving applies, so it never promises a save the server
  would refuse on sight.
- `provenance`: `source`, `query`, `pageUrl`, `retrievedAt` and `alsoFoundIn` (the other chosen sources that returned
  the same URL).

## Save (`action: "save"`)

Body: `url`, plus optional `title`, `boardId`, `kind`, `tags`, `notes`, `summary`, `resultId` and `provenance`.
Pass a result's `id` as `resultId` and its whole `provenance` unchanged.

**Evidence.** The saved item keeps `provenance.sourceMeta.research`. That record holds the claim's fields, plus
`verified` and `evidence`. Only a full echo of one search the server still holds for this URL counts as `matched`,
which sets `verified: true`.

| `evidence` | When |
|---|---|
| `matched` | The claim gives every field, and they equal exactly one held search. |
| `unmatched` | The claim contradicts every held search, or `resultId` names another URL. |
| `ambiguous` | The claim fits more than one held search, or omits a field and a dropped search could be the one it means. |
| `expired` | The claim names a search older than what the server still holds (age, count or restart). |
| `missing` | The claim names a search time, the server holds nothing for this URL, and it has dropped nothing then. |
| `insufficient` | There is no claim, the claim has no `retrievedAt`, or a partial claim fits one held search. |

Any outcome other than `matched` keeps the client's cleaned claim, unverified.

**Duplicates.** Saving an existing item answers 200 with `deduplicated: true` and `matchedBy`. `url` means the
same normalised URL. `content` means the same image or video bytes, matched by the item's recorded `sha256`, which a
media replacement drops. A new item answers 201. `saveIds` lists the board saves the call added. `boardWarning` says
that the item was saved but adding it to the board failed.

## Failures and agent runs

Every failure body carries `retryable`. It is true only when a remote host was busy, slow or unreachable. Bad input,
refusals and internal errors are permanent for that request.

A save made by an agent run commits only together with its change on the run's receipt and journal. A run that cannot
take the change is refused before anything is fetched. The refusal body is `{ error, code: null, reason, changed:
false, retryable: false }`, with status 409 when the run is full, 503 when the journal is unavailable and 403 for
another actor's run.
