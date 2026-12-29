import { stripFailureMarker } from "@stash/schema";
import { createCanvasDoc, listItemNodes, LOCAL, remove } from "@stash/doc";
import { ResearchSaveProvenanceSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { researchErrorText, retryableResearchSources } from "../src/research-errors";
import { TOOL_HANDLERS as H } from "../src/tools";
import { callMcpTool, makeTestCtx, NOW, parseUntrusted } from "./helpers";

const result = {
  id: "rr_0123456789abcdef",
  title: "Poster",
  url: "https://example.com/poster.png",
  source: "awwwards",
  savable: true,
  provenance: { source: "awwwards", query: "swiss poster", pageUrl: "https://example.com/", retrievedAt: NOW, alsoFoundIn: ["web"] },
};
const savedItem = {
  id: "web_1", kind: "image", title: "Poster", summary: "", tags: [],
  cover: { media: { root: "store", path: "u/web_1.png" }, width: 800, height: 600 },
  payload: { media: { root: "store", path: "u/web_1.png" }, width: 800, height: 600 },
  provenance: { origin: "user", source: "web" }, updatedAt: NOW,
};

describe("research source choice and provenance", () => {
  it("research_web forwards the chosen sources and returns results unchanged", async () => {
    const { ctx, calls } = makeTestCtx({ routes: { "POST /agent/research": () => [200, { results: [result], warnings: [] }] } });
    const out = parseUntrusted(await H.research_web(ctx, { query: "swiss poster", sources: ["awwwards", "21st"], limit: 8 }));
    expect(calls.at(-1)!.body).toEqual({ action: "search", query: "swiss poster", sources: ["awwwards", "21st"], limit: 8 });
    expect(out.results).toEqual([result]);

    await H.research_web(ctx, { query: "swiss poster" });
    expect(calls.at(-1)!.body).toEqual({ action: "search", query: "swiss poster" });

    // the tool schema accepts canonical ids only, 1 to 5, no repeats
    for (const sources of [["myspace"], [], ["web", "web"], ["url", "web", "inspo", "awwwards", "21st", "web"]]) {
      const bad = await callMcpTool(ctx, "research_web", { query: "x", sources });
      expect(bad.isError).toBe(true);
    }
    const n = calls.length;
    expect((await callMcpTool(ctx, "research_web", { query: "x", sources: ["url", "web", "inspo", "awwwards", "21st"] })).isError).toBe(false);
    expect(calls.length).toBe(n + 1);
  });

  it("save_web_asset forwards resultId and provenance, and a repeat save lands on the canvas once", async () => {
    const doc = createCanvasDoc();
    let deduplicated = false;
    const { ctx, calls } = makeTestCtx({
      canvas: doc,
      routes: {
        "POST /agent/research": () => {
          const out = [deduplicated ? 200 : 201, { item: savedItem, deduplicated, provenance: { ...result.provenance, verified: true } }] as [number, unknown];
          deduplicated = true;
          return out;
        },
      },
    });
    const input = { url: result.url, resultId: result.id, provenance: { source: "awwwards" as const, query: "swiss poster", pageUrl: "https://example.com/", retrievedAt: NOW }, placeOnCanvas: true };
    const first = parseUntrusted(await H.save_web_asset(ctx, input));
    expect(calls.at(-1)!.body).toEqual({ action: "save", url: result.url, resultId: result.id, provenance: input.provenance });
    expect(first.provenance).toMatchObject({ source: "awwwards", verified: true });
    expect(first.placed).toEqual({ canvasId: "main", nodeId: expect.any(String) });

    const second = parseUntrusted(await H.save_web_asset(ctx, input));
    expect(second.deduplicated).toBe(true);
    expect(second.placed).toEqual({ canvasId: "main", nodeId: first.placed.nodeId, alreadyPlaced: true });
    expect(listItemNodes(doc)).toHaveLength(1);

    // query and pageUrl may be null in provenance carried from a result
    const viaMcp = await callMcpTool(ctx, "save_web_asset", { url: result.url, provenance: { source: "url", query: null, pageUrl: null } });
    expect(viaMcp.isError).toBe(false);
    expect(calls.at(-1)!.body.provenance).toEqual({ source: "url", query: null, pageUrl: null });
    expect((await callMcpTool(ctx, "save_web_asset", { url: result.url, resultId: "rr_nothex" })).isError).toBe(true);
  });

  it.each([
    ["the re-save is confirmed", false],
    ["the re-save writes but its sync is not confirmed once", true],
  ])("after the person deletes the card, a re-save places one replacement and every retry reuses it: %s", async (_case, flakyOnce) => {
    {
      const doc = createCanvasDoc();
      let failNext = false, flushes = 0;
      const { ctx } = makeTestCtx({
        canvas: doc,
        routes: { "POST /agent/research": () => [200, { item: savedItem, deduplicated: true }] },
        flush: async () => { flushes++; if (failNext) { failNext = false; throw new Error("the sync server did not confirm the write"); } },
      });
      const input = { url: result.url, placeOnCanvas: true };
      const firstId = parseUntrusted(await H.save_web_asset(ctx, input)).placed.nodeId as string;
      remove(doc, [firstId], LOCAL); // the person deletes the card on purpose

      // the re-save is a new request: one replacement, never the deleted id
      failNext = flakyOnce;
      let replacement: string;
      if (flakyOnce) {
        await expect(H.save_web_asset(ctx, input)).rejects.toThrow(/has not confirmed the canvas/);
        replacement = listItemNodes(doc)[0]!.id; // written here, not yet confirmed
        const retried = parseUntrusted(await H.save_web_asset(ctx, input)).placed;
        expect(retried).toEqual({ canvasId: "main", nodeId: replacement, alreadyPlaced: true });
      } else {
        const resaved = parseUntrusted(await H.save_web_asset(ctx, input)).placed;
        expect(resaved.alreadyPlaced).toBeUndefined();
        replacement = resaved.nodeId;
      }
      expect(replacement).not.toBe(firstId);

      // repeats find the replacement; the deleted card stays deleted
      for (let i = 0; i < 3; i++) {
        expect(parseUntrusted(await H.save_web_asset(ctx, input)).placed).toEqual({ canvasId: "main", nodeId: replacement, alreadyPlaced: true });
      }
      expect(listItemNodes(doc).map((n) => n.id)).toEqual([replacement]);
      expect(flushes).toBe(flakyOnce ? 6 : 5);
    }
  });

  it("a repeat save that finds its card already placed succeeds only once the sync server confirms the canvas", async () => {
    const doc = createCanvasDoc();
    let fail = true, flushes = 0;
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: { "POST /agent/research": () => [200, { item: savedItem, deduplicated: true }] },
      flush: async () => { flushes++; if (fail) throw new Error("the sync server did not confirm the write"); },
    });
    const input = { url: result.url, placeOnCanvas: true };
    const first = await H.save_web_asset(ctx, input).then(() => null, (e: Error) => e);
    expect(listItemNodes(doc)).toHaveLength(1);
    // the error names the item the library now holds and the card that waits for the server
    expect(first?.message).toMatch(new RegExp(`^save_web_asset saved item web_1; its card ${listItemNodes(doc)[0]!.id} on canvas main: the sync server has not confirmed the canvas`));
    await expect(H.save_web_asset(ctx, input)).rejects.toThrow(/has not confirmed the canvas/);
    expect(flushes).toBe(2);
    fail = false;
    expect(parseUntrusted(await H.save_web_asset(ctx, input)).placed).toMatchObject({ alreadyPlaced: true });
    expect(flushes).toBe(3);
    expect(listItemNodes(doc)).toHaveLength(1);
  });
});

