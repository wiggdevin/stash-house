// Regression tests for Saver board selection (U1) and hover button confirmation/dedupe (U7).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { panel, settle } from "./panel-harness.ts";
import { gate, json, LOOP, paired, REMOTE, worker } from "./remote-harness.ts";

test("[U1] Creating a board in the Saver panel sets it as defaultBoardId so hover saves go to the new board", async () => {
  const savedMetas: Array<{ boardId?: string; method?: string }> = [];
  const w = await worker({
    store: paired(LOOP, { defaultBoardId: "b_old", hover: true }),
    perms: ["https://*/*"],
    api: async (url, init) => {
      if (url.pathname === "/api/ext/me") return json({ expiresAt: "2027-01-01T00:00:00Z" });
      if (url.pathname === "/api/ext/boards" && (!init.method || init.method === "GET")) {
        return json({ boards: [{ id: "b_old", title: "Old Board", count: 1 }] });
      }
      if (url.pathname === "/api/ext/boards" && init.method === "POST") {
        const body = JSON.parse(String(init.body));
        return json({ board: { id: "b_new", title: body.title, count: 0 } }, 201);
      }
      if (url.pathname === "/api/ext/saves" && init.method === "GET") return json({ items: [] });
      if (url.pathname === "/api/ext/saves" && init.method === "POST") {
        const form = init.body as FormData;
        const meta = JSON.parse(String(form.get("meta")));
        savedMetas.push({ boardId: meta.boardId, method: meta.method });
        return json({ item: { id: "u_1", kind: "image", title: "Saved", createdAt: "2026-12-11T00:00:00Z", rights: { basis: "personal" } }, saves: [] }, 201);
      }
      return undefined;
    },
  });
  const swChrome = (globalThis as any).chrome;
  const runInSw = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = (globalThis as any).chrome;
    (globalThis as any).chrome = swChrome;
    try {
      return await fn();
    } finally {
      (globalThis as any).chrome = prev;
    }
  };

  const p = await panel({
    worker: (msg) => runInSw(() => w.panel(msg)),
  });

  const titleInput = p.app.querySelectorAll("input").find((el) => (el as any).placeholder === "New board");
  const addBtn = p.app.querySelectorAll("button").find((el) => el.textContent === "Add");
  assert.ok(titleInput && addBtn, "panel renders New board input and Add button");
  titleInput.value = "Fresh Board";
  await addBtn.onclick!();
  await settle();

  const newBoardBtn = p.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "b_new");
  assert.ok(newBoardBtn, "new board appears in panel list");
  assert.equal((newBoardBtn as any).ariaPressed, "true", "new board shows selected outline in panel");

  const hoverReply = await runInSw(() =>
    w.content(
      { type: "hover-save", destination: { id: "b_new", title: "Fresh Board" }, url: "https://cdn.example.test/photo.png", kind: "image", alt: "demo", w: 400, h: 400 },
      "https://site.example.test/gallery",
    ),
  );
  assert.equal(hoverReply.ok, true, `hover save succeeded (${hoverReply.error ?? "ok"})`);
  assert.equal(savedMetas.length, 1);
  assert.equal(savedMetas[0]!.boardId, "b_new", `hover save went to ${savedMetas[0]!.boardId} instead of newly created board b_new`);
  assert.equal(p.sent.some((m) => m.type === "setDefaultBoard"), false, "panel must not issue a redundant setDefaultBoard write after createBoard");

  const old = p.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "b_old")!;
  await old.onclick!();
  await settle();
  const picked = await runInSw(() => w.content(getDestination, page));
  assert.deepEqual(picked, { ok: true, data: { id: "b_old", title: "Old Board" } });
  assert.equal(w.log.filter((s) => s.includes("GET") && s.includes("/api/ext/boards")).length, 1, "picking needs no extra lookup");
});

test("[U1] Initial panel load with unset defaultBoardId persists the auto-selected first board for hover saves", async () => {
  const savedMetas: Array<{ boardId?: string }> = [];
  const w = await worker({
    store: paired(LOOP, { hover: true }),
    perms: ["https://*/*"],
    api: async (url, init) => {
      if (url.pathname === "/api/ext/me") return json({ expiresAt: "2027-01-01T00:00:00Z" });
      if (url.pathname === "/api/ext/boards" && (!init.method || init.method === "GET")) {
        return json({ boards: [{ id: "b_first", title: "First Board", count: 0 }] });
      }
      if (url.pathname === "/api/ext/saves" && init.method === "GET") return json({ items: [] });
      if (url.pathname === "/api/ext/saves" && init.method === "POST") {
        const form = init.body as FormData;
        const meta = JSON.parse(String(form.get("meta")));
        savedMetas.push({ boardId: meta.boardId });
        return json({ item: { id: "u_2", kind: "image", title: "Saved", createdAt: "2026-12-11T00:00:00Z", rights: { basis: "personal" } }, saves: [] }, 201);
      }
      return undefined;
    },
  });
  const swChrome = (globalThis as any).chrome;
  const runInSw = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = (globalThis as any).chrome;
    (globalThis as any).chrome = swChrome;
    try {
      return await fn();
    } finally {
      (globalThis as any).chrome = prev;
    }
  };

  await panel({ worker: (msg) => runInSw(() => w.panel(msg)) });
  const hoverReply = await runInSw(() =>
    w.content(
      { type: "hover-save", destination: { id: "b_first", title: "First Board" }, url: "https://cdn.example.test/photo2.png", kind: "image", alt: "demo", w: 400, h: 400 },
      "https://site.example.test/gallery",
    ),
  );
  assert.equal(hoverReply.ok, true);
  assert.equal(savedMetas[0]?.boardId, "b_first");
});

// --- U7: Behavioural harness running the real bundled hover.ts with controllable timers ---
const here = fileURLToPath(new URL(".", import.meta.url));
let hoverBundle: string | null = null;
let hoverLoads = 0;

