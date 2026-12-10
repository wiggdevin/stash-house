// Saving video files (fix/saver-video-w2). On 60fps.design the Saver offered nothing: scan, hover and the context
// menu were image-only. These tests cover the scan (run as Chrome runs it: rebuilt from its source text), the hover
// resolver under a media-chrome overlay, the hover message guard, the context menu entry and the video size cap.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as hoverLogic from "../src/hover-logic.ts";
import * as media from "../src/media.ts";
import * as scan from "../src/scan.ts";

const sw = readFileSync(new URL("../src/sw.ts", import.meta.url), "utf8");
const panel = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const BASE = "https://60fps.example/";

// --- A small structural DOM: enough for scanPage and the hover resolver (no jsdom in this package).
type Attrs = Record<string, string>;
class El {
  tagName: string;
  parentElement: El | null = null;
  children: El[] = [];
  shadowRoot: Root | null = null;
  attrs: Attrs;
  props: Record<string, unknown> = {};
  rect = { left: 0, top: 0, width: 0, height: 0 };
  constructor(tag: string, attrs: Attrs = {}, kids: El[] = []) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    for (const k of kids) this.append(k);
  }
  append(k: El) {
    k.parentElement = this;
    this.children.push(k);
    return this;
  }
  getAttribute(n: string) {
    return this.attrs[n] ?? null;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  querySelectorAll(sel: string): El[] {
    const out: El[] = [];
    const walk = (n: El) => {
      for (const c of n.children) {
        if (sel === "*" || c.tagName === sel.toUpperCase()) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  get src() {
    return abs(this.attrs.src);
  }
  get type() {
    return this.attrs.type ?? "";
  }
  get poster() {
    return abs(this.attrs.poster);
  }
  get currentSrc() {
    return (this.props.currentSrc as string | undefined) ?? "";
  }
  get videoWidth() {
    return (this.props.videoWidth as number | undefined) ?? 0;
  }
  get videoHeight() {
    return (this.props.videoHeight as number | undefined) ?? 0;
  }
  get duration() {
    return (this.props.duration as number | undefined) ?? NaN;
  }
  get mediaKeys() {
    return (this.props.mediaKeys as unknown) ?? null;
  }
  get srcObject() {
    return (this.props.srcObject as unknown) ?? null;
  }
}
class Root extends El {}
const abs = (v: string | undefined) => (v === undefined ? "" : new URL(v, BASE).href);
const sized = (e: El, w: number, h: number) => ((e.rect = { left: 0, top: 0, width: w, height: h }), e);

/** The 60fps.design markup (fetched 2026-12-09): media-chrome, preload="none", mp4 in a <source>, a gumlet poster. */
function clip(n: number) {
  const video = sized(
    new El("video", { slot: "media", crossorigin: "anonymous", playsinline: "", preload: "none", poster: `https://video.gumlet.io/a${n}/b${n}/thumbnail-1-0.png?width=800` }, [
      new El("source", { src: `https://video.gumlet.io/a${n}/b${n}/main.mp4`, type: "video/mp4" }),
    ]),
    400,
    300,
  );
  const button = new El("media-play-button");
  const bar = new El("media-control-bar", {}, [button]);
  const controller = new El("media-controller", {}, [video, bar]);
  return { video, button, bar, controller };
}

/** Run scanPage the way Chrome does: from its source text, with only page globals (no module scope). */
function runScan(body: El, extra: { images?: El[] } = {}) {
  const html = new El("html", {}, [body]);
  const document = {
    title: "60fps",
    images: extra.images ?? [],
    querySelectorAll: (s: string) => html.querySelectorAll(s),
    querySelector: () => null,
    documentElement: html,
    baseURI: BASE,
  };
  const fn = new Function("document", "location", `return (${scan.scanPage.toString()})();`);
  return fn(document, { href: BASE }) as scan.ScanResult;
}

test("scan: a <video preload=none><source mp4> inside media-chrome is a video candidate with its poster", () => {
  const { controller } = clip(1);
  const r = runScan(new El("body", {}, [controller]));
  assert.equal(r.items.length, 1);
  const c = r.items[0]!;
  assert.equal(c.kind, "video");
  assert.equal(c.url, "https://video.gumlet.io/a1/b1/main.mp4");
  assert.equal(c.poster, "https://video.gumlet.io/a1/b1/thumbnail-1-0.png?width=800");
  assert.equal(c.blocked, undefined);
  assert.equal(c.w, 0, "preload=none: the file's size is not known yet, so none is claimed");
});

test("scan: blob: (MediaSource) and HLS/DASH videos are listed as not saveable, with the reason", () => {
  const blob = sized(new El("video", {}), 640, 360);
  blob.props.currentSrc = "blob:https://60fps.example/1f0c";
  const hls = sized(new El("video", {}, [new El("source", { src: "https://cdn.example.com/x/master.m3u8", type: "application/x-mpegURL" })]), 640, 360);
  const r = runScan(new El("body", {}, [blob, hls]));
  assert.equal(r.items.length, 2);
  for (const c of r.items) {
    assert.equal(c.kind, "video");
    assert.equal(c.blocked, "Streamed video: cannot be stashed yet");
  }
});

test("scan: videos inside open shadow roots are found; a webm src and a known duration are carried", () => {
  const host = new El("x-player");
  const inner = sized(new El("video", { src: "https://cdn.example.com/v/clip.webm" }), 320, 240);
  inner.props.duration = 12.4;
  inner.props.videoWidth = 1280;
  inner.props.videoHeight = 720;
  host.shadowRoot = new Root("#shadow", {}, [inner]);
  const r = runScan(new El("body", {}, [host]));
  assert.deepEqual(
    r.items.map((c) => [c.kind, c.url, c.w, c.h, c.duration]),
    [["video", "https://cdn.example.com/v/clip.webm", 1280, 720, 12.4]],
  );
});

test("scan: 60 slots, and many images do not starve the videos (at least 30 kept for video)", () => {
  const images = Array.from({ length: 80 }, (_, i) => ({ naturalWidth: 400, naturalHeight: 400, width: 400, height: 400, currentSrc: `https://cdn.example.com/i${i}.jpg`, src: "", alt: "" })) as unknown as El[];
  const r = runScan(new El("body", {}, Array.from({ length: 50 }, (_, i) => clip(i).controller)), { images });
  assert.equal(r.items.length, 60);
  assert.equal(r.items.filter((c) => c.kind === "video").length, 30);
  assert.equal(r.items.filter((c) => c.kind === "image").length, 30);
  const few = runScan(new El("body", {}, [clip(1).controller]), { images });
  assert.equal(few.items.filter((c) => c.kind === "image").length, 59, "unused video slots go to images");
});

test("hover: the video under a media-chrome overlay is found (by its player container)", () => {
  const { video, button, controller } = clip(2);
  const ok = () => true;
  new El("body", {}, [controller]);
  assert.equal(hoverLogic.videoUnder(video, ok), video, "the video itself");
  assert.equal(hoverLogic.videoUnder(button, ok), video, "a control on top: its player holds exactly one video");
  const two = new El("div", {}, [clip(3).controller, clip(4).controller]);
  assert.equal(hoverLogic.videoUnder(two, ok), null, "a container with two videos names neither");
  assert.equal(hoverLogic.videoUnder(button, () => false), null, "a streamed video gets no button");
});

test("hover: the video address is chosen like the scan does (source mp4 under preload=none; blob refused)", () => {
  const facts = (v: El) => ({ currentSrc: v.currentSrc, src: v.src, sources: v.querySelectorAll("source").map((s) => ({ src: s.src, type: s.type })), drm: false, stream: false });
  assert.deepEqual(hoverLogic.videoSource(facts(clip(5).video)), { url: "https://video.gumlet.io/a5/b5/main.mp4" });
  const blob = new El("video");
  blob.props.currentSrc = "blob:https://x.example/1";
  assert.deepEqual(hoverLogic.videoSource(facts(blob)), { blocked: "Streamed video: cannot be stashed yet" });
  assert.deepEqual(hoverLogic.videoSource({ ...facts(clip(6).video), drm: true }), { blocked: "Protected video: cannot be stashed" });
  assert.equal(hoverLogic.videoSource(facts(new El("video", {}, [new El("source", { src: "https://x.example/a.ogv", type: "video/ogg" })]))), null);
});

test("asHoverSave: video is accepted; other kinds and non-http addresses are still refused", () => {
  const v = hoverLogic.asHoverSave({ type: "hover-save", url: "https://video.gumlet.io/a/b/main.mp4", kind: "video", alt: "", w: 1280, h: 720 });
  assert.equal(v?.kind, "video");
  assert.deepEqual(Object.keys(v!).sort(), ["alt", "h", "kind", "type", "url", "w"]);
  assert.equal(hoverLogic.asHoverSave({ type: "hover-save", url: "https://a.example/a.png", kind: "link" }), null);
  assert.equal(hoverLogic.asHoverSave({ type: "hover-save", url: "https://a.example/a.png", kind: "page" }), null);
  assert.equal(hoverLogic.asHoverSave({ type: "hover-save", url: "blob:https://a.example/1", kind: "video" }), null);
  assert.equal(hoverLogic.asHoverSave({ type: "hover-save", url: "https://a.example/" + "a".repeat(3000), kind: "video" }), null);
  assert.equal(hoverLogic.asHoverSave({ type: "hover-save", url: "https://a.example/a.png" })?.kind, "image", "no kind: an image, as before");
});

test("context menu: 'Save video to Stash House' on videos, from info.srcUrl; the two old entries stay", () => {
  assert.match(sw, /id: "save-video", title: "Stash video to Stash House", contexts: \["video"\]/);
  assert.match(sw, /id: "save-image", title: "Stash image to Stash House", contexts: \["image"\]/);
  assert.match(sw, /id: "save-link", title: "Stash page to Stash House", contexts: \["page", "link"\]/);
  assert.match(sw, /info\.menuItemId === "save-video"[\s\S]{0,120}info\.srcUrl[\s\S]{0,200}kind: "video"/);
  assert.match(sw, /handleContent[\s\S]*kind: save\.kind/, "a hover save keeps its kind");
  assert.match(manifest.description, /images, videos and pages/);
});

test("an over-cap video is refused whole: no partial body, no in-page fallback, no save", async () => {
  assert.equal(media.VIDEO_MAX_BYTES, 100 * 1024 * 1024, "100 MB: under the server's 200 MB, and the worker's media memory ceiling (review W7)");
  assert.equal(media.mediaMaxFor("image"), media.MEDIA_MAX_BYTES);
  assert.equal(media.mediaMaxFor("video"), media.VIDEO_MAX_BYTES);
  let inPage = 0;
  const declared = (async () => new Response(new Uint8Array(8), { headers: { "content-length": String(media.VIDEO_MAX_BYTES + 1), "content-type": "video/mp4" } })) as typeof fetch;
  await assert.rejects(
    media.readMedia("https://video.example/big.mp4", { kind: "video", fetch: declared, inPage: async () => (inPage++, { error: "x" }) }),
    (e: unknown) => e instanceof media.MediaError && e.refused && /Video is larger than 100 MB/.test(e.message),
  );
  // A body that streams past the cap is cut at the first chunk over it.
  const chunk = new Uint8Array(1024);
  let sent = 0;
  const streaming = (async () =>
    new Response(new ReadableStream({ pull: (c) => void (sent++ < 100 ? c.enqueue(chunk) : c.close()) }), { headers: { "content-type": "video/mp4" } })) as typeof fetch;
  await assert.rejects(media.readMedia("https://video.example/s.mp4", { kind: "video", max: 4096, fetch: streaming, inPage: async () => (inPage++, { error: "x" }) }), /Video is larger than/);
  assert.ok(sent < 10, `stopped early (${sent} chunks pulled)`);
  assert.equal(inPage, 0, "a size refusal is final: the page is never asked");
});

test("the in-page (base64) fallback is capped at 25 MB, also for a video", async () => {
  assert.equal(media.IN_PAGE_MAX_BYTES, 25 * 1024 * 1024);
  const cors = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  const asked: number[] = [];
  await assert.rejects(
    media.readMedia("https://video.example/v.mp4", { kind: "video", fetch: cors, inPage: async (_u, max) => (asked.push(max), { error: "too large" }) }),
    /Video is larger than 25 MB/,
  );
  assert.deepEqual(asked, [media.IN_PAGE_MAX_BYTES]);
  const ok = await media.readMedia("https://video.example/v.mp4", { kind: "video", fetch: cors, inPage: async () => ({ b64: Buffer.from("abc").toString("base64"), type: "video/mp4" }) });
  assert.equal(ok.size, 3);
  assert.equal(ok.type, "video/mp4");
});

test("panel: video rows reuse the cell, show the poster thumbnail and a Video mark; streamed videos are disabled with the reason", () => {
  assert.match(panel, /c\.blocked/);
  assert.match(panel, /url: c\.poster/, "a video's thumbnail is its poster, through the worker");
  assert.match(panel, /className: "mark"/);
  assert.match(panel, /"Video"/);
});

test("scan and hover name the same file (scanPage holds a copy of videoSource: it cannot import)", () => {
  const mk = (attrs: Attrs, sources: Attrs[], props: Record<string, unknown> = {}) => {
    const v = sized(new El("video", attrs, sources.map((a) => new El("source", a))), 400, 300);
    v.props = props;
    return v;
  };
  const cases = [
    mk({}, [{ src: "https://c.example/a/main.mp4", type: "video/mp4" }]),
    mk({}, [{ src: "https://c.example/a.webm" }]),
    mk({}, [{ src: "https://c.example/a.mov", type: "video/quicktime" }]),
    mk({ src: "https://c.example/b.mp4" }, [], { currentSrc: "https://c.example/b.mp4" }),
    mk({}, [{ src: "https://c.example/live.m3u8" }]),
    mk({}, [{ src: "https://c.example/d.mpd", type: "application/dash+xml" }]),
    mk({}, [], { currentSrc: "blob:https://c.example/9" }),
    mk({}, [{ src: "https://c.example/x.ogv", type: "video/ogg" }]),
    mk({}, [{ src: "https://c.example/a.mp4", type: "video/mp4" }], { mediaKeys: {} }),
  ];
  for (const v of cases) {
    const want = hoverLogic.videoSource({ currentSrc: v.currentSrc, src: v.src, sources: v.querySelectorAll("source").map((s) => ({ src: s.src, type: s.type })), drm: !!v.mediaKeys, stream: !!v.srcObject });
    const got = runScan(new El("body", {}, [v])).items[0];
    const asScan = got ? (got.blocked ? { blocked: got.blocked } : { url: got.url }) : null;
    assert.deepEqual(asScan, want, JSON.stringify(v.attrs) + JSON.stringify(v.children.map((c) => c.attrs)));
  }
});
