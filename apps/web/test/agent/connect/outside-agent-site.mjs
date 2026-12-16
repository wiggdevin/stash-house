import assert from "node:assert/strict";

assert.equal(process.env.STASH_GEN_PROVIDER, "mock");
assert.equal(process.env.STASH_WEB_PORT, "5580");
assert.equal(process.env.STASH_SYNC_PORT, "5581");
const base = "http://127.0.0.1:5580/api";
async function post(path, body, headers = {}) {
  const res = await fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  assert.ok(res.ok, path + " HTTP " + res.status);
  return res;
}
const title = "Paper studies";
const { id: canvasId } = await (await post("/canvases", { title })).json();
const pair = await post("/agent/connect", {
  action: "create", name: "Scroll check", kind: "mcp", scope: { type: "canvas", canvasId }, seeImages: true,
});
const { token, connection } = await pair.json();
const cookie = pair.headers.get("set-cookie").split(";")[0];
let calls = 0, errors = 0;
async function call(name, args = {}) {
  const res = await post("/agent/connect/mcp", {
    jsonrpc: "2.0", id: ++calls, method: "tools/call", params: { name, arguments: args },
  }, { authorization: "Bearer " + token, accept: "application/json, text/event-stream" });
  const { result, error } = await res.json();
  if (error || result.isError) {
    errors++;
    throw Error(name + " " + (error?.message ?? result.content[0].text));
  }
  const text = result.content[0].text;
  const data = JSON.parse(text.slice(text.indexOf("{")));
  if (name.startsWith("view_")) assert.ok(result.content.some(b => b.type === "image" && b.data.length > 100), text);
  return data;
}
try {
  const info = await call("get_connection");
  assert.equal(info.canvas.name, title);
  assert.equal(info.canvas.id, canvasId);
  console.log("PASS get_connection");
  const { items } = await call("search_library", { kind: "image", limit: 6 });
  assert.ok(items.length);
  console.log("PASS search_library");
  const viewed = await call("view_items", { items: items.map(({ id }) => ({ itemId: id })) });
  const itemId = viewed.shown[0].itemId;
  assert.ok(itemId);
  console.log("PASS view_items");
  const { frameId } = await call("create_frame", { makeType: "site", presetId: "site-desktop" });
  assert.ok(frameId);
  console.log("PASS create_frame");
  const html = `<section data-sc-act="scrub" data-sc-span="2"><div data-sc-stage class="sc-stage">
    <img src="stash:${itemId}" alt="Paper"><p data-sc-cue="0.14 0.44 0.25 0.25" data-sc-reveal="up">Fold</p></div></section>`;
  const built = await call("build_site", { frameId, title, pages: [{ path: "index", title, sections: [{ key: "fold", name: "Fold", html }] }] });
  assert.equal(built.rev, 1);
  console.log("PASS build_site");
  // A plain read omits resolved media and scroll settings: ask for the section.
  const read = await call("read_site", { frameId, page: "index", section: "fold" });
  const elements = read.fragments[0].elements;
  assert.equal(elements.find(e => e.tag === "img").resolved.kind, "image");
  const line = elements.find(e => e.tag === "p");
  assert.equal(line.scroll["data-sc-reveal"], "up");
  console.log("PASS read_site");
  const change = await call("change_site", { frameId, expectRev: read.rev, ops: [
    { op: "scroll", page: "index", stashId: line.stashId, name: "data-sc-reveal", value: null },
  ] });
  assert.equal(change.rev, 2);
  console.log("PASS change_site");
  await call("view_frame", { frameIds: [frameId] });
  console.log("PASS view_frame");
  const mid = await call("view_frame", { frameIds: [frameId], site: { width: 390, act: 0, progress: 0.5 } });
  assert.equal(mid.shown[0].site.viewport, 390);
  assert.ok(Math.abs(mid.shown[0].site.progress - 0.5) < 0.02, JSON.stringify(mid.shown[0].site));
  console.log("PASS view_frame at a scroll position");
  const report = await call("report_friction", { kind: "idea", feature: "Scroll preview", what: "Only the first screen is visible.", idea: "Offer a second still at a scroll cue." });
  assert.ok(report.id);
  console.log("PASS report_friction");
  const final = await call("get_connection");
  assert.equal(final.reports.left, 49);
  assert.equal(final.limits.siteBuilds.left, 3);
  assert.equal(final.limits.siteEdits.left, 19);
  assert.equal(final.limits.views.left, 5);
  assert.equal(final.limits.calls.left, info.limits.calls.max - calls);
  assert.equal(final.lifetime.calls.left, 300 - calls);
  assert.equal(final.lifetime.views.left, 29);
  assert.equal(final.lifetime.siteBuilds.left, 7);
  console.log(`tool calls ${calls}, tool errors ${errors}, calls left ${final.limits.calls.left}`);
} finally {
  await post("/agent/connect", { action: "revoke", id: connection.id }, { cookie });
}