class FakeEl {
  tagName: string;
  isConnected = true;
  style: Record<string, string> = { cssText: "", display: "none", transform: "" };
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(e: any) => void>>();
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  textContent = "";
  title = "";
  offsetWidth = 100;
  scrollHeight = 240;
  value = "";
  hidden = false;
  next?: FakeEl;
  after(el: FakeEl) { this.next = el; }
  getRootNode() { return { host: this.parentElement }; }
  focus() { (document as any).activeElement = this; }
  contains(el: FakeEl | null): boolean {
    return this === el || this.children.some(child => child.contains(el));
  }
  replaceChildren(...kids: FakeEl[]) { this.children = []; this.append(...kids); }
  querySelector(sel: string) { return this.children.find(child => child.tagName === sel.toUpperCase()) ?? null; }
  private rect = { left: 40, top: 40, width: 300, height: 200, right: 340, bottom: 240, x: 40, y: 40 };
  shadow: FakeShadow | null = null;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  setRect(r: Partial<typeof this.rect>) {
    Object.assign(this.rect, r);
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  attachShadow() {
    this.shadow = new FakeShadow();
    return this.shadow;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  toggleAttribute(k: string, force?: boolean) {
    const on = force ?? !this.attrs.has(k);
    if (on) this.attrs.set(k, "");
    else this.attrs.delete(k);
    return on;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  dispatch(type: string, ev: any) {
    (this as any)["on" + type]?.(ev);
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
  append(...kids: FakeEl[]) {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
  }
  remove() {
    this.isConnected = false;
  }
  closest() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  animate() {
    const anim = {
      playState: "finished",
      onfinish: null as null | (() => void),
      cancel: () => undefined,
      finish: () => undefined,
    };
    queueMicrotask(() => anim.onfinish?.());
    return anim;
  }
}

class FakeImg extends FakeEl {
  currentSrc: string;
  alt = "fixture";
  naturalWidth = 300;
  naturalHeight = 200;
  constructor(src: string) {
    super("img");
    this.currentSrc = src;
  }
}
class FakeVideo extends FakeEl {}
class FakeSvg extends FakeEl {}

class FakeShadow {
  caret = new FakeEl("button");
  btn = new FakeEl("button");
  word = new FakeEl("svg");
  wordPath = new FakeEl("path");
  err = new FakeEl("span");
  destination = new FakeEl("span");
  set innerHTML(_v: string) {
    this.word.querySelector = (sel: string) => (sel === "path" ? this.wordPath : null);
  }
  querySelector(sel: string) {
    if (sel === ".caret") return this.caret;
    if (sel === "button") return this.btn;
    if (sel === "svg.word") return this.word;
    if (sel === ".err") return this.err;
    if (sel === ".destination") return this.destination;
    return null;
  }
}

async function mountHover(opts: { destination?: () => unknown; onMessage: (msg: any) => Promise<any> | any }) {
  hoverBundle ??= (await build({ entryPoints: [join(here, "../src/hover.ts")], bundle: true, format: "esm", write: false, target: "es2022", logLevel: "silent" })).outputFiles[0]!.text;

  // Controllable clock and timer queue
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const realDateNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const orig = {
    MutationObserver: globalThis.MutationObserver,
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    innerWidth: (globalThis as any).innerWidth,
    innerHeight: (globalThis as any).innerHeight,
    matchMedia: (globalThis as any).matchMedia,
    getComputedStyle: (globalThis as any).getComputedStyle,
    addEventListener: (globalThis as any).addEventListener,
    removeEventListener: (globalThis as any).removeEventListener,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    HTMLImageElement: (globalThis as any).HTMLImageElement,
    HTMLVideoElement: (globalThis as any).HTMLVideoElement,
    SVGSVGElement: (globalThis as any).SVGSVGElement,
    HTMLElement: (globalThis as any).HTMLElement,
    Element: (globalThis as any).Element,
    chrome: (globalThis as any).chrome,
  };

  Date.now = () => now;
  (globalThis as any).setTimeout = (fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, ms), fn });
    return id;
  };
  (globalThis as any).clearTimeout = (id: number) => {
    timers.delete(id);
  };

  let mutation: (() => void) | undefined;
  (globalThis as any).MutationObserver = class {
    constructor(callback: () => void) { mutation = callback; }
    observe() {}
    disconnect() { mutation = undefined; }
  };
  const docListeners = new Map<string, Array<(e: any) => void>>();
  const winListeners = new Map<string, Array<(e: any) => void>>();
  const runtimeListeners: Array<(m: unknown) => void> = [];
  let hostEl: FakeEl | null = null;
  const docEl = new FakeEl("html");
  docEl.append = (...kids: FakeEl[]) => {
    hostEl = kids[0] ?? null;
  };

  const win: any = {};
  win.top = win;
  (globalThis as any).window = win;
  (globalThis as any).innerWidth = 1280;
  (globalThis as any).innerHeight = 800;
  (globalThis as any).matchMedia = () => ({ matches: false });
  (globalThis as any).getComputedStyle = () => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
    backgroundColor: "rgba(0, 0, 0, 0)",
    backgroundImage: "none",
  });
  (globalThis as any).addEventListener = (t: string, fn: (e: any) => void) => {
    const list = winListeners.get(t) ?? [];
    list.push(fn);
    winListeners.set(t, list);
  };
  (globalThis as any).removeEventListener = (t: string, fn: (e: any) => void) => {
    winListeners.set(t, (winListeners.get(t) ?? []).filter((f) => f !== fn));
  };
  (globalThis as any).requestAnimationFrame = () => 1;
  (globalThis as any).cancelAnimationFrame = () => undefined;
  (globalThis as any).Element = FakeEl;
  (globalThis as any).HTMLElement = FakeEl;
  (globalThis as any).HTMLImageElement = FakeImg;
  (globalThis as any).HTMLVideoElement = FakeVideo;
  (globalThis as any).SVGSVGElement = FakeSvg;
  (globalThis as any).document = {
    documentElement: docEl,
    baseURI: "https://site.example.test/page",
    createElement: (tag: string) => new FakeEl(tag),
    addEventListener: (t: string, fn: (e: any) => void) => {
      const list = docListeners.get(t) ?? [];
      list.push(fn);
      docListeners.set(t, list);
    },
    removeEventListener: (t: string, fn: (e: any) => void) => {
      docListeners.set(t, (docListeners.get(t) ?? []).filter((f) => f !== fn));
    },
    elementsFromPoint: () => [],
    querySelectorAll: () => [],
  };
  (globalThis as any).chrome = {
    ...orig.chrome,
    runtime: {
      ...orig.chrome?.runtime,
      sendMessage: async (msg: any) => {
        if (msg?.type === "hover-probe-on") return { ok: true, data: false };
        if (msg?.type === "hover-destination") return opts.destination ? opts.destination() : { ok: true, data: null };
        return opts.onMessage(msg);
      },
      onMessage: {
        addListener: (fn: (m: unknown) => void) => runtimeListeners.push(fn),
        removeListener: (fn: (m: unknown) => void) => {
          const i = runtimeListeners.indexOf(fn);
          if (i >= 0) runtimeListeners.splice(i, 1);
        },
      },
    },
  };

  const file = join(tmpdir(), `saver-hover-${process.pid}-${++hoverLoads}.mjs`);
  writeFileSync(file, hoverBundle);
  try {
    await import(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
  await flushMicrotasks();

  const btn = hostEl!.shadow!.btn;

  async function flushMicrotasks() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }

  async function advance(ms: number) {
    const target = now + ms;
    while (true) {
      let nextKey: number | null = null;
      let nextAt = Infinity;
      for (const [k, t] of timers) {
        if (t.at <= target && t.at < nextAt) {
          nextAt = t.at;
          nextKey = k;
        }
      }
      if (nextKey === null) break;
      const entry = timers.get(nextKey)!;
      timers.delete(nextKey);
      now = entry.at;
      entry.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  const pointerOver = (target: any) => {
    const ev = { isTrusted: true, target, clientX: 60, clientY: 60, composedPath: () => [target] };
    for (const fn of [...(docListeners.get("pointerover") ?? [])]) fn(ev);
  };
  const clickBtn = (detail = 0, isTrusted = true) => {
    btn.dispatch("click", { detail, isTrusted, preventDefault: () => undefined, stopPropagation: () => undefined });
  };
  const cleanup = () => {
    win.__stashHover?.();
    Date.now = realDateNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    Object.assign(globalThis, orig);
  };

  const notify = (m: unknown) => runtimeListeners.forEach((fn) => fn(m));
  const outside = () => docListeners.get("pointerdown")?.forEach(fn => fn({ target: docEl, isTrusted: true }));
  return { btn, caret: hostEl!.shadow!.caret, outside, mutate: () => mutation?.(), destination: hostEl!.shadow!.destination, notify, pointerOver, clickBtn, advance, flushMicrotasks, cleanup };
}

test("[U7] Clicking the hover button while in 'stashed' state does not send a second save", async () => {
  const sent: any[] = [];
  const h = await mountHover({
    onMessage: async (msg) => {
      sent.push(msg);
      return { ok: true, data: { id: "u_1" } };
    },
  });
  try {
    const img = new FakeImg("https://cdn.example.test/hero.png");
    h.pointerOver(img);
    await h.advance(150);
    assert.equal(h.btn.style.display, "flex", "hover button shown after intent delay");

    // First click -> stashes and enters "stashed" state
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(sent.length, 1, "first click sends one hover-save");
    assert.equal(h.btn.dataset.state, "stashed");
    assert.equal(h.btn.getAttribute("aria-label"), "Stashed");

    // Second click while still "stashed" must be ignored
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(sent.length, 1, "clicking again while stashed must not trigger a second hover-save");
  } finally {
    h.cleanup();
  }
});

test("[U7] Hover 'Stashed' confirmation stays visible for at least 2 seconds and survives brief pointer re-entry", async () => {
  const sent: any[] = [];
  const h = await mountHover({
    onMessage: async (msg) => {
      sent.push(msg);
      return { ok: true, data: { id: "u_2" } };
    },
  });
  try {
    const img = new FakeImg("https://cdn.example.test/poster.png");
    h.pointerOver(img);
    await h.advance(150);
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(h.btn.dataset.state, "stashed");

    // At 1500 ms (past the old 1200 ms timeout) it must still be visible and "stashed"
    await h.advance(1500);
    assert.equal(h.btn.style.display, "flex", "Stashed button must still be visible at 1500ms");
    assert.equal(h.btn.dataset.state, "stashed");
    assert.equal(h.btn.getAttribute("aria-label"), "Stashed");

    // At 1950 ms total it must STILL be visible (>= 2 seconds)
    await h.advance(450);
    assert.equal(h.btn.style.display, "flex", "Stashed button must still be visible at 1950ms");
    assert.equal(h.btn.dataset.state, "stashed");

    // After the confirmation window passes, it hides cleanly
    await h.advance(1000);
    assert.equal(h.btn.style.display, "none", "Stashed button hides after the confirmation period");

    // Sub-second pointer leave + re-entry on a fresh stash keeps "stashed" and blocks clicks
    const img2 = new FakeImg("https://cdn.example.test/poster-2.png");
    h.pointerOver(img2);
    await h.advance(150);
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(sent.length, 2);
    // Leave image after 150ms, wait 260ms so hide runs, then re-enter image and wait 150ms
    await h.advance(150);
    h.pointerOver(new FakeEl("div"));
    await h.advance(260);
    h.pointerOver(img2);
    await h.advance(150);
    assert.equal(h.btn.dataset.state, "stashed", "re-entering same image within confirmation window keeps stashed state");
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(sent.length, 2, "clicking after brief leave+re-entry within window does not duplicate save");
  } finally {
    h.cleanup();
  }
});

test("[D1] Hover save passes a stable clientSaveId through sw.ts to POST /api/ext/saves", async () => {
  const seenIds: string[] = [];
  const w = await worker({
    store: paired(LOOP, { defaultBoardId: "b_1", defaultBoardTitle: "Board", hover: true }),
    perms: ["https://*/*"],
    api: async (url, init) => {
      if (url.pathname === "/api/ext/saves" && init.method === "POST") {
        const form = init.body as FormData;
        const meta = JSON.parse(String(form.get("meta")));
        seenIds.push(meta.clientSaveId);
        return json({ item: { id: "u_1", kind: "image", title: "Saved", createdAt: "2026-12-11T00:00:00Z", rights: { basis: "personal" } }, saves: [] }, 201);
      }
      return undefined;
    },
  });
  const fixedId = "11111111-2222-4333-8444-555555555555";
  const r1 = await w.content(
    { type: "hover-save", destination: { id: "b_1", title: "Board" }, url: "https://cdn.example.test/idemp.png", kind: "image", alt: "a", w: 300, h: 200, clientSaveId: fixedId },
    "https://site.example.test/page",
  );
  const r2 = await w.content(
    { type: "hover-save", destination: { id: "b_1", title: "Board" }, url: "https://cdn.example.test/idemp.png", kind: "image", alt: "a", w: 300, h: 200, clientSaveId: fixedId },
    "https://site.example.test/page",
  );
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.deepEqual(seenIds, [fixedId, fixedId], "worker must forward hover clientSaveId so replays share the same id");
});

test("[Fix 3] Slow save of image A resolving while hovering image B keeps B clickable and in 'stash' state", async () => {
  const sentUrls: string[] = [];
  let resolveA!: (v: any) => void;
  const pendingA = new Promise((r) => (resolveA = r));
  const h = await mountHover({
    onMessage: async (msg) => {
      sentUrls.push(msg.url);
      if (msg.url.endsWith("/a.png")) return pendingA;
      return { ok: true, data: { id: "u_b" } };
    },
  });
  try {
    const imgA = new FakeImg("https://cdn.example.test/a.png");
    const imgB = new FakeImg("https://cdn.example.test/b.png");
    h.pointerOver(imgA);
    await h.advance(150);
    h.clickBtn();
    await h.flushMicrotasks();
    assert.deepEqual(sentUrls, ["https://cdn.example.test/a.png"]);
    assert.equal(h.btn.dataset.state, "stashing");

    // Move to image B while A is still in flight
    h.pointerOver(imgB);
    await h.advance(150);
    assert.equal(h.btn.dataset.state, "", "image B starts in stash state");

    // Image A finishes while pointer is on image B
    resolveA({ ok: true, data: { id: "u_a" } });
    await h.flushMicrotasks();
    assert.equal(h.btn.dataset.state, "", "image A completion must not mark image B stashed");

    // Clicking image B must still save image B
    h.clickBtn();
    await h.flushMicrotasks();
    assert.deepEqual(sentUrls, ["https://cdn.example.test/a.png", "https://cdn.example.test/b.png"]);
  } finally {
    h.cleanup();
  }
});

test("[Fix 3] Leaving and re-entering image A while its save is pending sends only one upload", async () => {
  const sent: any[] = [];
  let resolveA!: (v: any) => void;
  const pendingA = new Promise((r) => (resolveA = r));
  const h = await mountHover({
    onMessage: async (msg) => {
      sent.push(msg);
      return pendingA;
    },
  });
  try {
    const imgA = new FakeImg("https://cdn.example.test/pending-a.png");
    h.pointerOver(imgA);
    await h.advance(150);
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(sent.length, 1);

    // Leave image A long enough for the pill to hide, then re-enter image A while still pending
    h.pointerOver(new FakeEl("div"));
    await h.advance(250);
    h.pointerOver(imgA);
    await h.advance(150);
    assert.equal(h.btn.dataset.state, "stashing", "re-entering a pending image restores stashing state");
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(sent.length, 1, "clicking while save is pending after re-entry must not send a second upload");

    resolveA({ ok: true, data: { id: "u_a" } });
    await h.flushMicrotasks();
    assert.equal(h.btn.dataset.state, "stashed");
  } finally {
    h.cleanup();
  }
});

test("[Fix 4] Leaving for 100ms and returning during exit grace cancels pointer-exit timer and keeps Stashed visible", async () => {
  const h = await mountHover({
    onMessage: async () => ({ ok: true, data: { id: "u_fast" } }),
  });
  try {
    const img = new FakeImg("https://cdn.example.test/fast-leave.png");
    h.pointerOver(img);
    await h.advance(150);
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(h.btn.dataset.state, "stashed");

    // Leave the image -> starts 180ms exit grace timer
    h.pointerOver(new FakeEl("div"));
    await h.advance(100);
    // Return to the image before 180ms elapses -> must cancel exit grace timer without dropping confirmation
    h.pointerOver(img);
    await h.advance(200);
    assert.equal(h.btn.style.display, "flex", "returning within 100ms must cancel the 180ms exit timer");
    assert.equal(h.btn.dataset.state, "stashed");
  } finally {
    h.cleanup();
  }
});

test("[Fix 1] Refresh in one window must not overwrite a newer board choice made in another window", async () => {
  const w = await worker({
    store: paired(LOOP, { defaultBoardId: "b_a", hover: false }),
    perms: ["https://*/*"],
    api: async (url, init) => {
      if (url.pathname === "/api/ext/me") return json({ expiresAt: "2027-01-01T00:00:00Z" });
      if (url.pathname === "/api/ext/boards" && (!init.method || init.method === "GET")) {
        return json({
          boards: [
            { id: "b_a", title: "Board A", count: 1 },
            { id: "b_b", title: "Board B", count: 1 },
          ],
        });
      }
      if (url.pathname === "/api/ext/saves" && init.method === "GET") return json({ items: [] });
      return undefined;
    },
  });
  const swChrome = (globalThis as any).chrome;
  const runInSw = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = (globalThis as any).chrome;
    (globalThis as any).chrome = swChrome;
    try {
      return await fn();
    } finally {
      (globalThis as any).chrome = prev;
    }
  };

  // Window 1 opens with Board A active
  const p = await panel({ worker: (msg) => runInSw(() => w.panel(msg)) });
  // Another window selects Board B
  await runInSw(() => w.panel({ type: "setDefaultBoard", boardId: "b_b" }));
  assert.equal(w.store.defaultBoardId, "b_b");

  // Window 1 toggles hover (triggers refresh()); it must NOT write Board A back over Board B
  const toggle = p.$("#hover-toggle");
  assert.ok(toggle, "hover toggle present");
  await toggle.onclick!();
  await settle();

  assert.equal(w.store.defaultBoardId, "b_b", "refresh must keep newer defaultBoardId b_b instead of writing b_a back");
  const btnB = p.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "b_b");
  assert.equal((btnB as any)?.ariaPressed, "true", "window 1 adopts the worker's newer board choice b_b");
});

