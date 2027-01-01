import assert from "node:assert/strict";
import test from "node:test";
import { json, LOOP, PAGE, paired, pairedOld, PNG, REMOTE, REMOTE_PATTERN, worker } from "./helpers.ts";

const SRC = "https://cdn.example.com/a.png", HANDLE = "iq_" + "a".repeat(48);
const held = () => json({ imageQueryId: HANDLE, mime: "image/png", bytes: PNG.length, width: 1, height: 1, expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString() }, 201);
const queries = (log: string[]) => log.filter((l) => l.includes("/api/ext/image-queries"));
const noStash = (w: { log: string[]; posts: unknown[] }) => { assert.deepEqual(w.posts, []); assert.equal(w.log.some((l) => l.includes("/api/ext/saves")), false); };
const find = (w: Awaited<ReturnType<typeof worker>>, info: object = {}) => w.menu({ menuItemId: "find-similar", srcUrl: SRC, ...info });

test("find similar: reads the image like a stash, holds it as a query and opens the paired server's search, never stashing", async () => {
  let sent: { type: string | null; body: unknown } | undefined;
  const w = await worker({ store: paired(LOOP), api: (u, init) => {
    if (u.pathname !== "/api/ext/image-queries") return undefined;
    sent = { type: new Headers(init.headers).get("content-type"), body: init.body };
    return held();
  } });
  assert.ok(w.menus.some((m) => m.id === "find-similar" && m.title === "Find similar in Stash House" && m.contexts.join() === "image"));
  assert.equal(await find(w), "stashed");
  assert.deepEqual(w.pageFetches, [SRC]);
  assert.deepEqual(queries(w.log), [`POST ${LOOP}/api/ext/image-queries as aaa`]);
  assert.equal(sent?.type, "image/png");
  assert.ok(sent?.body instanceof Blob && sent.body.size === PNG.length);
  assert.ok(w.log.includes(`tab ${LOOP}/search?imageQueryId=${HANDLE}`));
  noStash(w);
});

test("find similar: an existing pairing from before this feature works without pairing again", async () => {
  const w = await worker({ store: pairedOld(LOOP), api: (u) => (u.pathname === "/api/ext/image-queries" ? held() : undefined) });
  assert.equal(await find(w), "stashed");
  assert.ok(w.log.includes(`tab ${LOOP}/search?imageQueryId=${HANDLE}`));
  noStash(w);
});

test("find similar: a remote team server gets the query and opens its own search", async () => {
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, "https://cdn.example.com/*"], api: (u) => (u.pathname === "/api/ext/image-queries" ? held() : undefined) });
  assert.equal(await find(w), "stashed");
  assert.ok(w.log.includes(`tab ${REMOTE}/search?imageQueryId=${HANDLE}`));
  noStash(w);
});

test("find similar: clear messages when unpaired, too large, unreadable or refused, and never a stash instead", async () => {
  const titleOf = (w: { titles: string[] }) => w.titles.at(-1) ?? "";

  const unpaired = await worker({});
  assert.equal(await find(unpaired), "failed");
  assert.match(titleOf(unpaired), /Connect the Saver to your Stash House first/);
  assert.deepEqual([queries(unpaired.log), unpaired.pageFetches], [[], []]);
  noStash(unpaired);

  const big = new Uint8Array(20 * 1024 * 1024 + 1); big.set(PNG);
  const tooLarge = await worker({ store: paired(LOOP), page: () => new Response(big, { headers: { "content-type": "image/png" } }) });
  assert.equal(await find(tooLarge), "failed");
  assert.match(titleOf(tooLarge), /larger than 20 MB, too large to search with/);
  assert.deepEqual(queries(tooLarge.log), []);
  noStash(tooLarge);

  const notImage = await worker({ store: paired(LOOP), page: () => new Response("<html>hello</html>", { headers: { "content-type": "image/png" } }) });
  assert.equal(await find(notImage), "failed");
  assert.match(titleOf(notImage), /Could not read this image to search with/);
  assert.deepEqual(queries(notImage.log), []);
  noStash(notImage);

  const gone = await worker({ store: paired(LOOP), perms: ["https://cdn.example.com/*"], page: () => new Response("", { status: 404 }) });
  assert.equal(await find(gone), "failed");
  assert.match(titleOf(gone), /Could not read this image to search with/);
  noStash(gone);

  const blocked = await worker({ store: paired(LOOP), page: () => new Response("", { status: 404 }) });
  assert.equal(await find(blocked), "failed");
  assert.equal(titleOf(blocked), "Stash House Saver: Chrome blocked reading this image from cdn.example.com. Allow the Saver to read cdn.example.com in Chrome's site settings, then try again.");
  noStash(blocked);

  const noSrc = await worker({ store: paired(LOOP) });
  assert.equal(await noSrc.menu({ menuItemId: "find-similar" }), "failed");
  assert.match(titleOf(noSrc), /No image address/);
  noStash(noSrc);

  for (const [status, why] of [[401, /pairing has ended/], [413, /too large to search with/], [415, /Could not read this image/], [429, /limit reached: 300 image searches a day/], [500, /HTTP 500/]] as const) {
    const w = await worker({ store: paired(LOOP), api: (u) => (u.pathname === "/api/ext/image-queries" ? (status === 429 ? json({ error: "limit reached: 300 image searches a day" }, 429) : new Response(null, { status })) : undefined) });
    assert.equal(await find(w), "failed", String(status));
    assert.match(titleOf(w), why);
    assert.equal(w.log.some((l) => l.startsWith("tab ")), false);
    noStash(w);
  }

  const badHandle = await worker({ store: paired(LOOP), api: (u) => (u.pathname === "/api/ext/image-queries" ? json({ imageQueryId: "../../etc" }, 201) : undefined) });
  assert.equal(await find(badHandle), "failed");
  assert.equal(badHandle.log.some((l) => l.startsWith("tab ")), false);
  noStash(badHandle);
});

test("find similar: images on the paired server itself are refused before any read", async () => {
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN] });
  assert.equal(await find(w, { srcUrl: `${REMOTE}/media/store/a.png` }, ), "failed");
  assert.match(w.titles.at(-1) ?? "", /own Stash House/);
  assert.deepEqual([w.pageFetches, queries(w.log)], [[], []]);
  noStash(w);
});
