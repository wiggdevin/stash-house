// Hover button, board menu, picker, and panel/worker board synchronization tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { boardRows, menuPosition, nextRow, orderBoards } from "../src/board-menu.ts";
import { asHoverSave, eligible, enterAnimation, exitAnimation, HOVER_BTN, HOVER_ORIGINS, hoverFailure, placeButton, reconcile, springEasing } from "../src/hover-logic.ts";
import { gate, HoverEl, HoverImg, json, LOOP, mountHover, mountPanel, paired, REMOTE, settle, src, worker } from "./helpers.ts";

const PAGE_URL = "https://site.example.test/page", GALLERY = "https://gallery.example.test/";
const alpha = { id: "b_a", title: "Textures" }, beta = { id: "b_b", title: "Type" };
const boards10 = Array.from({ length: 10 }, (_, i) => ({ id: String(i), title: "Study " + i }));
const hoverImg = { type: "hover-save", url: "https://cdn.example.test/detail.png", kind: "image" };
const getDest = { type: "hover-destination" }, changed = { type: "stash-hover-destination-changed" };
const menuMsg = { type: "hover-boards", destination: boards10[1] }, pickMsg = { ...menuMsg, type: "hover-save", url: GALLERY + "image.png", pick: boards10[7] };
const pickerEv = (target: HoverEl, key = "", isTrusted = true) => ({ target, key, isTrusted, preventDefault() {}, stopPropagation() {} });
const nextTurn = () => new Promise<void>((r) => setImmediate(r));
const hoverClick = async (h: Awaited<ReturnType<typeof mountHover>>, el: HoverEl) => { h.pointerOver(el); await h.advance(150); h.clickBtn(); await h.flushMicrotasks(); };