test("[Fix 1] Explicit board choice made while the first board list is loading wins over auto-selection", async () => {
  const boardsGate = gate<Response>();
  const w = await worker({
    store: paired(LOOP, { hover: true }),
    perms: ["https://*/*"],
    api: async (url, init) => {
      if (url.pathname === "/api/ext/me") return json({ expiresAt: "2027-01-01T00:00:00Z" });
      if (url.pathname === "/api/ext/boards" && (!init.method || init.method === "GET")) return boardsGate.wait;
      if (url.pathname === "/api/ext/saves" && init.method === "GET") return json({ items: [] });
      return undefined;
    },
  });
  const swChrome = (globalThis as any).chrome;
  const runInSw = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = (globalThis as any).chrome;
    (globalThis as any).chrome = swChrome;
    try {
      return await fn();
    } finally {
      (globalThis as any).chrome = prev;
    }
  };

  // Start panel refresh (boards request is held in flight)
  const pPromise = panel({ worker: (msg) => runInSw(() => w.panel(msg)) });
  await settle();

  // While the first boards fetch is still in flight, a user explicitly chooses b_picked
  await runInSw(() => w.panel({ type: "setDefaultBoard", boardId: "b_picked" }));

  // Now release the delayed first boards response where b_first is boards[0]
  boardsGate.open(
    json({
      boards: [
        { id: "b_first", title: "First Board", count: 0 },
        { id: "b_picked", title: "Picked Board", count: 0 },
      ],
    }),
  );
  const p = await pPromise;
  await settle();

  assert.equal(w.store.defaultBoardId, "b_picked", "explicit choice b_picked must win over delayed boards[0]");
  const pickedBtn = p.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "b_picked");
  assert.equal((pickedBtn as any)?.ariaPressed, "true", "panel displays b_picked selected");
});

