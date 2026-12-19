import assert from "node:assert/strict";
import { test } from "node:test";
import * as hoverLogic from "../src/hover-logic.ts";
import * as media from "../src/media.ts";
import * as scan from "../src/scan.ts";
import { checkVideoFile } from "../src/video-file.ts";
import { b64, DomEl, fixture, inPage, LOOP, PAGE, paired, PNG, sized, src, tick, withFetch, worker } from "./helpers.ts";

const VIDEO = "https://cdn.example.com/v/main.mp4";
const PROTECTED = "Protected video: cannot be stashed";
const STREAMED = "Streamed video: cannot be stashed yet";
const INCOMPLETE = "Video download was incomplete";
const UNCONFIRMED = "Could not confirm the whole video arrived";
const UNSUPPORTED = "Unsupported video encoding";

// --- Byte-level MP4 & WebM builders ---
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const box = (type: string, ...body: Uint8Array[]) => {
  const b = cat(...body), h = new Uint8Array(8);
  new DataView(h.buffer).setUint32(0, 8 + b.length);
  h.set(ascii(type), 4);
  return cat(h, b);
};
const zeros = (n: number) => new Uint8Array(n);
const ftyp = box("ftyp", ascii("isom"), zeros(4), ascii("isomavc1"));
const trak = (entry: Uint8Array) => box("trak", box("mdia", box("minf", box("stbl", box("stsd", zeros(4), Uint8Array.of(0, 0, 0, 1), entry)))));
const MP4 = cat(ftyp, box("moov", box("mvhd", zeros(100)), trak(box("avc1", zeros(16)))), box("mdat", zeros(2000)));
const MP4_ENC = cat(ftyp, box("moov", box("mvhd", zeros(100)), trak(box("encv", zeros(16), box("sinf", zeros(8))))), box("mdat", zeros(2000)));
const ebml = (id: number[], ...body: Uint8Array[]) => { const b = cat(...body); assert.ok(b.length < 127); return cat(Uint8Array.from(id), Uint8Array.of(0x80 | b.length), b); };
const EBML_HEAD = ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], ascii("webm")));
const track = (...extra: Uint8Array[]) => ebml([0x16, 0x54, 0xae, 0x6b], ebml([0xae], ebml([0xd7], Uint8Array.of(1)), ...extra));
const webmWith = (...extra: Uint8Array[]) => cat(EBML_HEAD, ebml([0x18, 0x53, 0x80, 0x67], track(...extra), ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40))));
const WEBM = webmWith();
const encodings = (type: number, child: number[]) => ebml([0x6d, 0x80], ebml([0x62, 0x40], ebml([0x50, 0x33], Uint8Array.of(type)), ebml(child)));
const WEBM_ENC = webmWith(encodings(1, [0x50, 0x35]));
const WEBM_UNKNOWN = cat(EBML_HEAD, Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), track(), ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40)));
const mp4Res = (bytes: Uint8Array, headers: Record<string, string> = {}, status = 200) => new Response(bytes, { status, headers: { "content-type": "video/mp4", ...headers } });
const lenHdr = (b: Uint8Array) => ({ "content-length": String(b.length) });
const videoRow = (url = VIDEO): scan.Candidate => ({ url, kind: "video", w: 0, h: 0, alt: "" });

const clip = (n: number) => {
  const video = sized(new DomEl("video", { preload: "none", poster: `https://video.gumlet.io/a${n}/b${n}/thumbnail.png` }, [new DomEl("source", { src: `https://video.gumlet.io/a${n}/b${n}/main.mp4`, type: "video/mp4" })]), 400, 300);
  const button = new DomEl("media-play-button"), bar = new DomEl("media-control-bar", {}, [button]);
  return { video, button, bar, controller: new DomEl("media-controller", {}, [video, bar]) };
};
const mp4El = (u: string) => sized(new DomEl("video", {}, [new DomEl("source", { src: u, type: "video/mp4" })]), 400, 300);