test("hover logic: eligibility, placement, spring, animations, message guard, reconcile, failure text, and source invariants", () => {
  assert.deepEqual([eligible({ left: 0, top: 0, width: 48, height: 48 }, 1280, 800), eligible({ left: 0, top: 0, width: 47, height: 400 }, 1280, 800), eligible({ left: 0, top: 900, width: 400, height: 400 }, 1280, 800)], [true, false, false]);
  assert.deepEqual([placeButton({ left: 100, top: 50, width: 400, height: 300 }, 1280, 800), placeButton({ left: -50, top: -200, width: 400, height: 600 }, 1280, 800)], [{ x: 110, y: 60 }, { x: 10, y: 10 }]);
  const edge = placeButton({ left: 1250, top: 790, width: 400, height: 400 }, 1280, 800);
  assert.ok(edge.x + HOVER_BTN.w <= 1280 && edge.y + HOVER_BTN.h <= 800 && placeButton({ left: 1250, top: 100, width: 400, height: 400 }, 1280, 800, 200).x === 1280 - 200 - 4);

  const s = springEasing(), v = s.easing.slice(7, -1).split(", ").map(Number);
  assert.ok(s.duration >= 150 && s.duration <= 450 && v[0] === 0 && v.at(-1) === 1 && Math.max(...v) > 1 && Math.max(...v) < 1.05);
  assert.ok(enterAnimation(true).keyframes.every((k) => !("transform" in k)) && exitAnimation(true).keyframes.every((k) => !("transform" in k)));
  assert.ok(/scale\(0\.9\)/.test(String(enterAnimation(false).keyframes[0]!.transform)) && enterAnimation(false).options.fill === "backwards" && exitAnimation(false).options.fill === "forwards");

  const ok = asHoverSave({ type: "hover-save", url: "https://cdn.example.com/a.jpg", kind: "image", alt: "x".repeat(900), w: 800, h: 600, pageUrl: "https://evil.example" });
  assert.deepEqual([ok && Object.keys(ok).sort(), ok!.alt.length], [["alt", "h", "kind", "type", "url", "w"], 500]);
  for (const bad of [{ type: "hover-save", url: "javascript:alert(1)" }, { type: "save", url: "https://a.example/a.png" }, { type: "hover-save", url: "https://a.example/" + "a".repeat(3000) }]) assert.equal(asHoverSave(bad), null);
  assert.equal(asHoverSave({ type: "hover-save", url: "https://a.example/a.png", w: -1, h: 1.5 })!.w, 0);
  assert.deepEqual([reconcile(true, false), reconcile(false, true), reconcile(false, false), reconcile(true, true), HOVER_ORIGINS], ["register", "unregister", "none", "none", ["https://*/*"]]);
  assert.deepEqual(hoverFailure({ ok: false, error: "Not paired with Stash House." }), { label: "Failed · Try the side panel", reason: "Not paired with Stash House.", aria: "Stash failed: Not paired with Stash House. Try the side panel." });
  assert.equal(hoverFailure(undefined).aria, "Stash failed: The stash did not reach Stash House. Try the side panel.");

  const hover = src("src/hover.ts"), sw = src("src/sw.ts"), panel = src("src/panel/panel.ts"), css = src("src/panel/panel.css");
  for (const re of [/attachShadow\(\{ mode: "closed" \}\)/, /all: initial !important; position: fixed !important;[^"]*width: 0 !important; height: 0 !important/, /btn\.style\.transform = `translate\(/, /if \(!e\.isTrusted \|\| !target/, /stash-hover-teardown/, /label\.textContent = f\.label/, /btn\.title = f\.reason/, /btn\.setAttribute\("aria-label", f\.aria\)/, /button\[data-state="error"\] \{[^}]*width: auto;/, /=== "error" \? 3200 : STASHED_MS/, /placeButton\(target\.getBoundingClientRect\(\), innerWidth, innerHeight, btn\.offsetWidth\)/]) assert.match(hover, re);
  assert.doesNotMatch(hover, /style\.(left|top|width|height|margin)\s*=/);
  for (const ev of ["pointerover", "pointerout", "scroll", "resize"]) assert.match(hover, new RegExp(`removeEventListener\\("${ev}"`));
  for (const re of [/sender\.tab && !sender\.url\?\.startsWith\(`chrome-extension:/, /pageUrl: tab\.url, pageTitle: tab\.title \?\? "", boardId: s\.defaultBoardId \?\? undefined, method: "hover"/, /if \(!\(await hoverWanted\(\)\)\) throw new Error\("Hover stashing is off"\)/, /case "unpair":[\s\S]*?forgetPairing\(s\)/, /async function forgetPairing[\s\S]*?reconcileHover\(\)/, /onStartup\.addListener\(\(\) => void reconcileHover/]) assert.match(sw, re);
  const hv = /function hoverView[\s\S]*?\n}\n/.exec(panel)![0], rt = /function recentThumbView[\s\S]*?\n}/.exec(panel)?.[0] ?? "";
  assert.ok(hv.indexOf("chrome.permissions.request") > 0 && !hv.slice(hv.indexOf("onclick"), hv.indexOf("chrome.permissions.request")).includes("await"));
  assert.ok(/"Show Stash on images and videos on https pages"/.test(panel) && !/as you browse/.test(panel) && /!r\.cover \|\| thumb === ""/.test(rt) && /"No preview"/.test(rt) && /\.recent \.thumb \.none \{[^}]*font-size: 9px;/.test(css));
});

test("board-menu logic: recents order, filtering before 8-row cap, arrow wrap, and viewport placement", () => {
  const ordered = orderBoards(boards10, ["8", "missing", "7", "8"]);
  assert.deepEqual([boardRows(ordered, "").map((b) => b.id), boardRows(ordered, " STUDY 9 "), boardRows(ordered, "missing")], [["8", "7", "0", "1", "2", "3", "4", "5"], [boards10[9]], []]);
  assert.deepEqual([nextRow("ArrowDown", -1, 3), nextRow("ArrowUp", -1, 3), nextRow("ArrowUp", 0, 3), nextRow("ArrowDown", 2, 3), nextRow("ArrowDown", -1, 0)], [0, 2, 2, 0, -1]);
  assert.ok(menuPosition({ left: 300, right: 440, top: 50, bottom: 82 }, 960, 640, 358, { left: 290, right: 560, bottom: 240 }).x + 240 < 290);
  assert.deepEqual([menuPosition({ left: 1390, right: 1430, top: 820, bottom: 852 }, 1440, 900, 358), menuPosition({ left: 64, right: 160, top: 10, bottom: 42 }, 190, 220, 358)], [{ x: 1194, y: 456, maxHeight: 808 }, { x: 6, y: 48, maxHeight: 166 }]);
});

test("worker board menu & picks: verified saves, guards, malformed payloads, offline errors, cancellation, Library null pick, and retry", async () => {
  const mkW = (extra?: { page?: (u: string) => any; api?: (u: URL, i: RequestInit) => any }) => worker({
    store: paired(LOOP, { hover: true, defaultBoardId: "1", defaultBoardTitle: "Study 1" }), perms: ["https://*/*"],
    api: (u, i) => extra?.api?.(u, i) ?? (u.pathname === "/api/ext/boards" ? json({ boards: boards10 }) : undefined), page: extra?.page,
  });

  const w1 = await mkW();
  assert.deepEqual([(await w1.content(menuMsg, GALLERY)).data[0], (await w1.content(pickMsg, GALLERY)).ok, w1.posts.map((p) => p.meta.boardId), (await w1.panel({ type: "defaultBoard" })).data, (await w1.content(getDest, GALLERY)).data], [boards10[1], true, ["7"], "7", boards10[7]]);
  await w1.panel({ type: "setDefaultBoard", boardId: "4", boardTitle: "Study 4" });
  assert.deepEqual([(await w1.content({ ...menuMsg, destination: boards10[4] }, GALLERY)).data.slice(0, 3), (await w1.content(pickMsg, GALLERY)).destinationChanged, w1.posts.length], [[boards10[4], boards10[7], boards10[1]], true, 1]);

  const w2 = await mkW();
  assert.deepEqual([(await w2.content(menuMsg, "http://gallery.example.test/")).ok, (await w2.content({ ...pickMsg, pick: { id: "7", title: "Changed" } }, GALLERY)).ok, (await w2.content({ ...pickMsg, pick: { id: "gone", title: "Study 7" } }, GALLERY)).destinationChanged], [false, false, true]);
  for (const invalid of [{ clientSaveId: "bad" }, { url: "https://" }, { url: undefined }, { kind: "link" }, { w: -1 }, { h: "big" }, { alt: 42 }, { best: "bad" }, { link: false }, { pick: {} }]) assert.equal((await w2.content({ ...pickMsg, ...invalid }, GALLERY)).error, "Unknown message");
  w2.api.fn = async () => { throw new Error("offline"); };
  for (const msg of [menuMsg, pickMsg, { ...pickMsg, pick: null }]) assert.equal((await w2.content(msg, GALLERY)).ok, false);
  w2.store.hover = false;
  assert.deepEqual([(await w2.content(menuMsg, GALLERY)).ok, (await w2.content(pickMsg, GALLERY)).ok, w2.store.defaultBoardId, w2.pageFetches, w2.log.some((l) => l.includes("POST"))], [false, false, "1", [], false]);

  const started = gate(), resume = gate();
  const w3 = await mkW({ page: (u) => (u.endsWith("/a.png") ? (started.open(), resume.wait) : undefined) });
  const a = w3.content({ type: "hover-save", destination: boards10[1], url: GALLERY + "a.png" }, GALLERY);
  await started.wait; const b = await w3.content(pickMsg, GALLERY); resume.open();
  assert.deepEqual([b.ok, (await a).destinationChanged, w3.store.defaultBoardId, w3.posts.length], [true, true, "7", 1]);

  const w4 = await mkW(), lib = { ...pickMsg, pick: null };
  assert.deepEqual([(await w4.content({ ...lib, destination: boards10[2] }, GALLERY)).destinationChanged, w4.store.defaultBoardId, (await w4.content(lib, GALLERY)).ok, w4.posts.map((p) => p.meta.boardId)], [true, "1", true, [undefined]]);
  await w4.panel({ type: "boards" });
  assert.deepEqual([(await w4.panel({ type: "defaultBoard" })).data, await w4.content(getDest, GALLERY), (await w4.content({ ...pickMsg, destination: null }, GALLERY)).ok, w4.posts.map((p) => p.meta.boardId)], [null, { ok: true, data: null }, true, [undefined, "7"]]);
  w4.api.fn = (u) => (u.pathname === "/api/ext/boards" ? json({ boards: boards10 }) : json({ error: "failed" }, 400));
  assert.deepEqual([(await w4.content({ ...pickMsg, destination: boards10[7], pick: boards10[3] }, GALLERY)).ok, w4.store.defaultBoardId], [false, "3"]);
});

test("panel/worker board sync: createBoard, initial auto-select, multi-window refresh, racing first boards, late createBoard after unpair, hover-picked broadcast", async () => {
  let id = "1";
  const p0 = await mountPanel({ worker: (m) => ({ ok: true, data: m.type === "status" ? { paired: true, server: LOOP, defaultBoardId: id } : m.type === "boards" ? boards10.map((b) => ({ ...b, title: id === "7" && b.id === id ? "Renamed" : b.title, count: 0 })) : m.type === "defaultBoard" ? id : [] }) });
  const sel = (p: typeof p0) => p.app.querySelectorAll(".board").find((b) => b.ariaPressed === "true")?.dataset.boardId;
  assert.equal(sel(p0), "1"); id = "7"; p0.notify({ type: "stash-board-picked" }); await settle();
  assert.equal(sel(p0), "7");
  assert.match(p0.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "7")!.textContent, /Renamed/);

  const w1 = await worker({
    store: paired(LOOP, { defaultBoardId: "b_old", hover: true }), perms: ["https://*/*"],
    api: (u, i) => (u.pathname === "/api/ext/boards" ? (i.method === "POST" ? json({ board: { id: "b_new", title: JSON.parse(String(i.body)).title, count: 0 } }, 201) : json({ boards: [{ id: "b_old", title: "Old Board", count: 1 }] })) : u.pathname === "/api/ext/saves" && i.method === "GET" ? json({ items: [] }) : undefined),
  });
  const p1 = await mountPanel({ worker: (m) => w1.withSwChrome(() => w1.panel(m)) });
  p1.app.querySelectorAll("input").find((el) => el.placeholder === "New board")!.value = "Fresh Board";
  await p1.app.querySelectorAll("button").find((el) => el.textContent === "Add")!.onclick!(); await settle();
  assert.deepEqual([sel(p1), (await w1.withSwChrome(() => w1.content({ ...hoverImg, destination: { id: "b_new", title: "Fresh Board" } }, PAGE_URL))).ok, w1.posts[0]!.meta.boardId, p1.sent.some((m) => m.type === "setDefaultBoard")], ["b_new", true, "b_new", false]);
  await p1.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "b_old")!.onclick!(); await settle();
  assert.deepEqual([await w1.withSwChrome(() => w1.content(getDest, PAGE_URL)), w1.log.filter((s) => s.includes("GET") && s.includes("/api/ext/boards")).length], [{ ok: true, data: { id: "b_old", title: "Old Board" } }, 1]);

  const w2 = await worker({ store: paired(LOOP, { hover: true }), perms: ["https://*/*"], api: (u, i) => (u.pathname === "/api/ext/boards" ? json({ boards: [{ id: "b_first", title: "First Board", count: 0 }] }) : u.pathname === "/api/ext/saves" && i.method === "GET" ? json({ items: [] }) : undefined) });
  await mountPanel({ worker: (m) => w2.withSwChrome(() => w2.panel(m)) });
  assert.deepEqual([(await w2.withSwChrome(() => w2.content({ ...hoverImg, destination: { id: "b_first", title: "First Board" } }, PAGE_URL))).ok, w2.posts[0]?.meta.boardId], [true, "b_first"]);

  const w3 = await worker({ store: paired(LOOP, { defaultBoardId: "b_a", hover: false }), perms: ["https://*/*"], api: (u, i) => (u.pathname === "/api/ext/boards" ? json({ boards: [{ ...alpha, count: 1 }, { ...beta, count: 1 }] }) : u.pathname === "/api/ext/saves" && i.method === "GET" ? json({ items: [] }) : undefined) });
  const p3 = await mountPanel({ worker: (m) => w3.withSwChrome(() => w3.panel(m)) });
  await w3.withSwChrome(() => w3.panel({ type: "setDefaultBoard", boardId: "b_b" }));
  await p3.$("#hover-toggle")!.onclick!(); await settle();
  assert.deepEqual([w3.store.defaultBoardId, sel(p3)], ["b_b", "b_b"]);

  const bg = gate<Response>();
  const w4 = await worker({ store: paired(LOOP, { hover: true }), perms: ["https://*/*"], api: (u, i) => (u.pathname === "/api/ext/boards" ? bg.wait : u.pathname === "/api/ext/saves" && i.method === "GET" ? json({ items: [] }) : undefined) });
  const p4P = mountPanel({ worker: (m) => w4.withSwChrome(() => w4.panel(m)) }); await settle();
  await w4.withSwChrome(() => w4.panel({ type: "setDefaultBoard", boardId: "b_picked" }));
  bg.open(json({ boards: [{ id: "b_first", title: "First", count: 0 }, { id: "b_picked", title: "Picked", count: 0 }] }));
  assert.deepEqual([w4.store.defaultBoardId, sel(await p4P)], ["b_picked", "b_picked"]);

  const cg = gate<Response>();
  const w5 = await worker({ store: paired(LOOP, { defaultBoardId: "b_old", hover: false }), perms: ["https://*/*"], api: (u, i) => (u.pathname === "/api/ext/boards" ? (i.method === "POST" ? cg.wait : json({ boards: [{ id: "b_old", title: "Old", count: 1 }] })) : u.pathname === "/api/ext/saves" && i.method === "GET" ? json({ items: [] }) : undefined) });
  const p5 = await mountPanel({ worker: (m) => w5.withSwChrome(() => w5.panel(m)) });
  p5.app.querySelectorAll("input").find((el) => el.placeholder === "New board")!.value = "Late";
  const addRun = p5.app.querySelectorAll("button").find((el) => el.textContent === "Add")!.onclick!(); await settle();
  await w5.withSwChrome(() => w5.panel({ type: "unpair" }));
  cg.open(json({ board: { id: "b_new", title: "Late", count: 0 } }, 201)); await addRun; await settle();
  assert.deepEqual([w5.store.defaultBoardId, p5.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "b_new")], [undefined, undefined]);
});

test("worker hover destination safety: single shared lookup, stale click rejection, mid-download abort, clientSaveId, racing panel writes, and paired-page guards", async () => {
  const w1 = await worker({ store: paired(LOOP, { hover: true, defaultBoardId: alpha.id }), perms: ["https://*/*"], api: (u) => (u.pathname === "/api/ext/boards" ? json({ boards: [{ ...alpha, count: 4 }, beta] }) : undefined) });
  const read = () => w1.content(getDest, PAGE_URL);
  assert.deepEqual([await Promise.all([read(), read()]), await read(), w1.log.filter((s) => s.includes("/api/ext/boards")).length, (await w1.content({ type: "boards" }, PAGE_URL)).ok], [[{ ok: true, data: alpha }, { ok: true, data: alpha }], { ok: true, data: alpha }, 1, false]);
  await w1.panel({ type: "unpair" });
  assert.deepEqual([w1.store.defaultBoardTitle, (await read()).ok], [undefined, false]);

  const w2 = await worker({ store: paired(LOOP, { hover: true, defaultBoardId: beta.id, defaultBoardTitle: beta.title }), perms: ["https://*/*"] });
  for (const destination of [undefined, null, beta.id, alpha, { ...beta, title: "Old name" }, { ...alpha, title: beta.title }]) {
    for (const media of [hoverImg, { ...hoverImg, kind: "video" }, { type: "hover-save-svg", index: 0, hash: 1 }]) {
      const r = await w2.content({ ...media, destination }, PAGE_URL);
      assert.deepEqual([r.ok, r.destinationChanged], [false, true]);
    }
  }
  assert.ok(w2.pageFetches.length === 0 && !w2.log.some((s) => /inject|POST/.test(s)));

  const started = gate(), resume = gate(), fixedId = "11111111-2222-4333-8444-555555555555";
  const w3 = await worker({ store: paired(LOOP, { hover: true, defaultBoardId: alpha.id, defaultBoardTitle: alpha.title }), perms: ["https://*/*"], page: (u) => (u.includes("abort") ? (started.open(), resume.wait) : undefined) });
  await w3.content({ ...hoverImg, destination: alpha, clientSaveId: fixedId }, PAGE_URL);
  await w3.content({ ...hoverImg, destination: alpha, clientSaveId: fixedId }, PAGE_URL);
  assert.deepEqual(w3.posts.map((p) => p.meta.clientSaveId), [fixedId, fixedId]);
  const pending = w3.content({ ...hoverImg, url: "https://cdn.example.test/abort.png", destination: alpha }, PAGE_URL);
  await started.wait; await w3.panel({ type: "setDefaultBoard", boardId: beta.id, boardTitle: beta.title }); resume.open();
  assert.deepEqual([(await pending).destinationChanged, w3.posts.length], [true, 2]);

  const s2 = gate(), r2 = gate(), list = gate<Response>();
  const w4 = await worker({ store: paired(LOOP, { hover: true }), perms: ["https://*/*"], page: () => (s2.open(), r2.wait), api: (u, i) => (u.pathname === "/api/ext/boards" ? (i.method === "POST" ? json({ board: beta }, 201) : list.wait) : undefined) });
  const ref = w4.panel({ type: "boards" }), batch = w4.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: [{ url: hoverImg.url, kind: "image", w: 300, h: 200, alt: "" }], pageUrl: PAGE_URL, pageTitle: "", boardId: alpha.id, boardTitle: alpha.title });
  await s2.wait; await w4.panel({ type: "createBoard", title: beta.title }); list.open(json({ boards: [alpha] })); r2.open();
  assert.deepEqual([(await ref).ok, (await batch).data[0].item.id, await w4.content(getDest, PAGE_URL)], [true, "i1", { ok: true, data: beta }]);

  const w5 = await worker({ store: paired(REMOTE, { hover: true, defaultBoardId: alpha.id, defaultBoardTitle: alpha.title }), perms: ["https://*/*"] });
  for (const r of [await w5.content(getDest, REMOTE), await w5.content(getDest, PAGE_URL, REMOTE), await w5.content(getDest, PAGE_URL, null)]) assert.deepEqual([r.ok, r.data], [false, undefined]);
  w5.perms.clear();
  assert.ok(!(await w5.content(getDest, PAGE_URL)).ok && !w5.log.some((s) => s.includes("/api/")));
});

test("hover pill behavior: dedupe, >=2s stashed window, re-entry while stashed/pending, exit grace, independent A/B tiles, and neighbour crossing", async () => {
  const sent: any[] = [];
  let resolveA: ((v: any) => void) | null = null;
  const h = await mountHover({ onMessage: async (m) => (sent.push(m), /slow-a|pending-a/.test(m.url) ? new Promise((r) => (resolveA = r)) : { ok: true, data: { id: "u" } }) });
  try {
    await hoverClick(h, new HoverImg("https://cdn.example.test/hero.png"));
    h.clickBtn(); await h.flushMicrotasks();
    assert.deepEqual([sent.length, h.btn.dataset.state, h.btn.getAttribute("aria-label")], [1, "stashed", "Stashed"]);
    await h.advance(1500); assert.equal(h.btn.style.display, "flex");
    await h.advance(450); assert.equal(h.btn.style.display, "flex");
    await h.advance(1000); assert.equal(h.btn.style.display, "none");

    const img2 = new HoverImg("https://cdn.example.test/poster2.png");
    await hoverClick(h, img2); await h.advance(150);
    h.pointerOver(new HoverEl("div")); await h.advance(100);
    h.pointerOver(img2); await h.advance(200);
    assert.deepEqual([h.btn.style.display, h.btn.dataset.state], ["flex", "stashed"]);
    h.pointerOver(new HoverEl("div")); await h.advance(260);
    h.pointerOver(img2); await h.advance(150);
    assert.equal(h.btn.dataset.state, "stashed");
    h.clickBtn(); await h.flushMicrotasks(); assert.equal(sent.length, 2);

    const imgA = new HoverImg("https://cdn.example.test/slow-a.png"), imgB = new HoverImg("https://cdn.example.test/b.png");
    await hoverClick(h, imgA); assert.equal(h.btn.dataset.state, "stashing");
    h.pointerOver(imgB); await h.advance(150); assert.equal(h.btn.dataset.state, "");
    resolveA!({ ok: true, data: { id: "u_a" } }); await h.flushMicrotasks();
    assert.equal(h.btn.dataset.state, "");
    h.clickBtn(); await h.flushMicrotasks(); assert.equal(sent.at(-1).url, imgB.currentSrc);

    const imgP = new HoverImg("https://cdn.example.test/pending-a.png");
    await hoverClick(h, imgP); const before = sent.length;
    h.pointerOver(new HoverEl("div")); await h.advance(250);
    h.pointerOver(imgP); await h.advance(150);
    assert.equal(h.btn.dataset.state, "stashing");
    h.clickBtn(); await h.flushMicrotasks(); assert.equal(sent.length, before);
    resolveA!({ ok: true, data: { id: "u_p" } }); await h.flushMicrotasks(); assert.equal(h.btn.dataset.state, "stashed");

    const imgX = new HoverImg("https://cdn.example.test/x.png");
    h.pointerOver(imgX); await h.advance(150);
    h.pointerOver(new HoverImg("https://cdn.example.test/neighbour.png")); h.pointerOver(h.btn); await h.advance(150);
    h.clickBtn(); assert.equal(sent.at(-1).url, imgX.currentSrc);
  } finally { h.cleanup(); }
});

test("hover pill destination sync, layout on small/compact/edge tiles, library fallback, and stale/trust checks", async () => {
  const w = await worker({ store: paired(LOOP, { hover: true }), perms: ["https://*/*"], tabs: [{ id: 9, url: PAGE_URL }], api: (u, i) => (u.pathname === "/api/ext/boards" ? (i.method === "POST" ? json({ board: beta }, 201) : json({ boards: [alpha, beta] })) : undefined) });
  await w.panel({ type: "boards" });
  const h1 = await mountHover({ destination: () => w.content(getDest, PAGE_URL), onMessage: (m) => w.content(m, PAGE_URL) });
  try {
    const notes: unknown[] = [];
    w.chrome.tabs.sendMessage = async (_id: number, m: unknown) => { notes.push(m); h1.notify(m); };
    h1.pointerOver(new HoverImg(hoverImg.url)); await h1.advance(150); await nextTurn();
    assert.equal(h1.destination.textContent, "to Textures");
    await w.panel({ type: "createBoard", title: beta.title }); await nextTurn();
    assert.deepEqual([notes, h1.btn.title], [[changed], "Stash to Type"]);
    w.chrome.tabs.sendMessage = async () => {};
    await w.panel({ type: "setDefaultBoard", boardId: alpha.id, boardTitle: alpha.title });
    h1.clickBtn(); await nextTurn();
    assert.deepEqual([w.posts, w.pageFetches, h1.btn.getAttribute("aria-label"), h1.btn.dataset.state], [[], [], "Stash to Textures", ""]);
    h1.clickBtn(); h1.clickBtn(); await nextTurn();
    assert.deepEqual([w.posts.map((p) => p.meta.boardId), h1.btn.dataset.state, w.log.filter((s) => s.includes("GET") && s.includes("/api/ext/boards")).length], [[alpha.id], "stashed", 1]);
  } finally { h1.cleanup(); }

  const longBoard = { id: "b_long", title: "<Type & colour> ".repeat(12) + "🍒" }; let reads = 0; const sent: any[] = [];
  const h2 = await mountHover({ destination: () => (++reads, { ok: true, data: longBoard }), onMessage: (m) => (sent.push(m), { ok: true }) });
  try {
    h2.btn.offsetWidth = 1300;
    for (const [n, size, width, height] of [[0, 350, 264, 32], [1, 48, 84, 24]] as const) {
      const img = new HoverImg(`https://cdn.example.test/${n}.png`); img.setRect({ left: 1232, top: 752, width: size, height: size });
      h2.pointerOver(img); await h2.advance(150);
      assert.deepEqual([h2.btn.hasAttribute("data-compact"), h2.destination.textContent, h2.btn.title, h2.btn.getAttribute("aria-label"), h2.btn.style.maxWidth], [size === 48, `to ${longBoard.title}`, `Stash to ${longBoard.title}`, `Stash to ${longBoard.title}`, `${width}px`]);
      const [x, y] = h2.btn.style.transform.match(/\d+/g)!.map(Number);
      assert.ok(x >= 4 && x + width <= 1276 && y >= 4 && y + height <= 796 && (size !== 48 || (x + width <= 1238 && y + height <= 758)));
      const origin = h2.btn.style.transform;
      h2.clickBtn(); await h2.flushMicrotasks();
      assert.deepEqual([sent[n].destination, h2.btn.style.transform, h2.btn.style.minWidth, h2.btn.getAttribute("aria-label")], [longBoard, origin, size === 48 ? "" : h2.btn.style.maxWidth, "Stashed"]);
    }
    assert.equal(reads, 1);
    h2.btn.offsetWidth = 192;
    for (const [left, width, height, expected, wordOnly] of [[168, 64, 64, 84, true], [40, 120, 120, 108, false], [260, 192, 48, 84, true], [500, 235, 132, 192, false]] as const) {
      const img = new HoverImg(`https://cdn.example.test/s-${width}.png`); img.setRect({ left, top: 440, width, height });
      h2.pointerOver(img); await h2.advance(150);
      const [x] = h2.btn.style.transform.match(/\d+/g)!.map(Number);
      assert.deepEqual([h2.btn.style.maxWidth, h2.btn.hasAttribute("data-word-only")], [`${expected}px`, wordOnly]);
      if (width === 64) assert.equal(x + expected / 2, left + width / 2);
      if (!wordOnly) assert.ok(x >= left && x + expected <= left + width);
    }
    (globalThis as any).innerWidth = 156;
    const corner = new HoverImg("https://cdn.example.test/corner.png"); corner.setRect({ left: 0, top: 0, width: 48, height: 48 }); h2.btn.offsetWidth = 180;
    h2.pointerOver(corner); await h2.advance(150);
    assert.deepEqual([h2.btn.style.transform, h2.btn.style.maxWidth], ["translate(42px, 42px)", "84px"]);
  } finally { h2.cleanup(); }

  const hErr = await mountHover({ destination: () => ({ ok: true, data: alpha }), onMessage: () => ({ ok: false, error: "Refused" }) });
  try {
    const img = new HoverImg(hoverImg.url); img.setRect({ left: 40, top: 440, width: 120, height: 120 }); hErr.btn.offsetWidth = 140;
    await hoverClick(hErr, img);
    assert.ok(hErr.btn.dataset.state === "error" && hErr.btn.style.minWidth === "" && hErr.btn.style.maxWidth === "" && /Refused/.test(hErr.btn.title));
  } finally { hErr.cleanup(); }

  const wLib = await worker({ store: paired(LOOP, { hover: true, defaultBoardId: alpha.id, defaultBoardTitle: alpha.title }), perms: ["https://*/*"], api: (u) => (u.pathname === "/api/ext/boards" ? json({ boards: [] }) : undefined) });
  await wLib.panel({ type: "boards" }); const library = await wLib.content(getDest, PAGE_URL);
  assert.deepEqual([library, (await wLib.content({ ...hoverImg, destination: alpha }, PAGE_URL)).ok, (await wLib.content({ ...hoverImg, destination: null }, PAGE_URL)).ok], [{ ok: true, data: null }, false, true]);
  let avail = false; const sentLib: any[] = [];
  const hLib = await mountHover({ destination: () => (avail ? library : { ok: false, error: "Not available" }), onMessage: (m) => (sentLib.push(m), { ok: true }) });
  try {
    hLib.pointerOver(new HoverImg(hoverImg.url)); await hLib.advance(150); assert.match(hLib.btn.title, /Check panel/);
    avail = true; hLib.clickBtn(); await hLib.flushMicrotasks();
    assert.deepEqual([sentLib, hLib.btn.title, hLib.destination.textContent], [[], "Stash to library", "to library"]);
    hLib.clickBtn(); await hLib.flushMicrotasks(); assert.equal(sentLib[0].destination, null);
  } finally { hLib.cleanup(); }

  const first = gate<unknown>(); let rCount = 0;
  const hRace = await mountHover({ destination: () => (++rCount === 1 ? first.wait : { ok: true, data: rCount === 2 ? alpha : beta }), onMessage: () => assert.fail("unsafe save") });
  try {
    const img = new HoverImg(hoverImg.url); hRace.pointerOver(img); await hRace.advance(150);
    hRace.clickBtn(); hRace.notify(changed); await hRace.flushMicrotasks(); assert.equal(hRace.btn.title, "Stash to Textures");
    hRace.btn.dispatch("pointerdown", { isTrusted: true }); hRace.notify(changed); await hRace.flushMicrotasks();
    first.open({ ok: true, data: null }); await hRace.flushMicrotasks(); assert.equal(hRace.btn.title, "Stash to Type");
    hRace.clickBtn(1); hRace.clickBtn(0, false); assert.equal(hRace.btn.dataset.state, "");
    img.currentSrc = "https://cdn.example.test/other.png"; hRace.clickBtn();
    assert.ok(hRace.btn.dataset.state === "error" && /changed/.test(hRace.btn.title));
  } finally { hRace.cleanup(); }
});

test("hover board picker: synthetic guards, keyboard navigation, close triggers, errors, and Library row (keyboard + mouse)", async () => {
  async function mountPicker(count: number) {
    const data = Array.from({ length: count }, (_, i) => ({ id: String(i), title: "Board " + i })), saves: any[] = [], replies = { list: { ok: true, data } as unknown, destination: alpha };
    const h = await mountHover({ destination: () => ({ ok: true, data: replies.destination }), onMessage: (m) => (m.type === "hover-boards" ? replies.list : (saves.push(m), { ok: true })) });
    const img = new HoverImg(hoverImg.url); h.pointerOver(img); await h.advance(150);
    const open = async () => { h.caret.dispatch("click", pickerEv(h.caret)); await h.flushMicrotasks(); const box = h.caret.next!, [search, status, list] = box.children; return { box, search: search!, status: status!, list: list! }; };
    return { ...h, open, img, replies, saves };
  }

  const h1 = await mountPicker(9);
  try {
    h1.caret.dispatch("click", pickerEv(h1.caret, "", false)); h1.caret.dispatch("keydown", pickerEv(h1.caret, "Enter", false));
    assert.equal(h1.caret.next, undefined);
    const { box, list, search } = await h1.open();
    assert.deepEqual([search.hidden, list.children.length], [false, 9]);
    list.children[0]!.dispatch("click", pickerEv(list.children[0]!, "", false)); box.dispatch("keydown", pickerEv(search, "Enter", false));
    assert.equal(box.isConnected, true);
    let stopped = 0; for (const type of ["keyup", "keypress"]) box.dispatch(type, { stopPropagation: () => stopped++ });
    box.dispatch("keydown", pickerEv(search, "ArrowDown")); assert.equal((document as any).activeElement, list.children[0]);
    box.dispatch("keydown", pickerEv(list.children[0]!, "ArrowUp")); assert.equal((document as any).activeElement, search);
    search.value = "missing"; search.dispatch("input", {}); box.dispatch("keydown", pickerEv(search, "Enter"));
    assert.deepEqual([stopped, list.children.length, box.isConnected, h1.saves], [2, 0, true, []]);
    box.dispatch("keydown", pickerEv(search, "Escape"));
    assert.deepEqual([box.isConnected, (document as any).activeElement], [false, h1.caret]);
  } finally { h1.cleanup(); }

  const h2 = await mountPicker(8);
  try {
    const { box, search, list } = await h2.open(); assert.equal(search.hidden, true);
    box.dispatch("keydown", pickerEv(list.children[0]!, "Tab")); assert.equal(box.isConnected, false);
    const blurred = await h2.open(); blurred.box.dispatch("focusout", { relatedTarget: null }); assert.equal(blurred.box.isConnected, false);
    const outside = await h2.open(); h2.outside(); assert.equal(outside.box.isConnected, false);
    const removed = await h2.open(); h2.img.remove(); h2.mutate();
    assert.deepEqual([removed.box.isConnected, h2.saves], [false, []]);
  } finally { h2.cleanup(); }

  const h3 = await mountPicker(1);
  try {
    h3.replies.list = { ok: false };
    const { box, status, list } = await h3.open();
    assert.deepEqual([status.textContent, list.children.length], ["Could not load boards. Try again.", 0]);
    box.dispatch("keydown", pickerEv(box, "Escape"));
    h3.replies.list = { ok: false, destinationChanged: true }; h3.replies.destination = beta;
    assert.deepEqual([(await h3.open()).box.isConnected, h3.btn.title, h3.saves], [false, "Stash to Type", []]);
  } finally { h3.cleanup(); }

  for (const detail of [0, 1]) {
    const h4 = await mountPicker(2);
    try {
      const { list, search } = await h4.open(), library = list.children.at(-1)!;
      assert.deepEqual([search.hidden, library.textContent], [true, "Library (no board)"]);
      library.dispatch("click", { ...pickerEv(library), detail });
      if (detail === 0) assert.equal((document as any).activeElement, h4.btn);
      assert.deepEqual([h4.saves.length, h4.saves[0].pick, h4.saves[0].destination], [1, null, alpha]);
    } finally { h4.cleanup(); }
  }
});