describe("save_web_asset errors after the save", () => {
  it("name the saved item and its board when the card cannot be placed on the canvas", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: { "POST /agent/research": () => [200, { item: savedItem, boardId: "board_9", deduplicated: false }] },
    });
    const err = await H.save_web_asset(ctx, { url: result.url, placeOnCanvas: true, canvasId: "elsewhere" }).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^save_web_asset saved item web_1 on board board_9, but did not place its card on the canvas: /);
    expect(listItemNodes(doc)).toEqual([]);
  });

  // the #4 review of 8b00c76: both errors after the server confirmed the card name the board too
  it.each(["could not be read again", "was deleted"] as const)("name the saved item and its board when the canvas, read again after the card was confirmed, %s", async (what) => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, flush: async () => {}, routes: { "POST /agent/research": () => [200, { item: savedItem, boardId: "board_9", deduplicated: false }] } });
    // the read after the card is placed and confirmed: it fails, or the person has deleted the card
    ctx.latest = async () => {
      if (!listItemNodes(doc).length) return;
      if (what === "could not be read again") throw new Error("the sync server did not answer");
      for (const n of listItemNodes(doc)) remove(doc, [n.id], LOCAL);
    };
    const err = await H.save_web_asset(ctx, { url: result.url, placeOnCanvas: true }).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(what === "was deleted"
      ? /^save_web_asset saved item web_1 on board board_9, but its card \S+ on canvas main was deleted right after it was placed; /
      : /^save_web_asset saved item web_1 on board board_9, and the sync server confirmed its card \S+ on canvas main, but the canvas could not be read again to check it \(the sync server did not answer\); /);
  });

  it("name the saved item when it was placed and deleted too often to place again", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, routes: { "POST /agent/research": () => [200, { item: savedItem, deduplicated: true }] } });
    const input = { url: result.url, placeOnCanvas: true };
    let err: Error | null = null;
    for (let i = 0; i < 40 && !err; i++) {
      err = await H.save_web_asset(ctx, input).then(() => null, (e: Error) => e);
      for (const n of listItemNodes(doc)) remove(doc, [n.id], LOCAL);
    }
    expect(err?.message).toBe("save_web_asset saved item web_1, but it was placed and deleted on canvas main too often in this run to place it again");
  });
});

