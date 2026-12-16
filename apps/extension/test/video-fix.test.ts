// Review fix batch for fix/saver-video-w2 (.tmp/review-saver-video.md: B1, B2, W1-W8, N1). The worker tests bundle
// the real sw.ts with esbuild and drive its own listeners (context menu, panel message, hover message) with a fake
// chrome and fetch: they assert whether a save POST reached the server and what the person is told.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import * as hoverLogic from "../src/hover-logic.ts";
import * as media from "../src/media.ts";
import * as scan from "../src/scan.ts";

const SERVER = "http://127.0.0.1:5640";
const PAGE = "https://page.example/post/1";
const VIDEO = "https://cdn.example.com/v/main.mp4";
const PROTECTED = "Protected video: cannot be stashed";
const STREAMED = "Streamed video: cannot be stashed yet";
const INCOMPLETE = "Video download was incomplete";

// --- Small real files: ISO-BMFF boxes and EBML elements, built byte by byte.
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const box = (type: string, ...body: Uint8Array[]) => {
  const b = cat(...body);
  const h = new Uint8Array(8);
  new DataView(h.buffer).setUint32(0, 8 + b.length);
  h.set(ascii(type), 4);
  return cat(h, b);
};
const zeros = (n: number) => new Uint8Array(n);
const ftyp = box("ftyp", ascii("isom"), zeros(4), ascii("isomavc1"));
// A sample entry where players read it: moov/trak/mdia/minf/stbl/stsd (a full box: version, flags, entry count).
const trak = (entry: Uint8Array) => box("trak", box("mdia", box("minf", box("stbl", box("stsd", zeros(4), Uint8Array.of(0, 0, 0, 1), entry)))));
const MP4 = cat(ftyp, box("moov", box("mvhd", zeros(100)), trak(box("avc1", zeros(16)))), box("mdat", zeros(2000)));
const MP4_ENC = cat(ftyp, box("moov", box("mvhd", zeros(100)), trak(box("encv", zeros(16), box("sinf", zeros(8))))), box("mdat", zeros(2000)));
const ebml = (id: number[], ...body: Uint8Array[]) => {
  const b = cat(...body);
  assert.ok(b.length < 127);
  return cat(Uint8Array.from(id), Uint8Array.of(0x80 | b.length), b);
};
const EBML_HEAD = ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], ascii("webm")));
const track = (...extra: Uint8Array[]) => ebml([0x16, 0x54, 0xae, 0x6b], ebml([0xae], ebml([0xd7], Uint8Array.of(1)), ...extra));
const WEBM = cat(EBML_HEAD, ebml([0x18, 0x53, 0x80, 0x67], track(), ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40))));
// ContentEncodings > ContentEncoding > ContentEncodingType 1 (encryption) and ContentEncryption.
const WEBM_ENC = cat(EBML_HEAD, ebml([0x18, 0x53, 0x80, 0x67], track(ebml([0x6d, 0x80], ebml([0x62, 0x40], ebml([0x50, 0x33], Uint8Array.of(1)), ebml([0x50, 0x35])))), ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40))));