// --- Video scanning, videoSource, videoUnder, asHoverSave ---
test("video scan: preload=none, blob/HLS blocked, shadow roots, slot reservation, base href, root budget, and hover parity", () => {
  const r1 = inPage(scan.scanPage, new DomEl("body", {}, [clip(1).controller]));
  assert.equal(r1.items.length, 1);
  assert.deepEqual([r1.items[0]!.kind, r1.items[0]!.url, r1.items[0]!.poster, r1.items[0]!.w], ["video", "https://video.gumlet.io/a1/b1/main.mp4", "https://video.gumlet.io/a1/b1/thumbnail.png", 0]);

  const blob = sized(new DomEl("video"), 640, 360); blob.props.currentSrc = "blob:https://60fps.example/1f0c";
  const hls = sized(new DomEl("video", {}, [new DomEl("source", { src: "https://cdn.example.com/x/master.m3u8", type: "application/x-mpegURL" })]), 640, 360);
  const r2 = inPage(scan.scanPage, new DomEl("body", {}, [blob, hls]));
  assert.deepEqual(r2.items.map((c) => c.blocked), [STREAMED, STREAMED]);

  const host = new DomEl("x-player"), inner = sized(new DomEl("video", { src: "https://cdn.example.com/v/clip.webm" }), 320, 240);
  Object.assign(inner.props, { duration: 12.4, videoWidth: 1280, videoHeight: 720 });
  host.shadowRoot = new DomEl("#shadow", {}, [inner]);
  assert.deepEqual(inPage(scan.scanPage, new DomEl("body", {}, [host])).items.map((c) => [c.kind, c.url, c.w, c.h, c.duration]), [["video", "https://cdn.example.com/v/clip.webm", 1280, 720, 12.4]]);

  const images = Array.from({ length: 80 }, (_, i) => ({ naturalWidth: 400, naturalHeight: 400, width: 400, height: 400, currentSrc: `https://cdn.example.com/i${i}.jpg`, src: "", alt: "" }));
  const rCap = inPage(scan.scanPage, new DomEl("body", {}, Array.from({ length: 50 }, (_, i) => clip(i).controller)), [], { images });
  assert.deepEqual([rCap.items.length, rCap.items.filter((c) => c.kind === "video").length, rCap.items.filter((c) => c.kind === "image").length], [60, 30, 30]);
  assert.equal(inPage(scan.scanPage, new DomEl("body", {}, [clip(1).controller]), [], { images }).items.filter((c) => c.kind === "image").length, 59);

  // Relative source under <base>, 500 shadow root budget, og:image collision, blocked videos do not starve saveable
  assert.deepEqual(inPage(scan.scanPage, new DomEl("body", {}, [mp4El("clips/a.mp4")]), [], { base: "https://media.example.org/assets/" }).items.map((c) => c.url), ["https://media.example.org/assets/clips/a.mp4"]);
  const hosts = Array.from({ length: 600 }, () => { const h = new DomEl("x-card"); h.shadowRoot = new DomEl("#shadow"); return h; });
  inPage(scan.scanPage, new DomEl("body", {}, hosts));
  assert.ok(hosts.filter((h) => h.shadowRoot!.queried > 0).length <= 500);
  assert.ok(inPage(scan.scanPage, new DomEl("body", {}, [mp4El(VIDEO)]), [], { og: VIDEO }).items.some((c) => c.kind === "video" && c.url === VIDEO));
  const streamed70 = Array.from({ length: 70 }, (_, i) => { const v = sized(new DomEl("video"), 400, 300); v.props.currentSrc = `blob:https://page.example/${i}`; return v; });
  const rMix = inPage(scan.scanPage, new DomEl("body", {}, [...streamed70, mp4El(VIDEO)]));
  assert.ok(rMix.items.some((c) => c.url === VIDEO && !c.blocked) && rMix.items.length <= 60);

  // scanPage vs hoverLogic.videoSource parity
  const mk = (attrs: Record<string, string>, sources: Record<string, string>[], props: Record<string, unknown> = {}) => {
    const v = sized(new DomEl("video", attrs, sources.map((a) => new DomEl("source", a))), 400, 300);
    v.props = props; return v;
  };
  for (const v of [
    mk({}, [{ src: "https://c.example/a/main.mp4", type: "video/mp4" }]), mk({}, [{ src: "https://c.example/a.webm" }]),
    mk({}, [{ src: "https://c.example/a.mov", type: "video/quicktime" }]), mk({ src: "https://c.example/b.mp4" }, [], { currentSrc: "https://c.example/b.mp4" }),
    mk({}, [{ src: "https://c.example/live.m3u8" }]), mk({}, [{ src: "https://c.example/d.mpd", type: "application/dash+xml" }]),
    mk({}, [], { currentSrc: "blob:https://c.example/9" }), mk({}, [{ src: "https://c.example/x.ogv", type: "video/ogg" }]),
    mk({}, [{ src: "https://c.example/a.mp4", type: "video/mp4" }], { mediaKeys: {} }),
  ]) {
    const want = hoverLogic.videoSource({ currentSrc: v.currentSrc, src: v.src, sources: v.querySelectorAll("source").map((s) => ({ src: s.src, type: s.type })), drm: !!v.mediaKeys, stream: !!v.srcObject });
    const got = inPage(scan.scanPage, new DomEl("body", {}, [v])).items[0];
    assert.deepEqual(got ? (got.blocked ? { blocked: got.blocked } : { url: got.url }) : null, want);
  }
});