test("[Fix 2] Late createBoard reply after Unpair must not restore defaultBoardId in storage or adopt the board", async () => {
  const createGate = gate<Response>();
  const w = await worker({
    store: paired(LOOP, { defaultBoardId: "b_old", hover: false }),
    perms: ["https://*/*"],
    api: async (url, init) => {
      if (url.pathname === "/api/ext/me") return json({ expiresAt: "2027-01-01T00:00:00Z" });
      if (url.pathname === "/api/ext/me/revoke" && init.method === "POST") return json({ ok: true });
      if (url.pathname === "/api/ext/boards" && (!init.method || init.method === "GET")) {
        return json({ boards: [{ id: "b_old", title: "Old Board", count: 1 }] });
      }
      if (url.pathname === "/api/ext/boards" && init.method === "POST") return createGate.wait;
      if (url.pathname === "/api/ext/saves" && init.method === "GET") return json({ items: [] });
      return undefined;
    },
  });
  const swChrome = (globalThis as any).chrome;
  const runInSw = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = (globalThis as any).chrome;
    (globalThis as any).chrome = swChrome;
    try {
      return await fn();
    } finally {
      (globalThis as any).chrome = prev;
    }
  };

  const p = await panel({ worker: (msg) => runInSw(() => w.panel(msg)) });
  const titleInput = p.app.querySelectorAll("input").find((el) => (el as any).placeholder === "New board")!;
  const addBtn = p.app.querySelectorAll("button").find((el) => el.textContent === "Add")!;
  titleInput.value = "Late Board";

  // Start createBoard (held in flight)
  const addRun = addBtn.onclick!();
  await settle();

  // Unpair while createBoard is still in flight
  await runInSw(() => w.panel({ type: "unpair" }));
  assert.equal(w.store.defaultBoardId, undefined, "unpair cleared defaultBoardId");

  // Release the late createBoard HTTP 201 response
  createGate.open(json({ board: { id: "b_new", title: "Late Board", count: 0 } }, 201));
  await addRun;
  await settle();

  assert.equal(w.store.defaultBoardId, undefined, "late createBoard reply after Unpair must not restore defaultBoardId");
  const adopted = p.app.querySelectorAll(".board").find((b) => b.dataset.boardId === "b_new");
  assert.equal(adopted, undefined, "panel must not adopt the board from a superseded pairing");
});