// --- The worker, bundled from source and run against a fake chrome and fetch.
/** `body`: the page as markup; the worker's own injected scanPage runs on it. Else `check` answers for the page. */
type Page = { body?: () => El; check?: (url: string) => scan.Candidate[]; inPage?: (args: unknown[]) => unknown };
type MediaAnswer = (url: string, init: RequestInit) => Promise<Response> | Response;
const swPath = fileURLToPath(new URL("../src/sw.ts", import.meta.url));
let bundle: string | null = null;
let loads = 0;
async function worker(answer: MediaAnswer, page: Page = {}) {
  bundle ??= (await build({ entryPoints: [swPath], bundle: true, format: "esm", write: false, target: "es2022", logLevel: "silent" })).outputFiles[0]!.text;
  const on: Record<string, (...a: any[]) => unknown> = {};
  const listen = (name: string) => ({ addListener: (f: (...a: any[]) => unknown) => void (on[name] = f) });
  const posts: { url: string; body: FormData }[] = [];
  const mediaFetches: string[] = [];
  const scripts: { target: unknown; args: unknown[] }[] = [];
  const probes: unknown[] = [];
  const badges: string[] = [];
  const titles: string[] = [];
  const store: Record<string, unknown> = { serverUrl: SERVER, token: "tok", defaultBoardId: "b1", defaultBoardTitle: "Board", hover: true };
  (globalThis as any).chrome = {
    runtime: { id: "ext", getManifest: () => ({ version: "0.1.0", action: { default_title: "Stash House Saver" } }), onMessage: listen("message"), onInstalled: listen("installed"), onStartup: listen("startup") },
    action: { onClicked: listen("action"), setBadgeBackgroundColor: async () => {}, setBadgeText: async (o: { text: string }) => void badges.push(o.text), setTitle: async (o: { title: string }) => void titles.push(o.title) },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    contextMenus: { onClicked: listen("menu"), removeAll: async () => {}, create: () => {} },
    commands: { onCommand: listen("command") },
    permissions: { onRemoved: listen("permRemoved"), contains: async () => true, remove: async () => true },
    storage: {
      local: { get: async () => ({ ...store }), set: async (o: object) => void Object.assign(store, o), remove: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    scripting: {
      getRegisteredContentScripts: async () => [],
      executeScript: async ({ target, func, args = [] }: { target: unknown; func: (...a: unknown[]) => unknown; args?: unknown[] }) => {
        // Live fix 2: the worker's no-op liveness probe of the scanned document reads nothing; it is kept apart.
        if (func.name === "docAlive") return void probes.push(target), [{ result: true, documentId: (target as { documentIds?: string[] }).documentIds?.[0] ?? "doc-1", frameId: 0 }];
        scripts.push({ target, args });
        if (args.length === 1 && typeof args[0] === "string" && page.body) {
          // As Chrome runs it: the injected function rebuilt from its source text, with only page globals.
          const { document, location } = pageOf(page.body());
          const fn = new Function("document", "location", "args", `return (${func.toString()})(...args);`);
          return [{ result: fn(document, location, args), documentId: "doc-1" }];
        }
        if (args.length === 1 && typeof args[0] === "string") {
          const items = page.check ? page.check(args[0]) : [{ url: args[0], kind: "video", w: 0, h: 0, alt: "" }];
          return [{ result: { pageUrl: PAGE, pageTitle: "", items }, documentId: "doc-1" }];
        }
        if (args.length === 0) return [{ result: { pageUrl: PAGE, pageTitle: "", items: [] }, documentId: "doc-1" }];
        return [{ result: page.inPage ? page.inPage(args) : { error: "no page read" } }];
      },
    },
    // The worker clears its per-tab scan records on navigation and close (capture 2, verify BLOCK 3).
    // Live-fix review: the worker's scan verdict reads tab 7 (active in window 1).
    tabs: { get: async () => ({ id: 7, url: PAGE, title: "P", active: true, windowId: 1 }), onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
  };
  (globalThis as any).fetch = async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith(SERVER)) {
      posts.push({ url, body: init.body as FormData });
      const item = { id: `i${posts.length}`, kind: "video", title: "t", createdAt: "2026-12-09T00:00:00Z", rights: { basis: "personal" } };
      return new Response(JSON.stringify({ item }), { status: 201, headers: { "content-type": "application/json" } });
    }
    mediaFetches.push(url);
    return answer(url, init);
  };
  const file = join(tmpdir(), `saver-sw-${process.pid}-${++loads}.mjs`);
  writeFileSync(file, bundle);
  try {
    await import(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ok(), "the worker never answered");
  };
  const reply = (msg: unknown, sender: object) =>
    new Promise<{ ok: boolean; data?: any; error?: string }>((resolve) => {
      on.message!(msg, sender, resolve);
    });
  return {
    posts,
    mediaFetches,
    scripts,
    probes,
    titles,
    /** Right-click → "Save video to Stash House" in frame `frameId`. */
    async menu(srcUrl: string, frameId = 0) {
      on.menu!({ menuItemId: "save-video", srcUrl, pageUrl: PAGE, frameId }, { id: 7, url: PAGE, title: "P" });
      await until(() => badges.includes("✓") || badges.includes("!"));
      return badges.includes("✓") ? "saved" : "failed";
    },
    /** The panel's Save, for one scanned candidate. */
    panel: (c: scan.Candidate, documentId = "doc-1") =>
      reply({ type: "save", tabId: 7, windowId: 1, documentId, items: [c], pageUrl: PAGE, pageTitle: "P", boardId: "b1" }, { id: "ext", url: "chrome-extension://ext/panel.html" }),
    /** The hover button's Save, from the content script in frame 3 / document doc-h. */
    hover: (url: string) =>
      reply({ type: "hover-save", destination: { id: "b1", title: "Board" }, url, kind: "video", w: 0, h: 0, alt: "" }, { id: "ext", tab: { id: 7, url: PAGE, title: "P" }, url: PAGE, frameId: 3, documentId: "doc-h" }),
  };
}
const file = (bytes: Uint8Array, headers: Record<string, string> = {}, status = 200) => new Response(bytes, { status, headers: { "content-type": "video/mp4", ...headers } });
const videoRow = (url = VIDEO): scan.Candidate => ({ url, kind: "video", w: 0, h: 0, alt: "" });

// --- B1: what is known about the video now decides, before any byte is sent.
test("B1 menu: an encrypted mp4 (encv/sinf in moov) is refused as protected; nothing reaches the server", async () => {
  const w = await worker(() => file(MP4_ENC));
  assert.equal(await w.menu(VIDEO), "failed");
  assert.equal(w.posts.length, 0);
  assert.ok(w.titles.some((t) => t.includes(PROTECTED)), `tooltip: ${w.titles.join(" | ")}`);
});

test("B1 panel: a video that became protected after the scan is refused, unread and unsent", async () => {
  const w = await worker(() => file(MP4), { check: () => [{ ...videoRow(""), blocked: PROTECTED }] });
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, PROTECTED);
  assert.equal(w.posts.length, 0);
  assert.equal(w.mediaFetches.length, 0);
});