test("video hover: videoUnder (controls, shadow root, body stop), videoSource edge cases, and asHoverSave", () => {
  const { video, button, controller } = clip(2);
  new DomEl("body", {}, [controller]);
  assert.equal(hoverLogic.videoUnder(video, () => true), video);
  assert.equal(hoverLogic.videoUnder(button, () => true), video);
  assert.equal(hoverLogic.videoUnder(button, () => false), null);
  assert.equal(hoverLogic.videoUnder(new DomEl("div", {}, [clip(3).controller, clip(4).controller]), () => true), null);

  const pText = new DomEl("p");
  new DomEl("body", {}, [new DomEl("div", {}, [pText]), new DomEl("section", {}, [new DomEl("video")])]);
  assert.equal(hoverLogic.videoUnder(pText, () => true), null);

  const shadowBtn = new DomEl("media-play-button"), bar = new DomEl("media-control-bar"), sv = new DomEl("video");
  const shadow = { host: bar, querySelectorAll: (s: string) => (s === "video" ? [] : [shadowBtn]) };
  bar.shadowRoot = shadow as any; shadowBtn.parentElement = null; shadowBtn.parentNode = shadow;
  new DomEl("body", {}, [new DomEl("media-controller", {}, [sv, bar])]);
  assert.equal(hoverLogic.videoUnder(shadowBtn, () => true), sv);
  assert.equal(hoverLogic.videoUnder(shadowBtn, () => false), null);

  assert.deepEqual(hoverLogic.videoSource({ currentSrc: "https://c.example/master", src: "", sources: [{ src: "https://c.example/master", type: "application/x-mpegURL" }], drm: false, stream: false }), { blocked: STREAMED });
  assert.deepEqual(hoverLogic.videoSource({ currentSrc: "", src: "", sources: [{ src: "blob:https://p.example/1", type: "" }], drm: false, stream: false }), { blocked: STREAMED });
  assert.deepEqual(hoverLogic.videoSource({ currentSrc: "", src: "", sources: [{ src: VIDEO, type: "video/mp4" }], drm: true, stream: false }), { blocked: PROTECTED });

  assert.equal(hoverLogic.asHoverSave({ type: "hover-save", url: VIDEO, kind: "video", alt: "", w: 1280, h: 720 })?.kind, "video");
  assert.equal(hoverLogic.asHoverSave({ type: "hover-save", url: "https://a.example/a.png" })?.kind, "image");
  for (const bad of [{ url: "https://a.example/a.png", kind: "link" }, { url: "https://a.example/a.png", kind: "page" }, { url: "blob:https://a.example/1", kind: "video" }, { url: "https://a.example/" + "a".repeat(3000), kind: "video" }]) {
    assert.equal(hoverLogic.asHoverSave({ type: "hover-save", ...bad }), null);
  }
});

