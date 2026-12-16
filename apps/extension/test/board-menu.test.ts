import assert from "node:assert/strict";
import { test } from "node:test";
import { boardRows, menuPosition, nextRow, orderBoards } from "../src/board-menu.ts";
import { panel, settle } from "./panel-harness.ts";
import { gate, json, LOOP, paired, worker } from "./remote-harness.ts";

const boards = Array.from({ length: 10 }, (_, i) => ({ id: String(i), title: "Study " + i }));
const page = "https://gallery.example.test/";
const menu = { type: "hover-boards", destination: boards[1] };
const pick = { ...menu, type: "hover-save", url: page + "image.png", pick: boards[7] };

test("recent boards come first, stale IDs drop out and filtering precedes the eight-row cap", () => {
  const ordered = orderBoards(boards, ["8", "missing", "7", "8"]);
  assert.deepEqual(boardRows(ordered, "").map(b => b.id), ["8", "7", "0", "1", "2", "3", "4", "5"]);
  assert.deepEqual(boardRows(ordered, " STUDY 9 "), [boards[9]]);
  assert.deepEqual(boardRows(ordered, "missing"), []);
});

test("arrows enter from search and wrap within the filtered rows", () => {
  assert.equal(nextRow("ArrowDown", -1, 3), 0);
  assert.equal(nextRow("ArrowUp", -1, 3), 2);
  assert.equal(nextRow("ArrowUp", 0, 3), 2);
  assert.equal(nextRow("ArrowDown", 2, 3), 0);
  assert.equal(nextRow("ArrowDown", -1, 0), -1);
});

test("menu flips at the bottom, clamps at the right and scrolls on short screens", () => {
  const side = menuPosition({ left: 300, right: 440, top: 50, bottom: 82 }, 960, 640, 358, { left: 290, right: 560, bottom: 240 });
  assert.ok(side.x + 240 < 290, "beside short media, clear of its controls");
  assert.deepEqual(menuPosition({ left: 1390, right: 1430, top: 820, bottom: 852 }, 1440, 900, 358), { x: 1194, y: 456, maxHeight: 808 });
  assert.deepEqual(menuPosition({ left: 64, right: 160, top: 10, bottom: 42 }, 190, 220, 358), { x: 6, y: 48, maxHeight: 166 });
});

test("menu picks save to the worker-verified board and share the panel default and recent order", async () => {
  const saved: string[] = [];
  const w = await worker({
    store: paired(LOOP, { hover: true, defaultBoardId: "1", defaultBoardTitle: "Study 1" }),
    perms: ["https://*/*"],
    api: (url, init) => {
      if (url.pathname === "/api/ext/boards") return json({ boards });
      if (url.pathname === "/api/ext/saves") saved.push(JSON.parse(String((init.body as FormData).get("meta"))).boardId);
    },
  });
  assert.deepEqual((await w.content(menu, page)).data[0], boards[1]);
  assert.equal((await w.content(pick, page)).ok, true);
  assert.deepEqual(saved, ["7"]);
  assert.equal((await w.panel({ type: "defaultBoard" })).data, "7");
  assert.deepEqual((await w.content({ type: "hover-destination" }, page)).data, boards[7]);
  await w.panel({ type: "setDefaultBoard", boardId: "4", boardTitle: "Study 4" });
  const list = await w.content({ ...menu, destination: boards[4] }, page);
  assert.deepEqual(list.data.slice(0, 3), [boards[4], boards[7], boards[1]]);
  assert.equal((await w.content(pick, page)).destinationChanged, true);
  assert.deepEqual(saved, ["7"]);
});

test("menu reads and picks refuse insecure pages, disabled hover and mismatched board titles", async () => {
  const w = await worker({
    store: paired(LOOP, { hover: true, defaultBoardId: "1", defaultBoardTitle: "Study 1" }),
    perms: ["https://*/*"],
    api: url => url.pathname === "/api/ext/boards" ? json({ boards }) : undefined,
  });
  assert.equal((await w.content(menu, "http://gallery.example.test/")).ok, false);
  assert.equal((await w.content({ ...pick, pick: { id: "7", title: "Changed" } }, page)).ok, false);
  assert.equal(w.store.defaultBoardId, "1");
  w.store.hover = false;
  assert.equal((await w.content(menu, page)).ok, false);
  assert.equal((await w.content(pick, page)).ok, false);
  assert.equal(w.pageFetches.length, 0);
});