test("B1 hover: a video whose address changed is refused; the check runs in the hover script's own document", async () => {
  const w = await worker(() => file(MP4), { check: () => [videoRow("https://cdn.example.com/v/other.mp4")] });
  const r = await w.hover(VIDEO);
  assert.equal(r.ok, false);
  assert.equal(r.error, "The video is no longer on the page: scan again");
  assert.equal(w.posts.length, 0);
  assert.deepEqual(w.scripts[0]!.target, { tabId: 7, documentIds: ["doc-h"] });
});

test("B1 menu: a clear mp4 is saved; the check runs in the clicked frame", async () => {
  const w = await worker(() => file(MP4));
  assert.equal(await w.menu(VIDEO, 4), "saved");
  assert.equal(w.posts.length, 1);
  assert.ok(w.scripts.length >= 1, "the page was asked about the video before the save");
  assert.deepEqual(w.scripts[0]!.target, { tabId: 7, frameIds: [4] });
});

test("B1 menu (page): a video with MediaKeys on the page is refused as protected before any download", async () => {
  const w = await worker(() => file(MP4), {
    body: () => {
      const v = mp4(VIDEO);
      v.props.mediaKeys = {};
      return new El("body", {}, [v]);
    },
  });
  assert.equal(await w.menu(VIDEO), "failed");
  assert.equal(w.mediaFetches.length, 0);
  assert.equal(w.posts.length, 0);
  assert.ok(w.titles.some((t) => t.includes(PROTECTED)), `tooltip: ${w.titles.join(" | ")}`);
});

test("B1 panel (page): a clear video still on the page is saved even when now hidden (no size rule in the check)", async () => {
  const w = await worker(() => file(MP4), {
    body: () => {
      const v = mp4(VIDEO);
      v.rect = { left: 0, top: 0, width: 0, height: 0 };
      return new El("body", {}, [v]);
    },
  });
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, undefined);
  assert.equal(w.posts.length, 1);
  assert.ok(w.scripts.some((s) => s.args.length === 1 && s.args[0] === VIDEO), "the page was asked about this address");
});

test("B1 checkVideoFile: clear, encrypted and cut mp4 and webm", async () => {
  const { checkVideoFile } = await import("../src/video-file.ts");
  assert.equal(await checkVideoFile(new Blob([MP4])), "clear");
  assert.equal(await checkVideoFile(new Blob([MP4_ENC])), "protected");
  assert.equal(await checkVideoFile(new Blob([MP4.subarray(0, MP4.length - 100)])), "incomplete");
  assert.equal(await checkVideoFile(new Blob([WEBM])), "clear");
  assert.equal(await checkVideoFile(new Blob([WEBM_ENC])), "protected");
  assert.equal(await checkVideoFile(new Blob([WEBM.subarray(0, WEBM.length - 10)])), "incomplete");
  assert.equal(await checkVideoFile(new Blob([ascii("not a video at all")])), "unknown");
});

// --- B2: part of a file is never a finished file.
test("B2 worker: a 206 answer is refused as incomplete, with no in-page retry and no POST", async () => {
  const w = await worker(() => file(MP4, { "content-range": `bytes 0-${MP4.length - 1}/99999` }, 206), { inPage: () => ({ b64: "", type: "video/mp4" }) });
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, INCOMPLETE);
  assert.equal(w.posts.length, 0);
  assert.equal(w.scripts.filter((s) => s.args.length === 4).length, 0, "no in-page fallback");
  assert.equal(w.scripts.length, 1, "only the page check ran (and the no-op liveness probe, kept apart)");
});