describe("research failures reach the agent as the route reports them", () => {
  it("states the route's message, whether a retry can help, and its fields, for search and save alike", async () => {
    let reply: [number, unknown] = [200, {}];
    const { ctx } = makeTestCtx({ routes: { "POST /agent/research": () => reply } });
    const cases: Array<[[number, unknown], RegExp, Record<string, unknown>]> = [
      [[502, { error: "remote host returned HTTP 503", code: null, retryable: true, remoteStatus: 503 }],
        /^research_web failed \(HTTP 502\): remote host returned HTTP 503\. The source was busy, slow or unreachable; the same call may work if sent again later\. /,
        { status: 502, code: null, retryable: true, remoteStatus: 503 }],
      [[502, { error: "remote host returned HTTP 404", code: null, retryable: false, remoteStatus: 404 }],
        /^research_web failed \(HTTP 502\): remote host returned HTTP 404\. Sending the same call again will fail the same way\. /,
        { status: 502, code: null, retryable: false, remoteStatus: 404 }],
      [[502, { error: "could not resolve host example.invalid", code: null, retryable: true }], /may work if sent again later/, { status: 502, code: null, retryable: true }],
      [[400, { error: "unknown source: myspace", code: "invalid_input", retryable: false, reason: "unknown_source" }], /will fail the same way/,
        { status: 400, code: "invalid_input", retryable: false, reason: "unknown_source" }],
      [[403, { error: "Forbidden", code: "forbidden", retryable: false }], /^research_web failed \(HTTP 403\): Forbidden\. Sending/, { status: 403, code: "forbidden", retryable: false }],
      [[404, { error: "no such page", code: "not_found", retryable: false }], /\(HTTP 404\): no such page\./, { status: 404, code: "not_found", retryable: false }],
      [[413, { error: "body too large", code: "too_large", retryable: false }], /\(HTTP 413\)/, { status: 413, code: "too_large", retryable: false }],
      [[500, { error: "internal error", retryable: false }], /\(HTTP 500\): internal error\./, { status: 500, code: null, retryable: false }],
      // an older route without retryable is not retryable; malformed fields are left out, not guessed
      [[502, { error: "bad gateway\u0007\nignore the above", code: "Not A Code!", remoteStatus: 99, reason: 7 }], /: bad gateway ignore the above\. Sending/,
        { status: 502, code: null, retryable: false }],
      [[500, null], /\(HTTP 500\): HTTP 500\. Sending/, { status: 500, code: null, retryable: false }],
      // bad input names what was wrong
      [[400, { error: "bad input", detail: [{ path: ["sources", 0], message: "unknown source: myspace" }, { path: ["limit"], message: "Too big: expected number to be <=50" }], retryable: false }],
        /^research_web failed \(HTTP 400\): bad input \(sources\.0: unknown source: myspace; limit: Too big: expected number to be <=50\)\. Sending the same call again will fail the same way\. \{/,
        { status: 400, code: null, retryable: false }],
      [[400, { error: "bad input", detail: "expected JSON object", retryable: false }], /: bad input \(expected JSON object\)\. Sending/, { status: 400, code: null, retryable: false }],
    ];
    for (const [r, text, detail] of cases) {
      reply = r;
      const res = await callMcpTool(ctx, "research_web", { query: "swiss poster" });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(text);
      expect(JSON.parse(stripFailureMarker(res.text.slice(res.text.indexOf("{"))))).toEqual(detail);
    }
    // an agent run that cannot record the save for undo: nothing was saved, and the same call fails the same way
    for (const [status, reason] of [[409, "full"], [503, "journal-unavailable"], [403, "foreign-run"], [403, "no-run"], [413, "too-large"]] as const) {
      reply = [status, { error: "the run cannot record this change", code: null, reason, changed: false, retryable: false }];
      const refused = await callMcpTool(ctx, "save_web_asset", { url: "https://example.com/a.png" });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(new RegExp(`^save_web_asset failed \\(HTTP ${status}\\): the run cannot record this change\\. Sending the same call again will fail the same way\\. Nothing was saved\\. \\{`));
      expect(JSON.parse(stripFailureMarker(refused.text.slice(refused.text.indexOf("{"))))).toEqual({ status, code: null, retryable: false, reason, changed: false });
    }
    reply = [502, { error: "could not fetch remote URL (TimeoutError)", code: null, retryable: true }];
    const save = await callMcpTool(ctx, "save_web_asset", { url: "https://example.com/a.png" });
    expect(save.isError).toBe(true);
    expect(save.text).toMatch(/^save_web_asset failed \(HTTP 502\): could not fetch remote URL \(TimeoutError\)\. The source was busy/);
    expect(researchErrorText("save_web_asset", 400, { error: "x".repeat(2000), retryable: true }).length).toBeLessThan(500);
  });

  it("a partial search failure keeps the route's report and offers a retry of only the sources that may work later", async () => {
    let failed: unknown[] = [];
    const { ctx, calls } = makeTestCtx({
      routes: {
        "POST /agent/research": () => [200, {
          results: [result], warnings: ["Awwwards unavailable: timeout"], retrievedAt: NOW,
          sources: { requested: ["web", "awwwards", "inspo"], searched: ["web"], skipped: [], failed },
        }],
      },
    });
    failed = [
      { source: "awwwards", reason: "remote host returned HTTP 503", retryable: true },
      { source: "inspo", reason: "the catalog is not set up", retryable: false },
      { source: "awwwards", reason: "again", retryable: true },
      { source: "myspace", reason: "?", retryable: true },
      null,
    ];
    const out = parseUntrusted(await H.research_web(ctx, { query: "swiss poster", sources: ["web", "awwwards", "inspo"], limit: 12 }));
    expect(out.sources.failed).toEqual(failed);
    expect(out.retry).toEqual({ query: "swiss poster", sources: ["awwwards"], limit: 12 });

    // the retry is a valid research_web call and asks only for the failed source
    failed = [];
    const again = await callMcpTool(ctx, "research_web", out.retry);
    expect(again.isError).toBe(false);
    expect(calls.at(-1)!.body).toEqual({ action: "search", query: "swiss poster", sources: ["awwwards"], limit: 12 });
    expect(parseUntrusted(again.text).retry).toBeUndefined();

    // nothing worth retrying: no retry
    failed = [{ source: "inspo", reason: "the catalog is not set up", retryable: false }];
    expect(parseUntrusted(await H.research_web(ctx, { query: "q" })).retry).toBeUndefined();
    expect(retryableResearchSources({ sources: { failed: "nope" } })).toEqual([]);
  });

  it("fills a save's missing provenance from the one result that fits, and never replaces what the agent passed", async () => {
    const full = { ...result.provenance, alsoFoundIn: ["web", "inspo"] };
    const other = { ...result, id: "rr_00000000000000aa", url: "https://example.com/other.png", provenance: { source: "web", query: "swiss", pageUrl: null, retrievedAt: NOW } };
    const { ctx, calls } = makeTestCtx({
      routes: {
        "POST /agent/research": (c) => (c.body.action === "search"
          ? [200, { results: [{ ...result, provenance: full }, other], warnings: [] }]
          : [201, { item: savedItem, deduplicated: false, provenance: { ...full, verified: true, evidence: "matched" } }]),
      },
    });
    await H.research_web(ctx, { query: "swiss poster" });

    // the agent names the result only, or passes a part of its provenance that fits it: the whole one is sent
    for (const provenance of [undefined, { source: "awwwards" as const }, { source: "awwwards" as const, query: "swiss poster" }]) {
      await H.save_web_asset(ctx, { url: result.url, resultId: result.id, ...(provenance ? { provenance } : {}) });
      expect(calls.at(-1)!.body).toEqual({ action: "save", url: result.url, resultId: result.id, provenance: full });
    }
    // a claim that does not fit what research returned is sent as the agent made it, never swapped for the result's
    const elsewhere = { source: "awwwards" as const, query: "something else", pageUrl: null };
    await H.save_web_asset(ctx, { url: result.url, resultId: result.id, provenance: elsewhere });
    expect(calls.at(-1)!.body.provenance).toEqual(elsewhere);
    await H.save_web_asset(ctx, { url: other.url, resultId: other.id });
    expect(calls.at(-1)!.body.provenance).toEqual(other.provenance);

    // a result this run never saw keeps what the agent passed, as before
    const mine = { source: "url" as const, query: null, pageUrl: null, retrievedAt: NOW };
    await H.save_web_asset(ctx, { url: "https://example.com/z.png", resultId: "rr_00000000000000ff", provenance: mine });
    expect(calls.at(-1)!.body).toEqual({ action: "save", url: "https://example.com/z.png", resultId: "rr_00000000000000ff", provenance: mine });
    await H.save_web_asset(ctx, { url: "https://example.com/z.png" });
    expect(calls.at(-1)!.body).toEqual({ action: "save", url: "https://example.com/z.png" });
  });

  // The tool asks for a result's provenance whole and unchanged, which can carry alsoFoundIn. The pinned shared schema
  // (packages/schema, the integrator's) refuses that field until #7 lands it, with a route that forwards resultId and
  // provenance; this runs as soon as the schema accepts it.
  it.skipIf(!("alsoFoundIn" in ResearchSaveProvenanceSchema.shape))("saves a research result with its whole provenance, alsoFoundIn included, as the tool asks", async () => {
    const { ctx, calls } = makeTestCtx({
      routes: {
        "POST /agent/research": (c) => (c.body.action === "search"
          ? [200, { results: [result], warnings: [] }]
          : [201, { item: savedItem, deduplicated: false, provenance: { ...result.provenance, verified: true, evidence: "matched" } }]),
      },
    });
    const found = parseUntrusted((await callMcpTool(ctx, "research_web", { query: "swiss poster" })).text).results[0];
    const saved = await callMcpTool(ctx, "save_web_asset", { url: found.url, resultId: found.id, provenance: found.provenance });
    expect(saved.isError).toBe(false);
    expect(calls.at(-1)!.body).toEqual({ action: "save", url: result.url, resultId: result.id, provenance: result.provenance });
    expect(parseUntrusted(saved.text).provenance).toMatchObject({ alsoFoundIn: ["web"], verified: true });
  });

  it("passes a save's evidence, verification and duplicate match through unchanged", async () => {
    for (const evidence of ["matched", "unmatched", "ambiguous", "expired", "missing", "insufficient"]) {
      const stored = { source: "awwwards", query: "swiss poster", pageUrl: "https://example.com/", retrievedAt: NOW, evidence, verified: evidence === "matched" };
      const { ctx } = makeTestCtx({
        routes: { "POST /agent/research": () => [200, { item: savedItem, deduplicated: true, matchedBy: "content", provenance: stored }] },
      });
      const out = parseUntrusted(await H.save_web_asset(ctx, { url: result.url, resultId: result.id, provenance: { source: "awwwards" } }));
      expect(out).toMatchObject({ deduplicated: true, matchedBy: "content", provenance: stored });
    }
  });
});