// --- checkVideoFile & media/readMedia video rules ---
test("video-file: MP4/WebM/fixtures, size-0/unknown-size lengthVerified, compression vs encryption, TrackEntry bounds, box budget", async () => {
  assert.equal(await checkVideoFile(new Blob([MP4])), "clear");
  assert.equal(await checkVideoFile(new Blob([MP4_ENC])), "protected");
  assert.equal(await checkVideoFile(new Blob([MP4.subarray(0, MP4.length - 100)])), "incomplete");
  assert.equal(await checkVideoFile(new Blob([WEBM])), "clear");
  assert.equal(await checkVideoFile(new Blob([WEBM_ENC])), "protected");
  assert.equal(await checkVideoFile(new Blob([WEBM.subarray(0, WEBM.length - 10)])), "incomplete");
  assert.equal(await checkVideoFile(new Blob([ascii("not a video")])), "unknown");
  assert.equal(await checkVideoFile(new Blob([fixture("metadata.mp4")])), "clear");
  assert.equal(await checkVideoFile(new Blob([fixture("enc.mp4")])), "protected");
  assert.equal(await checkVideoFile(new Blob([fixture("zero-size-mdat.mp4")])), "unconfirmed");
  assert.equal(await checkVideoFile(new Blob([fixture("zero-size-mdat.mp4")]), { lengthVerified: true }), "clear");
  assert.equal(await checkVideoFile(new Blob([WEBM_UNKNOWN])), "unconfirmed");
  assert.equal(await checkVideoFile(new Blob([WEBM_UNKNOWN]), { lengthVerified: true }), "clear");
  assert.equal(await checkVideoFile(new Blob([webmWith(encodings(0, [0x50, 0x34]))])), "unsupported");
  // TrackEntry boundary: 0x6d at end of entry followed by 0x80 sibling must not parse as ContentEncodings
  const entry = cat(Uint8Array.of(0xae, 0x84), Uint8Array.of(0xd7, 0x81, 0x01, 0x6d));
  const tracks = cat(Uint8Array.of(0x16, 0x54, 0xae, 0x6b, 0x80 | (entry.length + 3)), entry, Uint8Array.of(0x80, 0x81, 0x00));
  assert.notEqual(await checkVideoFile(new Blob([cat(EBML_HEAD, ebml([0x18, 0x53, 0x80, 0x67], tracks, ebml([0x1f, 0x43, 0xb6, 0x75], zeros(40))))])), "protected");
  const many = cat(ftyp, box("moov", box("mvhd", zeros(100))), ...Array.from({ length: 25_000 }, () => box("free")));
  assert.equal(await checkVideoFile(new Blob([many]), { lengthVerified: true }), "unconfirmed");
});