test("B2 scope: images, and a video whose encoding shows, are not judged by Content-Length (it is the wire size)", async () => {
  const short = (type: string, extra: Record<string, string> = {}) =>
    (async () => new Response(MP4, { headers: { "content-type": type, "content-length": String(MP4.length + 999), ...extra } })) as typeof fetch;
  assert.equal((await media.fetchMedia(VIDEO, { kind: "image", fetch: short("image/png") })).size, MP4.length);
  assert.equal((await media.fetchMedia(VIDEO, { kind: "video", fetch: short("video/mp4", { "content-encoding": "gzip" }) })).size, MP4.length);
  await assert.rejects(media.fetchMedia(VIDEO, { kind: "video", fetch: short("video/mp4") }), (e: unknown) => e instanceof media.MediaError && e.message === INCOMPLETE);
});

test("B2 worker: a body shorter than its Content-Length is refused as incomplete", async () => {
  const w = await worker(() => file(MP4, { "content-length": String(MP4.length + 5000) }));
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, INCOMPLETE);
  assert.equal(w.posts.length, 0);
});

test("B2 in-page read: a 206 or a short body is 'partial', and readMedia makes that a refusal", async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(MP4, { status: 206, headers: { "content-range": "bytes 0-9/100" } })) as typeof fetch;
    assert.deepEqual(await scan.fetchInPage(VIDEO, 1e6, 1000), { error: "partial" });
    globalThis.fetch = (async () => new Response(MP4, { headers: { "content-length": String(MP4.length * 2) } })) as typeof fetch;
    assert.deepEqual(await (scan.fetchInPage as (...a: unknown[]) => Promise<unknown>)(VIDEO, 1e6, 1000, true), { error: "partial" });
  } finally {
    globalThis.fetch = real;
  }
  const net = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", fetch: net, inPage: async () => ({ error: "partial" }) }), (e: unknown) => e instanceof media.MediaError && e.refused && e.message === INCOMPLETE);
});