const page = "https://site.example.test/page";
const alpha = { id: "b_a", title: "Textures" };
const beta = { id: "b_b", title: "Type" };
const hoverImage = { type: "hover-save", url: "https://cdn.example.test/detail.png", kind: "image" };
const getDestination = { type: "hover-destination" };
const changed = { type: "stash-hover-destination-changed" };

test("hover destination is only the selected ID and title, with one shared lookup for an older install", async () => {
  const w = await worker({
    store: paired(LOOP, { hover: true, defaultBoardId: alpha.id }), perms: ["https://*/*"],
    api: (u) => u.pathname === "/api/ext/boards" ? json({ boards: [{ ...alpha, count: 4 }, beta] }) : undefined,
  });
  const read = () => w.content(getDestination, page);
  const expected = { ok: true, data: alpha };
  assert.deepEqual(await Promise.all([read(), read()]), [expected, expected]);
  assert.deepEqual(await read(), expected);
  assert.equal(w.log.filter((s) => s.includes("/api/ext/boards")).length, 1);
  assert.equal((await w.content({ type: "boards" }, page)).ok, false);
  await w.panel({ type: "unpair" });
  assert.equal(w.store.defaultBoardTitle, undefined);
  assert.equal((await read()).ok, false);
});

test("a stale, missing or malformed click cannot fetch media, inject SVG or write, even when only the title changed", async () => {
  const w = await worker({ store: paired(LOOP, { hover: true, defaultBoardId: beta.id, defaultBoardTitle: beta.title }), perms: ["https://*/*"] });
  for (const destination of [undefined, null, beta.id, alpha, { ...beta, title: "Old name" }, { ...alpha, title: beta.title }]) {
    for (const media of [hoverImage, { ...hoverImage, kind: "video" }, { type: "hover-save-svg", index: 0, hash: 1 }]) {
      const r = await w.content({ ...media, destination }, page);
      assert.equal(r.ok, false);
      assert.equal((r as any).destinationChanged, true);
    }
  }
  assert.deepEqual(w.pageFetches, []);
  assert.ok(!w.log.some((s) => /inject|POST/.test(s)));
});