test("video media/readMedia: 100MB/25MB caps, 206/short/cancel, lengthMatched, and shared deadline", async () => {
  assert.deepEqual([media.mediaMaxFor("image"), media.mediaMaxFor("video"), media.IN_PAGE_MAX_BYTES], [media.MEDIA_MAX_BYTES, 100 * 1024 * 1024, 25 * 1024 * 1024]);
  let inPageCalls = 0;
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", fetch: (async () => new Response(new Uint8Array(8), { headers: { "content-length": String(media.VIDEO_MAX_BYTES + 1) } })) as typeof fetch, inPage: async () => (inPageCalls++, { error: "x" }) }), /Video is larger than 100 MB/);
  let sent = 0;
  const streaming = (async () => new Response(new ReadableStream({ pull: (c) => void (sent++ < 100 ? c.enqueue(new Uint8Array(1024)) : c.close()) }))) as typeof fetch;
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", max: 4096, fetch: streaming, inPage: async () => (inPageCalls++, { error: "x" }) }), /Video is larger than/);
  assert.ok(sent < 10 && inPageCalls === 0);

  const cors = (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch;
  const asked: number[] = [];
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", fetch: cors, inPage: async (_u, max) => (asked.push(max), { error: "too large" }) }), /Video is larger than 25 MB/);
  assert.deepEqual(asked, [media.IN_PAGE_MAX_BYTES]);
  assert.equal((await media.readMedia(VIDEO, { kind: "video", fetch: cors, inPage: async () => ({ b64: b64(ascii("abc")), type: "video/mp4" }) })).size, 3);

  // B2 scope & lengthMatched & body cancel on 206
  const short = (type: string, extra: Record<string, string> = {}) => (async () => new Response(MP4, { headers: { "content-type": type, "content-length": String(MP4.length + 999), ...extra } })) as typeof fetch;
  assert.equal((await media.fetchMedia(VIDEO, { kind: "image", fetch: short("image/png") })).size, MP4.length);
  assert.equal((await media.fetchMedia(VIDEO, { kind: "video", fetch: short("video/mp4", { "content-encoding": "gzip" }) })).size, MP4.length);
  await assert.rejects(media.fetchMedia(VIDEO, { kind: "video", fetch: short("video/mp4") }), (e: unknown) => e instanceof media.MediaError && e.message === INCOMPLETE);
  let cancelled = false;
  await assert.rejects(media.fetchMedia(VIDEO, { kind: "video", fetch: (async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => void (cancelled = true) }), { status: 206, headers: { "content-range": "bytes 0-9/100" } })) as typeof fetch }), (e: unknown) => e instanceof media.MediaError && e.message === INCOMPLETE);
  assert.equal(cancelled, true);

  const ans = (hdr: Record<string, string>) => (async () => new Response(MP4, { headers: { "content-type": "video/mp4", ...hdr } })) as typeof fetch;
  assert.equal(media.lengthMatched(await media.fetchMedia(VIDEO, { kind: "video", fetch: ans(lenHdr(MP4)) })), true);
  assert.equal(media.lengthMatched(await media.fetchMedia(VIDEO, { kind: "video", fetch: ans({}) })), false);
  assert.equal(media.lengthMatched(await media.fetchMedia(VIDEO, { kind: "video", fetch: ans({ ...lenHdr(MP4), "content-encoding": "gzip" }) })), false);
  assert.equal(media.lengthMatched(await media.readMedia(VIDEO, { kind: "video", fetch: cors, inPage: async () => ({ b64: b64(MP4), type: "video/mp4", exact: true }) })), true);
  assert.equal(media.lengthMatched(await media.readMedia(VIDEO, { kind: "video", fetch: cors, inPage: async () => ({ b64: b64(MP4), type: "video/mp4" }) })), false);

  await withFetch(() => new Response(MP4, { status: 206, headers: { "content-range": "bytes 0-9/100" } }), async () => assert.deepEqual(await scan.fetchInPage(VIDEO, 1e6, 1000), { error: "partial" }));
  await withFetch(() => new Response(MP4, { headers: { "content-length": String(MP4.length * 2) } }), async () => assert.deepEqual(await scan.fetchInPage(VIDEO, 1e6, 1000, true), { error: "partial" }));
  await withFetch(() => new Response(MP4, { headers: lenHdr(MP4) }), async () => assert.equal(((await scan.fetchInPage(VIDEO, 1e6, 1000, true)) as { exact?: boolean }).exact, true));
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", fetch: cors, inPage: async () => ({ error: "partial" }) }), (e: unknown) => e instanceof media.MediaError && e.refused && e.message === INCOMPLETE);

  // W8 deadline + cancel
  let askedT = 0, left = -1;
  const hang = ((_: string, i: RequestInit) => new Promise((_r, rej) => i.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))))) as typeof fetch;
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", timeoutMs: 50, fetch: hang, inPage: async () => (askedT++, { error: "x" }) }), /timed out/);
  assert.equal(askedT, 0);
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", timeoutMs: 200, fetch: (async () => (await tick(60), Promise.reject(new TypeError("Failed to fetch")))) as typeof fetch, inPage: async (_u, _m, t) => ((left = t), { error: "x" }) }));
  assert.ok(left > 0 && left <= 145);
  const ctl = new AbortController();
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", signal: ctl.signal, fetch: cors, inPage: async () => (ctl.abort(), { b64: btoa("x"), type: "video/mp4" }) }), /Cancelled/);
  await assert.rejects(media.readMedia(VIDEO, { kind: "video", timeoutMs: 50, fetch: cors, inPage: async () => (await tick(100), { b64: b64(MP4), type: "video/mp4" }) }), /timed out/);
});