// --- W1: a stream is named as one, never sent as a file.
test("W1 worker: an HLS manifest served from a file-looking address is refused as streamed", async () => {
  const w = await worker(() => new Response("#EXTM3U\n#EXT-X-VERSION:3\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } }));
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, STREAMED);
  assert.equal(w.posts.length, 0);
});

test("W1 videoSource: a currentSrc typed as a manifest by its <source>, and a sole blob: <source>, are streamed", () => {
  const typed = hoverLogic.videoSource({ currentSrc: "https://cdn.example.com/x/master", src: "", sources: [{ src: "https://cdn.example.com/x/master", type: "application/x-mpegURL" }], drm: false, stream: false });
  assert.deepEqual(typed, { blocked: STREAMED });
  const blob = hoverLogic.videoSource({ currentSrc: "", src: "", sources: [{ src: "blob:https://page.example/1f0c", type: "" }], drm: false, stream: false });
  assert.deepEqual(blob, { blocked: STREAMED });
});

// --- W2, W3: the hover resolves only the video the pointer is on, across open shadow roots.
type Node0 = { tagName: string; parentElement: Node0 | null; parentNode?: unknown; shadowRoot?: { querySelectorAll(s: string): Node0[] } | null; kids: Node0[]; querySelectorAll(s: string): Node0[] };
const node = (tag: string, kids: Node0[] = []): Node0 => {
  const n: Node0 = {
    tagName: tag.toUpperCase(),
    parentElement: null,
    kids,
    querySelectorAll(s) {
      const out: Node0[] = [];
      const walk = (m: Node0) => m.kids.forEach((k) => (k.tagName === s.toUpperCase() && out.push(k), walk(k)));
      walk(n);
      return out;
    },
  };
  for (const k of kids) (k.parentElement = n), (k.parentNode = n);
  return n;
};

/** e996c94 took a hit stack first: the same call there, so a red run fails on behaviour, not on the signature. */
const under = (t: Node0, ok: (v: Node0) => boolean) =>
  hoverLogic.videoUnder.length === 3 ? (hoverLogic.videoUnder as unknown as (s: unknown[], t: unknown, ok: unknown) => unknown)([], t, ok) : hoverLogic.videoUnder(t as never, ok as never);

test("W2 videoUnder: text in the page body does not resolve the one video elsewhere on the page", () => {
  const video = node("video");
  const text = node("p");
  node("body", [node("div", [text]), node("section", [video])]);
  assert.equal(under(text, () => true), null);
});

test("W3 videoUnder: a control inside a player's open shadow root resolves the player's video", () => {
  const button = node("media-play-button");
  const shadow = { host: null as Node0 | null, kids: [button], querySelectorAll: (s: string) => (s === "video" ? [] : [button]) };
  const bar = node("media-control-bar");
  shadow.host = bar;
  bar.shadowRoot = shadow;
  button.parentNode = shadow;
  const video = node("video");
  node("body", [node("media-controller", [video, bar])]);
  assert.equal(under(button, () => true), video);
  assert.equal(under(button, () => false), null, "the caller's point check still decides");
});

test("W2 hover.ts: the address shown is re-read at click, and a changed one is refused", () => {
  const src = readFileSync(new URL("../src/hover.ts", import.meta.url), "utf8");
  assert.match(src, /shownUrl/);
  assert.match(src, /now !== shownUrl/);
  assert.match(src, /Hover again: the video or image changed/);
  assert.match(src, /isTrusted/);
});

// --- W4, W5, W6: the scan, run from its source text as Chrome runs it.
class El {
  tagName: string;
  parentElement: El | null = null;
  children: El[] = [];
  shadowRoot: El | null = null;
  props: Record<string, unknown> = {};
  rect = { left: 0, top: 0, width: 400, height: 300 };
  queried = 0;
  attrs: Record<string, string>;
  constructor(tag: string, attrs: Record<string, string> = {}, kids: El[] = []) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    for (const k of kids) (k.parentElement = this), this.children.push(k);
  }
  getAttribute(n: string) {
    return this.attrs[n] ?? null;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  querySelectorAll(sel: string): El[] {
    if (sel === "video") this.queried++;
    const out: El[] = [];
    const walk = (n: El) => n.children.forEach((c) => ((sel === "*" || c.tagName === sel.toUpperCase()) && out.push(c), walk(c)));
    walk(this);
    return out;
  }
  /** As the browser resolves it: against the document's base (a <base href> included). */
  get src() {
    return this.attrs.src === undefined ? "" : new URL(this.attrs.src, El.base).href;
  }
  get poster() {
    return "";
  }
  get currentSrc() {
    return (this.props.currentSrc as string) ?? "";
  }
  get videoWidth() {
    return 0;
  }
  get videoHeight() {
    return 0;
  }
  get duration() {
    return NaN;
  }
  get mediaKeys() {
    return (this.props.mediaKeys as unknown) ?? null;
  }
  get srcObject() {
    return null;
  }
  static base = PAGE;
}
function pageOf(body: El, opts: { base?: string; og?: string } = {}) {
  El.base = opts.base ?? PAGE;
  const html = new El("html", {}, [body]);
  const document = {
    title: "t",
    images: [],
    baseURI: El.base,
    documentElement: html,
    querySelectorAll: (s: string) => html.querySelectorAll(s),
    querySelector: (s: string) => (opts.og && s.includes("og:image") ? { content: opts.og } : null),
  };
  return { document, location: { href: PAGE } };
}
function runScan(body: El, opts: { base?: string; og?: string } = {}) {
  const { document, location } = pageOf(body, opts);
  const fn = new Function("document", "location", `return (${scan.scanPage.toString()})();`);
  return fn(document, location) as scan.ScanResult;
}
const mp4 = (src: string) => new El("video", {}, [new El("source", { src, type: "video/mp4" })]);

test("W4 scan: a relative <source> under <base href> resolves as the browser does", () => {
  const r = runScan(new El("body", {}, [mp4("clips/a.mp4")]), { base: "https://media.example.org/assets/" });
  assert.deepEqual(
    r.items.map((c) => c.url),
    ["https://media.example.org/assets/clips/a.mp4"],
  );
});

test("W5 scan: the document and at most 500 shadow roots are searched", () => {
  const hosts = Array.from({ length: 600 }, () => {
    const h = new El("x-card");
    h.shadowRoot = new El("#shadow");
    return h;
  });
  runScan(new El("body", {}, hosts));
  const searched = hosts.filter((h) => h.shadowRoot!.queried > 0).length;
  assert.ok(searched <= 500, `searched ${searched} shadow roots`);
});

test("W6 scan: an og:image with the video's address does not hide the video", () => {
  const r = runScan(new El("body", {}, [mp4(VIDEO)]), { og: VIDEO });
  assert.ok(r.items.some((c) => c.kind === "video" && c.url === VIDEO));
});

test("W6 scan: many streamed rows before a saveable video do not push it out of the list", () => {
  const streamed = Array.from({ length: 70 }, (_, i) => {
    const v = new El("video");
    v.props.currentSrc = `blob:https://page.example/${i}`;
    return v;
  });
  const r = runScan(new El("body", {}, [...streamed, mp4(VIDEO)]));
  assert.ok(r.items.some((c) => c.url === VIDEO && !c.blocked), "the saveable video is listed");
  assert.ok(r.items.length <= 60);
});

// --- W7: one video in the worker's memory at a time, under a 100 MB cap.
test("W7 worker: a panel save and a hover save of two videos never download at the same time", async () => {
  let open = 0;
  let most = 0;
  const w = await worker(async () => {
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 40));
    open--;
    return file(MP4);
  });
  const [a, b] = await Promise.all([w.panel(videoRow()), w.hover("https://cdn.example.com/v/two.mp4")]);
  assert.equal(a.data[0].item.id !== undefined, true);
  assert.equal(b.ok, true);
  assert.equal(most, 1);
  assert.equal(w.posts.length, 2);
});