test("a destination change during a download stops the upload", async () => {
  const started = gate(), resume = gate();
  const w = await worker({
    store: paired(LOOP, { hover: true, defaultBoardId: alpha.id, defaultBoardTitle: alpha.title }), perms: ["https://*/*"],
    page: () => { started.open(); return resume.wait; },
  });
  const pending = w.content({ ...hoverImage, destination: alpha }, page);
  await started.wait;
  await w.panel({ type: "setDefaultBoard", boardId: beta.id, boardTitle: beta.title });
  resume.open();
  const r = await pending;
  assert.equal(r.ok, false);
  assert.equal((r as any).destinationChanged, true);
  assert.ok(!w.log.some((s) => s.includes("POST")));
});

test("the real pill follows the worker, and a missed change refreshes it without retrying the click", async () => {
  const writes: string[] = [];
  const w = await worker({
    store: paired(LOOP, { hover: true }), perms: ["https://*/*"], tabs: [{ id: 9, url: page }],
    api: (u, init) => {
      if (u.pathname === "/api/ext/boards") return init.method === "POST" ? json({ board: beta }, 201) : json({ boards: [alpha, beta] });
      if (u.pathname === "/api/ext/saves") writes.push(JSON.parse(String((init.body as FormData).get("meta"))).boardId);
    },
  });
  await w.panel({ type: "boards" });
  const h = await mountHover({ destination: () => w.content(getDestination, page), onMessage: (msg) => w.content(msg, page) });
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const notifications: unknown[] = [];
    (globalThis as any).chrome.tabs.sendMessage = async (_id: number, m: unknown) => { notifications.push(m); h.notify(m); };
    h.pointerOver(new FakeImg(hoverImage.url));
    await h.advance(150);
    await nextTurn();
    assert.equal(h.destination.textContent, "to Textures");
    await w.panel({ type: "createBoard", title: beta.title });
    await nextTurn();
    assert.deepEqual(notifications, [changed], "broadcast contains no board data");
    assert.equal(h.btn.title, "Stash to Type");
    (globalThis as any).chrome.tabs.sendMessage = async () => {}; // this tab missed the update
    await w.panel({ type: "setDefaultBoard", boardId: alpha.id, boardTitle: alpha.title });
    h.clickBtn();
    await nextTurn();
    assert.deepEqual(writes, []);
    assert.deepEqual(w.pageFetches, []);
    assert.equal(h.btn.getAttribute("aria-label"), "Stash to Textures");
    assert.equal(h.btn.dataset.state, "");
    h.clickBtn();
    h.clickBtn();
    await nextTurn();
    assert.deepEqual(writes, [alpha.id]);
    assert.equal(h.btn.dataset.state, "stashed");
    assert.equal(w.log.filter((s) => s.includes("GET") && s.includes("/api/ext/boards")).length, 1);
  } finally {
    h.cleanup();
  }
});

test("long names stay literal and accessible on regular and compact edge tiles, with no per-hover reads", async () => {
  const board = { id: "b_long", title: "<Type & colour> ".repeat(12) + "🍒" };
  let reads = 0;
  const sent: any[] = [];
  const h = await mountHover({
    destination: () => { reads++; return { ok: true, data: board }; },
    onMessage: (msg) => { sent.push(msg); return { ok: true }; },
  });
  try {
    h.btn.offsetWidth = 1300; // untruncated text would run beyond both edges
    for (const [n, size, width, height] of [[0, 350, 264, 32], [1, 48, 84, 24]] as const) {
      const img = new FakeImg(`https://cdn.example.test/${n}.png`);
      img.setRect({ left: 1232, top: 752, width: size, height: size });
      h.pointerOver(img);
      await h.advance(150);
      assert.equal(h.btn.hasAttribute("data-compact"), size === 48);
      assert.equal(h.destination.textContent, `to ${board.title}`);
      assert.equal(h.btn.title, `Stash to ${board.title}`);
      assert.equal(h.btn.getAttribute("aria-label"), h.btn.title);
      assert.equal(h.btn.style.maxWidth, `${width}px`);
      const [x, y] = h.btn.style.transform.match(/\d+/g)!.map(Number);
      assert.ok(x >= 4 && x + width <= 1276 && y >= 4 && y + height <= 796);
      if (size === 48) assert.ok(x + width <= 1238 && y + height <= 758, "outside with at most 6px overlap");
      const origin = h.btn.style.transform;
      h.clickBtn();
      await h.flushMicrotasks();
      assert.deepEqual(sent[n].destination, board);
      assert.equal(h.btn.style.transform, origin);
      assert.equal(h.btn.style.minWidth, size === 48 ? "" : h.btn.style.maxWidth);
      assert.equal(h.btn.getAttribute("aria-label"), "Stashed");
    }
    assert.equal(reads, 1);
  } finally {
    h.cleanup();
  }
});

test("compact failures shrink to the icon instead of retaining the destination width", async () => {
  const h = await mountHover({ destination: () => ({ ok: true, data: alpha }), onMessage: () => ({ ok: false, error: "Refused" }) });
  try {
    const img = new FakeImg(hoverImage.url);
    img.setRect({ left: 40, top: 440, width: 120, height: 120 });
    h.btn.offsetWidth = 140;
    h.pointerOver(img);
    await h.advance(150);
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(h.btn.dataset.state, "error");
    assert.equal(h.btn.style.minWidth, "");
    assert.equal(h.btn.style.maxWidth, "");
    assert.match(h.btn.title, /Refused/);
  } finally {
    h.cleanup();
  }
});