// --- Bundled worker video saves (menu, panel, hover, serialization, container verdicts) ---
async function videoWorker(pageRes: (u: string) => Promise<Response> | Response, check?: { body?: () => DomEl; items?: (u: string) => scan.Candidate[] }) {
  return worker({
    store: paired(LOOP, { defaultBoardId: "b1", defaultBoardTitle: "Board", hover: true }),
    perms: ["https://*/*"],
    page: pageRes,
    inject: {
      scanPage: (args) => {
        const u = String(args[0]);
        if (check?.body) return inPage(scan.scanPage, check.body(), args);
        return { pageUrl: PAGE, pageTitle: "", items: check?.items ? check.items(u) : [videoRow(u)] };
      },
    },
  });
}

test("worker video: menu/panel/hover checks, container verdicts, unused alternate, one-at-a-time concurrency, and image control", async () => {
  const savePanel = (w: Awaited<ReturnType<typeof worker>>, c: scan.Candidate) => w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: [c], pageUrl: PAGE, pageTitle: "P", boardId: "b1" });
  const saveHover = (w: Awaited<ReturnType<typeof worker>>, url: string) => w.content({ type: "hover-save", destination: { id: "b1", title: "Board" }, url, kind: "video", w: 0, h: 0, alt: "" }, PAGE);

  const wEnc = await videoWorker(() => mp4Res(MP4_ENC));
  assert.equal(await wEnc.menu({ menuItemId: "save-video", srcUrl: VIDEO }), "failed");
  assert.ok(wEnc.posts.length === 0 && wEnc.titles.some((t) => t.includes(PROTECTED)));

  const wProt = await videoWorker(() => mp4Res(MP4), { items: () => [{ ...videoRow(""), blocked: PROTECTED }] });
  assert.equal((await savePanel(wProt, videoRow())).data[0].error, PROTECTED);
  assert.deepEqual([wProt.posts.length, wProt.pageFetches.length], [0, 0]);

  const wHov = await videoWorker(() => mp4Res(MP4), { items: () => [videoRow("https://cdn.example.com/v/other.mp4")] });
  const rHov = await saveHover(wHov, VIDEO);
  assert.deepEqual([rHov.ok, rHov.error, wHov.scripts[0]!.target], [false, "The video is no longer on the page: scan again", { tabId: 9, documentIds: ["doc-h"] }]);

  const wClear = await videoWorker(() => mp4Res(MP4));
  assert.equal(await wClear.menu({ menuItemId: "save-video", srcUrl: VIDEO, frameId: 4 }), "stashed");
  assert.deepEqual([wClear.posts.length, wClear.scripts[0]!.target], [1, { tabId: 7, frameIds: [4] }]);

  // Live DOM checks: MediaKeys blocks before download; hidden clear video still saves; unused alternate allowed; streamed chosen blocks
  const wDrm = await videoWorker(() => mp4Res(MP4), { body: () => { const v = mp4El(VIDEO); v.props.mediaKeys = {}; return new DomEl("body", {}, [v]); } });
  assert.equal(await wDrm.menu({ menuItemId: "save-video", srcUrl: VIDEO }), "failed");
  assert.equal(wDrm.pageFetches.length, 0);

  const wHid = await videoWorker(() => mp4Res(MP4), { body: () => { const v = mp4El(VIDEO); v.rect = { left: 0, top: 0, width: 0, height: 0 }; return new DomEl("body", {}, [v]); } });
  assert.equal((await savePanel(wHid, videoRow())).data[0].error, undefined);
  assert.equal(wHid.posts.length, 1);

  const wAlt = await videoWorker(() => mp4Res(MP4), { body: () => { const o = new DomEl("video", {}, [new DomEl("source", { src: "https://cdn.example.com/v/other.webm", type: "video/webm" }), new DomEl("source", { src: VIDEO, type: "video/mp4" })]); o.props.currentSrc = "https://cdn.example.com/v/other.webm"; return new DomEl("body", {}, [mp4El(VIDEO), o]); } });
  assert.equal((await savePanel(wAlt, videoRow())).data[0].error, undefined);

  const wStr = await videoWorker(() => mp4Res(MP4), { body: () => { const l = new DomEl("video", {}, [new DomEl("source", { src: VIDEO, type: "application/x-mpegURL" })]); l.props.currentSrc = VIDEO; return new DomEl("body", {}, [mp4El(VIDEO), l]); } });
  assert.equal((await savePanel(wStr, videoRow())).data[0].error, STREAMED);

  // Container & HTTP verdicts through worker
  for (const [label, res, wantErr, wantPosts, url] of [
    ["206", () => mp4Res(MP4, { "content-range": `bytes 0-${MP4.length - 1}/99999` }, 206), INCOMPLETE, 0, VIDEO],
    ["short CL", () => mp4Res(MP4, { "content-length": String(MP4.length + 5000) }), INCOMPLETE, 0, VIDEO],
    ["HLS body", () => new Response("#EXTM3U\n#EXT-X-VERSION:3\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } }), STREAMED, 0, VIDEO],
    ["short zero-mdat", () => mp4Res(fixture("short-zero-size-mdat.mp4")), UNCONFIRMED, 0, VIDEO],
    ["whole zero-mdat + CL", () => { const b = fixture("zero-size-mdat.mp4"); return mp4Res(b, lenHdr(b)); }, undefined, 1, VIDEO],
    ["unknown webm no CL", () => new Response(WEBM_UNKNOWN, { headers: { "content-type": "video/webm" } }), UNCONFIRMED, 0, "https://cdn.example.com/v/live.webm"],
    ["unknown webm + CL", () => new Response(WEBM_UNKNOWN, { headers: { "content-type": "video/webm", ...lenHdr(WEBM_UNKNOWN) } }), undefined, 1, "https://cdn.example.com/v/live.webm"],
    ["metadata.mp4", () => mp4Res(fixture("metadata.mp4")), undefined, 1, VIDEO],
    ["compressed webm", () => new Response(webmWith(encodings(0, [0x50, 0x34])), { headers: { "content-type": "video/webm" } }), UNSUPPORTED, 0, "https://cdn.example.com/v/c.webm"],
  ] as const) {
    const w = await videoWorker(res);
    const r = await savePanel(w, videoRow(url));
    assert.equal(r.data[0].error, wantErr, label);
    assert.equal(w.posts.length, wantPosts, label);
  }

  // Concurrency: panel + hover video saves never overlap
  let open = 0, most = 0;
  const wConc = await videoWorker(async () => { most = Math.max(most, ++open); await tick(40); open--; return mp4Res(MP4); });
  const [a, b] = await Promise.all([savePanel(wConc, videoRow()), saveHover(wConc, "https://cdn.example.com/v/two.mp4")]);
  assert.deepEqual([!!a.data[0].item.id, b.ok, most, wConc.posts.length], [true, true, 1, 2]);

  // Ordinary image save (no Content-Length) still posts with zero scan/in-page scripts
  const wImg = await videoWorker(() => new Response(PNG, { headers: { "content-type": "image/png" } }));
  assert.equal((await savePanel(wImg, { url: "https://cdn.example.com/i/a.png", kind: "image", w: 200, h: 200, alt: "" })).data[0].error, undefined);
  assert.deepEqual([wImg.posts.length, wImg.scripts.length, wImg.probes.length], [1, 0, 1]);

  // Static invariants for menu entries, hover re-read, panel video duration rounding & board capture
  const swSrc = src("src/sw.ts"), panelSrc = src("src/panel/panel.ts"), hoverSrc = src("src/hover.ts");
  assert.match(swSrc, /id: "save-video", title: "Stash video to Stash House", contexts: \["video"\]/);
  assert.match(hoverSrc, /now !== shownUrl[\s\S]*Hover again: the video or image changed/);
  assert.match(panelSrc, /const t = Math\.round\(d \?\? 0\)/);
  assert.match(panelSrc, /url: c\.poster/);
  assert.match(panelSrc, /const chosen = boardId;/);
  for (const f of ["src/panel/panel.ts", "src/scan.ts", "src/sw.ts"]) assert.doesNotMatch(src(f), /saveId/, f);
});