test("W7 cap: a video over 100 MB is refused whole as too large", async () => {
  assert.equal(media.mediaMaxFor("video"), 100 * 1024 * 1024);
  const big = new Response(new Uint8Array(16), { headers: { "content-length": String(101 * 1024 * 1024) } });
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", fetch: (async () => big) as typeof fetch, inPage: async () => ({ error: "x" }) }), /Video is larger than 100 MB/);
});

// --- W8: one 30 s budget across the direct read and the in-page read.
test("W8 readMedia: a timed-out direct read is final (no in-page retry)", async () => {
  let asked = 0;
  const hang = ((_: string, init: RequestInit) =>
    new Promise((_r, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as typeof fetch;
  await assert.rejects(
    media.readMedia(VIDEO, { kind: "video", timeoutMs: 50, fetch: hang, inPage: async () => (asked++, { error: "x" }) }),
    (e: unknown) => e instanceof media.MediaError && e.refused && /timed out/.test(e.message),
  );
  assert.equal(asked, 0);
});

test("W8 readMedia: the in-page read gets only what the direct read left of the deadline", async () => {
  let left = -1;
  const slowFail = (async () => {
    await new Promise((r) => setTimeout(r, 60));
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  await assert.rejects(
    media.readMedia(VIDEO, {
      kind: "video",
      timeoutMs: 200,
      fetch: slowFail,
      inPage: (async (_u: string, _m: number, t: number) => ((left = t), { error: "x" })) as media.InPageRead,
    }),
  );
  assert.ok(left > 0 && left <= 145, `in-page budget ${left} ms`);
});

test("W8 readMedia: a cancel during the in-page read is honoured", async () => {
  const ctl = new AbortController();
  const net = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  await assert.rejects(
    media.readMedia(VIDEO, { kind: "video", signal: ctl.signal, fetch: net, inPage: async () => (ctl.abort(), { b64: btoa("x"), type: "video/mp4" }) }),
    (e: unknown) => e instanceof media.MediaError && e.message === "Cancelled",
  );
});

// --- N1: a 59.6 s clip reads 1:00, not 0:60.
test("N1 panel: the length is rounded before minutes and seconds are split", () => {
  const src = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
  assert.match(src, /const t = Math\.round\(d \?\? 0\)/);
  assert.match(src, /Math\.floor\(t \/ 60\)/);
});

// --- Narrowing batch (.tmp/verify-saver-video.md: VB, V1, V2, V5, V6, V7, V8). Names start "NB".
const UNCONFIRMED = "Could not confirm the whole video arrived";
const UNSUPPORTED = "Unsupported video encoding";
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const length = (b: Uint8Array) => ({ "content-length": String(b.length) });
// A WebM whose Segment size is "unknown" (all ones): it does not say where it ends.
const WEBM_UNKNOWN = cat(EBML_HEAD, Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), track(), ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40)));
const encodings = (type: number, child: number[]) => ebml([0x6d, 0x80], ebml([0x62, 0x40], ebml([0x50, 0x33], Uint8Array.of(type)), ebml(child)));
const webmWith = (...extra: Uint8Array[]) => cat(EBML_HEAD, ebml([0x18, 0x53, 0x80, 0x67], track(...extra), ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40))));

test("NB VB worker: a cut mp4 whose last box runs 'to the end of the file', with no Content-Length, is refused unsent", async () => {
  const w = await worker(() => file(fixture("short-zero-size-mdat.mp4")));
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, UNCONFIRMED);
  assert.equal(w.posts.length, 0);
});

test("NB VB worker: the whole mp4 with that box is saved when its Content-Length matches the body", async () => {
  const bytes = fixture("zero-size-mdat.mp4");
  const w = await worker(() => file(bytes, length(bytes)));
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, undefined);
  assert.equal(w.posts.length, 1);
});

test("NB VB worker: an unknown-size WebM is refused with no Content-Length and saved with a matching one", async () => {
  const webm = (headers: Record<string, string>) => () => new Response(WEBM_UNKNOWN, { headers: { "content-type": "video/webm", ...headers } });
  const a = await worker(webm({}));
  assert.equal((await a.panel(videoRow("https://cdn.example.com/v/live.webm"))).data[0].error, UNCONFIRMED);
  assert.equal(a.posts.length, 0);
  const b = await worker(webm(length(WEBM_UNKNOWN)));
  assert.equal((await b.panel(videoRow("https://cdn.example.com/v/live.webm"))).data[0].error, undefined);
  assert.equal(b.posts.length, 1);
});