test("small tiles keep the label inside the tile or use the original compact word with a full tooltip", async () => {
  const h = await mountHover({ destination: () => ({ ok: true, data: alpha }), onMessage: () => assert.fail("unexpected save") });
  try {
    h.btn.offsetWidth = 192;
    for (const [left, width, height, expected, wordOnly] of [
      [168, 64, 64, 84, true], [40, 120, 120, 108, false], [260, 192, 48, 84, true], [500, 235, 132, 192, false],
    ] as const) {
      const img = new FakeImg(`https://cdn.example.test/${width}.png`);
      img.setRect({ left, top: 440, width, height, right: left + width, bottom: 440 + height });
      h.pointerOver(img);
      await h.advance(150);
      assert.equal(h.btn.style.maxWidth, `${expected}px`);
      assert.equal(h.btn.hasAttribute("data-word-only"), wordOnly);
      assert.equal(h.btn.title, "Stash to Textures");
      assert.equal(h.btn.getAttribute("aria-label"), h.btn.title);
      const [x] = h.btn.style.transform.match(/\d+/g)!.map(Number);
      if (width === 64) assert.equal(x + expected / 2, left + width / 2, "anchor over the hovered tile, not its neighbour");
      if (!wordOnly) {
        assert.ok(x >= left && x + expected <= left + width);
      }
    }
  } finally {
    h.cleanup();
  }
});

test("a narrow compact corner keeps the original placement when a long name cannot fit", async () => {
  const h = await mountHover({ destination: () => ({ ok: true, data: alpha }), onMessage: () => assert.fail("unexpected save") });
  try {
    (globalThis as any).innerWidth = 156;
    const img = new FakeImg(hoverImage.url);
    img.setRect({ left: 0, top: 0, width: 48, height: 48 });
    h.btn.offsetWidth = 180;
    h.pointerOver(img);
    await h.advance(150);
    assert.equal(h.btn.style.display, "flex");
    assert.equal(h.btn.style.transform, "translate(42px, 42px)");
    assert.equal(h.btn.style.maxWidth, "84px");
    assert.equal(h.btn.title, "Stash to Textures");
  } finally {
    h.cleanup();
  }
});

test("an empty board list explicitly targets the library, but a failed destination read never does", async () => {
  const w = await worker({
    store: paired(LOOP, { hover: true, defaultBoardId: alpha.id, defaultBoardTitle: alpha.title }), perms: ["https://*/*"],
    api: (u) => u.pathname === "/api/ext/boards" ? json({ boards: [] }) : undefined,
  });
  await w.panel({ type: "boards" });
  const library = await w.content(getDestination, page);
  assert.deepEqual(library, { ok: true, data: null });
  assert.equal((await w.content({ ...hoverImage, destination: alpha }, page)).ok, false);
  assert.equal((await w.content({ ...hoverImage, destination: null }, page)).ok, true);
  let available = false;
  const sent: any[] = [];
  const h = await mountHover({
    destination: () => available ? library : { ok: false, error: "Not available" },
    onMessage: (msg) => { sent.push(msg); return { ok: true }; },
  });
  try {
    h.pointerOver(new FakeImg(hoverImage.url));
    await h.advance(150);
    assert.match(h.btn.title, /Check panel/);
    available = true;
    h.clickBtn();
    await h.flushMicrotasks();
    assert.deepEqual(sent, []);
    assert.equal(h.btn.title, "Stash to library");
    assert.equal(h.destination.textContent, "to library");
    h.clickBtn();
    await h.flushMicrotasks();
    assert.equal(sent[0].destination, null);
  } finally {
    h.cleanup();
  }
});

test("newest destination wins, a press across a change is ignored, and source and trust checks still apply", async () => {
  const first = gate<unknown>();
  let read = 0;
  const h = await mountHover({
    destination: () => ++read === 1 ? first.wait : { ok: true, data: read === 2 ? alpha : beta },
    onMessage: () => assert.fail("unsafe save"),
  });
  try {
    const img = new FakeImg(hoverImage.url);
    h.pointerOver(img);
    await h.advance(150);
    h.clickBtn();
    h.notify(changed);
    await h.flushMicrotasks();
    assert.equal(h.btn.title, "Stash to Textures");
    h.btn.dispatch("pointerdown", { isTrusted: true });
    h.notify(changed);
    await h.flushMicrotasks();
    first.open({ ok: true, data: null });
    await h.flushMicrotasks();
    assert.equal(h.btn.title, "Stash to Type");
    h.clickBtn(1);
    h.clickBtn(0, false);
    assert.equal(h.btn.dataset.state, "");
    img.currentSrc = "https://cdn.example.test/other.png";
    h.clickBtn();
    assert.equal(h.btn.dataset.state, "error");
    assert.match(h.btn.title, /changed/);
  } finally {
    h.cleanup();
  }
});

test("late panel reads and uploads cannot replace a board created while they were in flight", async () => {
  const started = gate(), resume = gate(), list = gate<Response>();
  const w = await worker({
    store: paired(LOOP, { hover: true }), perms: ["https://*/*"],
    page: () => { started.open(); return resume.wait; },
    api: (u, init) => u.pathname === "/api/ext/boards" ? (init.method === "POST" ? json({ board: beta }, 201) : list.wait) : undefined,
  });
  const refresh = w.panel({ type: "boards" });
  const batch = w.panel({
    type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: [{ url: hoverImage.url, kind: "image", w: 300, h: 200, alt: "" }],
    pageUrl: page, pageTitle: "", boardId: alpha.id, boardTitle: alpha.title,
  });
  await started.wait;
  await w.panel({ type: "createBoard", title: beta.title });
  list.open(json({ boards: [alpha] }));
  resume.open();
  assert.equal((await refresh).ok, true);
  assert.equal((await batch).data[0].item.id, "i1");
  assert.deepEqual(await w.content(getDestination, page), { ok: true, data: beta });
});