test("an already open panel follows the worker's hover selection", async () => {
  let id = "1";
  const p = await panel({ worker: msg => {
    if (msg.type === "status") return { ok: true, data: { paired: true, server: LOOP, defaultBoardId: id } };
    if (msg.type === "boards") return { ok: true, data: boards.map(b => ({ ...b, title: id === "7" && b.id === id ? "Renamed" : b.title, count: 0 })) };
    if (msg.type === "defaultBoard") return { ok: true, data: id };
    return { ok: true, data: [] };
  } });
  const selected = () => p.app.querySelectorAll(".board").find(b => (b as any).ariaPressed === "true")?.dataset.boardId;
  assert.equal(selected(), "1");
  id = "7";
  p.notify({ type: "stash-board-picked" });
  await settle();
  assert.equal(selected(), "7");
  assert.match(p.app.querySelectorAll(".board").find(b => b.dataset.boardId === "7")!.textContent, /Renamed/);
});

function pickerWorker() {
  return worker({
    store: paired(LOOP, { hover: true, defaultBoardId: "1", defaultBoardTitle: "Study 1" }),
    perms: ["https://*/*"],
    api: url => url.pathname === "/api/ext/boards" ? json({ boards }) : undefined,
  });
}

test("malformed hover-save cannot store a pick", async () => {
  const w = await pickerWorker();
  for (const invalid of [{ clientSaveId: "bad" }, { url: "https://" }, { url: undefined }, { kind: "link" },
    { w: -1 }, { h: "big" }, { alt: 42 }, { best: "bad" }, { link: false }, { pick: {} }]) {
    const reply = await w.content({ ...pick, ...invalid }, page);
    assert.equal(reply.error, "Unknown message");
    assert.equal(w.store.defaultBoardId, "1");
  }
  assert.deepEqual(w.pageFetches, []);
  assert.ok(!w.log.some(line => line.includes("POST")));
});

test("rejected board reads for the menu and both pick types leave the default and media alone", async () => {
  const w = await pickerWorker();
  w.api.fn = async () => { throw new Error("offline"); };
  for (const msg of [menu, pick, { ...pick, pick: null }]) {
    assert.equal((await w.content(msg, page)).ok, false);
    assert.equal(w.store.defaultBoardId, "1");
  }
  assert.deepEqual(w.pageFetches, []);
  assert.ok(!w.log.some(line => line.includes("POST")));
});

test("a missing board ID cannot be picked", async () => {
  const w = await pickerWorker();
  const reply = await w.content({ ...pick, pick: { id: "gone", title: "Study 7" } }, page);
  assert.equal(reply.destinationChanged, true);
  assert.equal(w.store.defaultBoardId, "1");
  assert.deepEqual(w.pageFetches, []);
});

test("tile B's pick stops tile A's in-flight download from uploading", async () => {
  const started = gate(), resume = gate();
  const w = await worker({
    store: paired(LOOP, { hover: true, defaultBoardId: "1", defaultBoardTitle: "Study 1" }),
    perms: ["https://*/*"],
    api: url => url.pathname === "/api/ext/boards" ? json({ boards }) : undefined,
    page: url => { if (url.endsWith("/a.png")) { started.open(); return resume.wait; } },
  });
  const a = w.content({ type: "hover-save", destination: boards[1], url: page + "a.png" }, page);
  await started.wait;
  const b = await w.content(pick, page);
  resume.open();
  assert.equal(b.ok, true);
  assert.equal((await a).destinationChanged, true);
  assert.equal(w.store.defaultBoardId, "7");
  assert.equal(w.log.filter(line => line.includes("POST")).length, 1);
});

test("explicit Library pick saves without a board, survives panel refresh and checks the previous destination", async () => {
  const w = await pickerWorker();
  const saved: unknown[] = [];
  w.api.fn = (url, init) => {
    if (url.pathname === "/api/ext/boards") return json({ boards });
    if (url.pathname === "/api/ext/saves") saved.push(JSON.parse(String((init.body as FormData).get("meta"))).boardId);
  };
  const library = { ...pick, pick: null };
  assert.equal((await w.content({ ...library, destination: boards[2] }, page)).destinationChanged, true);
  assert.equal(w.store.defaultBoardId, "1");
  assert.equal((await w.content(library, page)).ok, true);
  assert.deepEqual(saved, [undefined]);
  await w.panel({ type: "boards" });
  assert.equal((await w.panel({ type: "defaultBoard" })).data, null);
  assert.deepEqual(await w.content({ type: "hover-destination" }, page), { ok: true, data: null });
  assert.equal((await w.content({ ...pick, destination: null }, page)).ok, true);
  assert.deepEqual(saved, [undefined, "7"]);
});

test("a valid pick remains the retry destination after upload failure", async () => {
  const w = await pickerWorker();
  w.api.fn = url => url.pathname === "/api/ext/boards" ? json({ boards }) : json({ error: "failed" }, 400);
  assert.equal((await w.content(pick, page)).ok, false);
  assert.equal(w.store.defaultBoardId, "7");
});