test("NB VB readers: only a body equal to a readable Content-Length, with no encoding showing, counts as whole", async () => {
  const m = media as typeof media & { lengthMatched: (b: Blob) => boolean };
  const answer = (headers: Record<string, string>) => (async () => new Response(MP4, { headers: { "content-type": "video/mp4", ...headers } })) as typeof fetch;
  assert.equal(m.lengthMatched(await media.fetchMedia(VIDEO, { kind: "video", fetch: answer(length(MP4)) })), true);
  assert.equal(m.lengthMatched(await media.fetchMedia(VIDEO, { kind: "video", fetch: answer({}) })), false);
  assert.equal(m.lengthMatched(await media.fetchMedia(VIDEO, { kind: "video", fetch: answer({ ...length(MP4), "content-encoding": "gzip" }) })), false);
  const net = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  const b64 = Buffer.from(MP4).toString("base64");
  const read = (got: object) => media.readMedia(VIDEO, { kind: "video", fetch: net, inPage: async () => got as { b64: string; type: string } });
  assert.equal(m.lengthMatched(await read({ b64, type: "video/mp4", exact: true })), true);
  assert.equal(m.lengthMatched(await read({ b64, type: "video/mp4" })), false);
  const real = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(MP4, { headers: length(MP4) })) as typeof fetch;
    assert.equal(((await scan.fetchInPage(VIDEO, 1e6, 1000, true)) as { exact?: boolean }).exact, true);
    globalThis.fetch = (async () => new Response(MP4)) as typeof fetch;
    assert.equal(((await scan.fetchInPage(VIDEO, 1e6, 1000, true)) as { exact?: boolean }).exact, undefined);
  } finally {
    globalThis.fetch = real;
  }
});

test("NB VB checkVideoFile: a size-0 box or an unknown-size Segment needs a verified length", async () => {
  const { checkVideoFile } = await import("../src/video-file.ts");
  const check = checkVideoFile as (f: Blob, o?: { lengthVerified?: boolean }) => Promise<string>;
  assert.equal(await check(new Blob([fixture("zero-size-mdat.mp4")])), "unconfirmed");
  assert.equal(await check(new Blob([fixture("zero-size-mdat.mp4")]), { lengthVerified: true }), "clear");
  assert.equal(await check(new Blob([WEBM_UNKNOWN])), "unconfirmed");
  assert.equal(await check(new Blob([WEBM_UNKNOWN]), { lengthVerified: true }), "clear");
  // Explicit sizes that tile the file prove its extent without a length.
  assert.equal(await check(new Blob([MP4])), "clear");
  assert.equal(await check(new Blob([WEBM])), "clear");
});

test("NB V2: protection comes from the box structure, not from text in the metadata", async () => {
  const { checkVideoFile } = await import("../src/video-file.ts");
  assert.equal(await checkVideoFile(new Blob([fixture("metadata.mp4")])), "clear", "a clear clip titled 'Existence'");
  assert.equal(await checkVideoFile(new Blob([fixture("enc.mp4")])), "protected", "a cenc-encrypted clip");
  const w = await worker(() => file(fixture("metadata.mp4")));
  assert.equal((await w.panel(videoRow())).data[0].error, undefined);
  assert.equal(w.posts.length, 1);
});

test("NB V2 WebM: ContentEncryption is protected; a compression-only ContentEncodings is an unsupported encoding", async () => {
  const { checkVideoFile } = await import("../src/video-file.ts");
  assert.equal(await checkVideoFile(new Blob([webmWith(encodings(1, [0x50, 0x35]))])), "protected");
  assert.equal(await checkVideoFile(new Blob([webmWith(encodings(0, [0x50, 0x34]))])), "unsupported");
  const w = await worker(() => new Response(webmWith(encodings(0, [0x50, 0x34])), { headers: { "content-type": "video/webm" } }));
  assert.equal((await w.panel(videoRow("https://cdn.example.com/v/c.webm"))).data[0].error, UNSUPPORTED);
  assert.equal(w.posts.length, 0);
});

test("NB V2 WebM: a TrackEntry's children are read only inside its own bytes", async () => {
  const { checkVideoFile } = await import("../src/video-file.ts");
  // The entry ends in 0x6D; the next element starts with 0x80. Read across the boundary, that is ContentEncodings.
  const entry = cat(Uint8Array.of(0xae, 0x84), Uint8Array.of(0xd7, 0x81, 0x01, 0x6d));
  const tracks = cat(Uint8Array.of(0x16, 0x54, 0xae, 0x6b, 0x80 | (entry.length + 3)), entry, Uint8Array.of(0x80, 0x81, 0x00));
  const f = cat(EBML_HEAD, ebml([0x18, 0x53, 0x80, 0x67], tracks, ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40))));
  assert.notEqual(await checkVideoFile(new Blob([f])), "protected");
});