test("destination reads keep the hover permission and paired-page guards", async () => {
  const w = await worker({
    store: paired(REMOTE, { hover: true, defaultBoardId: alpha.id, defaultBoardTitle: alpha.title }), perms: ["https://*/*"],
  });
  for (const r of [await w.content(getDestination, REMOTE), await w.content(getDestination, page, REMOTE), await w.content(getDestination, page, null)]) {
    assert.equal(r.ok, false);
    assert.equal(r.data, undefined);
  }
  w.perms.clear();
  assert.equal((await w.content(getDestination, page)).ok, false);
  assert.ok(!w.log.some((s) => s.includes("/api/")));
});

test("crossing a neighbour to the button cancels pending hover intent", async () => {
  const sent: string[] = [];
  const h = await mountHover({ onMessage: msg => { sent.push(msg.url); return { ok: true }; } });
  try {
    h.pointerOver(new FakeImg(hoverImage.url));
    await h.advance(150);
    h.pointerOver(new FakeImg("https://cdn.example.test/neighbour.png"));
    h.pointerOver(h.btn);
    await h.advance(150);
    h.clickBtn();
    assert.deepEqual(sent, [hoverImage.url]);
  } finally { h.cleanup(); }
});

const pickerEvent = (target: FakeEl, key = "", isTrusted = true) => ({
  target, key, isTrusted, preventDefault() {}, stopPropagation() {},
});

async function mountPicker(count: number) {
  const data = Array.from({ length: count }, (_, i) => ({ id: String(i), title: "Board " + i }));
  const saves: any[] = [];
  const replies = { list: { ok: true, data } as unknown, destination: alpha };
  const h = await mountHover({
    destination: () => ({ ok: true, data: replies.destination }),
    onMessage: msg => {
      if (msg.type === "hover-boards") return replies.list;
      saves.push(msg);
      return { ok: true };
    },
  });
  const img = new FakeImg(hoverImage.url);
  h.pointerOver(img);
  await h.advance(150);
  async function open() {
    h.caret.dispatch("click", pickerEvent(h.caret));
    await h.flushMicrotasks();
    const box = h.caret.next!;
    const [search, status, list] = box.children;
    return { box, search, status, list };
  }
  return { ...h, open, img, replies, saves };
}

test("picker ignores synthetic activation, isolates keys, returns to search and refuses empty matches", async () => {
  const h = await mountPicker(9);
  try {
    h.caret.dispatch("click", pickerEvent(h.caret, "", false));
    h.caret.dispatch("keydown", pickerEvent(h.caret, "Enter", false));
    assert.equal(h.caret.next, undefined);
    const { box, list, search } = await h.open();
    assert.equal(search.hidden, false);
    assert.equal(list.children.length, 9);
    const first = list.children[0];
    first.dispatch("click", pickerEvent(first, "", false));
    box.dispatch("keydown", pickerEvent(search, "Enter", false));
    assert.equal(box.isConnected, true);
    let stopped = 0;
    for (const type of ["keyup", "keypress"]) box.dispatch(type, { stopPropagation: () => stopped++ });
    assert.equal(stopped, 2);
    box.dispatch("keydown", pickerEvent(search, "ArrowDown"));
    assert.equal(document.activeElement, first);
    box.dispatch("keydown", pickerEvent(first, "ArrowUp"));
    assert.equal(document.activeElement, search);
    search.value = "missing";
    search.dispatch("input", {});
    box.dispatch("keydown", pickerEvent(search, "Enter"));
    assert.equal(list.children.length, 0);
    assert.equal(box.isConnected, true);
    assert.deepEqual(h.saves, []);
    box.dispatch("keydown", pickerEvent(search, "Escape"));
    assert.equal(box.isConnected, false);
    assert.equal(document.activeElement, h.caret);
  } finally { h.cleanup(); }
});

test("picker closes on Tab, focusout, outside press and tile removal", async () => {
  const h = await mountPicker(8);
  try {
    const { box, search, list } = await h.open();
    assert.equal(search.hidden, true);
    box.dispatch("keydown", pickerEvent(list.children[0], "Tab"));
    assert.equal(box.isConnected, false);
    const blurred = await h.open();
    blurred.box.dispatch("focusout", { relatedTarget: null });
    assert.equal(blurred.box.isConnected, false);
    const outside = await h.open();
    h.outside();
    assert.equal(outside.box.isConnected, false);
    const removed = await h.open();
    h.img.remove();
    h.mutate();
    assert.equal(removed.box.isConnected, false);
    assert.deepEqual(h.saves, []);
  } finally { h.cleanup(); }
});

test("picker list failure never offers Library and a changed destination refreshes the label", async () => {
  const h = await mountPicker(1);
  try {
    h.replies.list = { ok: false };
    const { box, status, list } = await h.open();
    assert.equal(status.textContent, "Could not load boards. Try again.");
    assert.equal(list.children.length, 0);
    box.dispatch("keydown", pickerEvent(box, "Escape"));
    h.replies.list = { ok: false, destinationChanged: true };
    h.replies.destination = beta;
    assert.equal((await h.open()).box.isConnected, false);
    assert.equal(h.btn.title, "Stash to Type");
    assert.deepEqual(h.saves, []);
  } finally { h.cleanup(); }
});

test("Library is the last picker row and sends an explicit null pick with the previous snapshot", async () => {
  const h = await mountPicker(2);
  try {
    const { list, search } = await h.open();
    assert.equal(search.hidden, true);
    const library = list.children.at(-1)!;
    assert.equal(library.textContent, "Library (no board)");
    library.dispatch("click", pickerEvent(library));
    assert.equal(document.activeElement, h.btn);
    assert.equal(h.saves.length, 1);
    assert.equal(h.saves[0].pick, null);
    assert.deepEqual(h.saves[0].destination, alpha);
  } finally { h.cleanup(); }
});
test("audit2: a mouse click (detail 1) on Library (no board) saves with an explicit null pick", async () => {
  const h = await mountPicker(2);
  try {
    const { list } = await h.open();
    const library = list.children.at(-1)!;
    assert.equal(library.textContent, "Library (no board)");
    library.dispatch("click", { ...pickerEvent(library), detail: 1 });
    assert.equal(h.saves.length, 1);
    assert.equal(h.saves[0].pick, null);
  } finally { h.cleanup(); }
});