test("NB V5 checkVideoFile: past the box budget the file is not confirmed", async () => {
  const { checkVideoFile } = await import("../src/video-file.ts");
  const check = checkVideoFile as (f: Blob, o?: { lengthVerified?: boolean }) => Promise<string>;
  const many = cat(ftyp, box("moov", box("mvhd", zeros(100))), ...Array.from({ length: 25_000 }, () => box("free")));
  assert.equal(await check(new Blob([many]), { lengthVerified: true }), "unconfirmed");
});

test("NB V5 fetchMedia: the body of a refused partial answer is cancelled", async () => {
  let cancelled = false;
  const body = new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => void (cancelled = true) });
  const partial = (async () => new Response(body, { status: 206, headers: { "content-range": "bytes 0-9/100" } })) as typeof fetch;
  await assert.rejects(media.fetchMedia(VIDEO, { kind: "video", fetch: partial }), (e: unknown) => e instanceof media.MediaError && e.message === INCOMPLETE);
  assert.equal(cancelled, true);
});

test("NB V1 worker: a second clear player that only lists the address as an unused alternate does not refuse the save", async () => {
  const other = new El("video", {}, [new El("source", { src: "https://cdn.example.com/v/other.webm", type: "video/webm" }), new El("source", { src: VIDEO, type: "video/mp4" })]);
  other.props.currentSrc = "https://cdn.example.com/v/other.webm";
  const w = await worker(() => file(MP4), { body: () => new El("body", {}, [mp4(VIDEO), other]) });
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, undefined);
  assert.equal(w.posts.length, 1);
});

test("NB V1 worker: a streamed player whose chosen address is the video still refuses", async () => {
  const live = new El("video", {}, [new El("source", { src: VIDEO, type: "application/x-mpegURL" })]);
  live.props.currentSrc = VIDEO;
  const w = await worker(() => file(MP4), { body: () => new El("body", {}, [mp4(VIDEO), live]) });
  const r = await w.panel(videoRow());
  assert.equal(r.data[0].error, STREAMED);
  assert.equal(w.posts.length, 0);
});

test("NB V8 readMedia: an in-page result that arrives after the deadline is refused", async () => {
  const net = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  const late = async () => (await new Promise((r) => setTimeout(r, 120)), { b64: Buffer.from(MP4).toString("base64"), type: "video/mp4" });
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", timeoutMs: 50, fetch: net, inPage: late }), (e: unknown) => e instanceof media.MediaError && e.refused && /timed out/.test(e.message));
});

test("NB V6/V7 panel (source; the package has no DOM): Save sends one message with the items and the board chosen at click", () => {
  const src = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
  assert.equal(src.match(/type: "save"/g)?.length, 1, "one save message");
  // Capture 2: the message moved into stashItems (the #save click and the gap 3 retry share it).
  const click = src.slice(src.indexOf('id: "save"'), src.indexOf("Pick items to stash"));
  assert.match(click, /run\(async \(\) => \{\s*const items: Candidate\[\] = scan!\.items\.filter\(\(c\) => picked\.has\(rowKey\(c\)\)\);\s*picked\.clear\(\);\s*await stashItems\(items\);/);
  const save = src.slice(src.indexOf("async function stashItems"), src.indexOf("const bad = out.filter"));
  assert.doesNotMatch(save, /for \(/, "no loop of messages");
  // Live fix 2: the stale-scan check is awaited before the message, so the board is read first, at the click.
  const before = save.slice(0, save.indexOf("await"));
  assert.match(before, /const chosen = boardId;/, "the board is the one shown at click, read before any await");
  assert.match(save, /type: "save", tabId: s\.tabId, windowId: s\.windowId, documentId: s\.documentId, items, pageUrl: s\.pageUrl, pageTitle: s\.pageTitle, boardId: chosen \?\? undefined/);
  for (const f of ["../src/panel/panel.ts", "../src/scan.ts", "../src/sw.ts"]) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), "utf8"), /saveId/, `${f}: no retained save id`);
});

test("NB image: an ordinary image save (200, no Content-Length) still posts", async () => {
  const png = cat(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), zeros(64));
  const w = await worker(() => new Response(png, { headers: { "content-type": "image/png" } }));
  const r = await w.panel({ url: "https://cdn.example.com/i/a.png", kind: "image", w: 200, h: 200, alt: "" });
  assert.equal(r.data[0].error, undefined);
  assert.equal(w.posts.length, 1);
  assert.equal(w.scripts.length, 0, "no page check and no in-page read for an image");
  assert.equal(w.probes.length, 1, "live fix 2: one no-op liveness probe of the scanned document");
});
