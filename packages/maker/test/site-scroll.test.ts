import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema, type SiteSpec } from "@stash/schema";
import {
  SCROLL_BODY_TAGS,
  SCROLL_FALLBACK_CSS,
  SCROLL_HEAD_TAGS,
  SCROLL_PREVIEW_CSP,
  SCROLL_RUNTIME_SERVED_HASHES,
  SCROLL_RUNTIME_STORED_HASHES,
  SCROLL_SITE_FILES,
  SCRUB_MAX_SECONDS,
  SELECTION_SCRIPT_HASH,
  SiteExportError,
  addRuntimeIntegrity,
  buildSite,
  encodeScrubVideo,
  exportSite,
  htmlProblems,
  isScrollSiteDir,
  rebuildSiteSection,
  runtimeIntegrity,
  sanitizeFragment,
  scrollRuntimeProblems,
  scrubEncodeArgs,
  scrubVideoRefs,
  specMediaRefs,
} from "../src/site";
import { resolveFfmpeg } from "../src/clip/paths";

const tmp = () => mkdtempSync(join(tmpdir(), "stash-scroll-"));
let n = 0;
const opts = (scroll: boolean) => ({ nextId: () => `s0${(n++).toString(36).padStart(3, "0")}`, pages: new Set(["index"]), media: () => "media/a.jpg", scroll });

const SCROLL_HERO = `<section data-sc-act="scrub" data-sc-span="3" data-sc-dwell="0.5"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:vid_1" alt=""><video data-sc-scrub src="stash:vid_1" autoplay loop playsinline></video><h2 data-sc-cue="0.2 0.5 0.8">Arrive</h2></div></section>`;

function scrollSpec(over: Partial<SiteSpec> = {}): SiteSpec {
  return SiteSpecSchema.parse({
    title: "Scroll",
    mode: "scroll",
    palette: ["#0e0e0e", "#fdfdfd"],
    fontItemIds: [],
    pages: [
      {
        path: "index",
        title: "Home",
        sections: [
          { name: "Act", html: SCROLL_HERO },
          { name: "Words", html: `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage"><p data-sc-kinetic="lines" data-sc-cue="0.3">Slow words</p></div></section>` },
        ],
      },
    ],
    ...over,
  });
}

async function builtScroll(s: SiteSpec = scrollSpec(), encode = true) {
  const root = tmp();
  const vid = join(root, "src.mp4");
  writeFileSync(vid, "raw-video");
  const enc = join(root, "enc.mp4");
  const poster = join(root, "enc.jpg");
  writeFileSync(enc, "scrub-video");
  writeFileSync(poster, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const encoded: string[] = [];
  const out = await buildSite({
    spec: s,
    outDir: join(root, "r1"),
    mediaDir: join(root, "media"),
    resolveMedia: (ref) => (ref.itemId === "vid_1" ? { file: vid, bytes: 9 } : null),
    fonts: [],
    defaultFont: null,
    encodeScrub: encode
      ? async (file) => {
          encoded.push(file);
          return { video: enc, poster };
        }
      : undefined,
  });
  return { root, out, encoded };
}

describe("scroll sanitizer", () => {
  it("keeps allowed data-sc-* attributes with valid values in scroll mode", () => {
    const r = sanitizeFragment(`<section data-sc-act="pin" data-sc-span="2.5"><div data-sc-stage><h2 data-sc-cue="0 0.5 1" data-sc-kinetic="words" data-sc-drift="#aabbcc">Hi</h2></div></section>`, opts(true));
    expect(r.html).toContain('data-sc-act="pin"');
    expect(r.html).toContain('data-sc-span="2.5"');
    expect(r.html).toMatch(/<div data-stash-id="[^"]+" data-sc-stage>/);
    expect(r.html).toContain('data-sc-cue="0 0.5 1"');
    expect(r.html).toContain('data-sc-kinetic="words"');
    expect(r.html).toContain('data-sc-drift="#aabbcc"');
    expect(r.warnings).toEqual([]);
  });

  it("drops bad values, URL attributes and unknown scroll attributes, with a warning each", () => {
    const r = sanitizeFragment(
      `<section data-sc-act="worldflight" data-sc-span="99" data-sc-sequence="https://x/f-###.jpg" data-sc-src="https://x/v.mp4" data-sc-src-mobile="m.mp4" data-sc-cue="0 2" data-sc-drift="red" data-sc-stage="yes" data-sc-onload="x"><p>t</p></section>`,
      opts(true),
    );
    expect(r.html).not.toMatch(/data-sc-/);
    expect(r.warnings).toHaveLength(9);
    expect(r.warnings.every((w) => /\(not allowed\)/.test(w))).toBe(true);
  });

  it("still drops scripts and handlers in scroll mode, and keeps no data-sc-* in static mode", () => {
    const r = sanitizeFragment(`<div data-sc-in onclick="x()"><script>alert(1)</script><p data-sc-cue="0.5">a</p></div>`, opts(true));
    expect(r.html).not.toMatch(/script|onclick/);
    expect(r.html).toContain("data-sc-in");
    const s = sanitizeFragment(`<div data-sc-in><p data-sc-cue="0.5">a</p></div>`, opts(false));
    expect(s.html).not.toMatch(/data-sc-/);
  });

  it("makes a scrub video muted and never autoplaying or looping", () => {
    const r = sanitizeFragment(`<video data-sc-scrub src="stash:v1" autoplay loop playsinline></video><video src="stash:v2" autoplay loop></video>`, opts(true));
    const [scrub, plain] = r.html.split("</video>");
    expect(scrub).not.toMatch(/autoplay|loop/);
    expect(scrub).toMatch(/ muted/);
    expect(scrub).toContain("data-sc-scrub");
    expect(plain).toMatch(/autoplay loop muted/);
  });
});

describe("scroll build", () => {
  it("adds the pinned runtime, its tags and the fallback CSS, and encodes scrub videos once", async () => {
    const { root, out, encoded } = await builtScroll();
    const dir = join(root, "r1");
    expect(readdirSync(join(dir, "runtime")).sort()).toEqual([...SCROLL_SITE_FILES].sort());
    for (const f of ["scrollcraft.js", "boot.js", "scrollcraft.css"] as const) {
      expect(createHash("sha256").update(readFileSync(join(dir, "runtime", f))).digest("hex")).toBe(SCROLL_RUNTIME_STORED_HASHES[f]);
    }
    expect(isScrollSiteDir(dir)).toBe(true);
    expect(scrollRuntimeProblems(dir)).toEqual([]);
    const index = readFileSync(join(dir, "index.html"), "utf8");
    expect(index.indexOf(SCROLL_HEAD_TAGS)).toBeGreaterThan(-1);
    expect(index.indexOf(SCROLL_HEAD_TAGS)).toBeLessThan(index.indexOf('href="styles.css"'));
    expect(index).toContain(`</main>\n${SCROLL_BODY_TAGS}\n</body>`);
    expect(index.match(/<script/g)).toHaveLength(2);
    expect(readFileSync(join(dir, "styles.css"), "utf8").endsWith(SCROLL_FALLBACK_CSS)).toBe(true);
    // the poster slot (img) gets the frame-0 jpg, the video gets the scrub encode
    expect(index).toMatch(/<img[^>]+class="sc-stage__poster"[^>]+src="media\/m-[0-9a-f]{16}\.jpg"/);
    expect(index).toMatch(/<video[^>]+src="media\/m-[0-9a-f]{16}\.mp4"[^>]+data-sc-scrub muted>/);
    expect(encoded).toHaveLength(1);
    expect(out.warnings).toEqual([]);
    expect(htmlProblems(index, { scroll: true })).toEqual([]);
  });

  it("wraps a single-root act section in a named section landmark", async () => {
    const { root } = await builtScroll();
    const index = readFileSync(join(root, "r1", "index.html"), "utf8");
    expect(index).toMatch(/<section [^>]*id="words" aria-label="Words">\n<section [^>]*data-sc-act="pin"/);
  });

  it("uses the source video when no encoder is given", async () => {
    const { root } = await builtScroll(scrollSpec(), false);
    expect(readFileSync(join(root, "r1", "index.html"), "utf8")).toMatch(/<video[^>]+src="media\/m-[0-9a-f]{16}\.mp4"/);
  });

  it("gives static sites no runtime, no scripts and no scroll attributes", async () => {
    const { root } = await builtScroll(scrollSpec({ mode: "static" }));
    const dir = join(root, "r1");
    expect(existsSync(join(dir, "runtime"))).toBe(false);
    const index = readFileSync(join(dir, "index.html"), "utf8");
    expect(index).not.toMatch(/<script|data-sc-|runtime\//);
    expect(readFileSync(join(dir, "styles.css"), "utf8")).not.toContain("stash scroll fallbacks");
  });

  it("keeps scroll attributes, the runtime and the fallback CSS when one section is rebuilt", async () => {
    const keyed = (html: string) =>
      scrollSpec({
        pages: [{ path: "index", title: "Home", sections: [{ key: "act", name: "Act", html: SCROLL_HERO }, { key: "words", name: "Words", html }] }],
      });
    const root = tmp();
    await buildSite({ spec: keyed(`<p data-sc-in>Old</p>`), outDir: join(root, "r1"), mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
    const v1 = readFileSync(join(root, "r1", "index.html"), "utf8");
    await rebuildSiteSection({
      spec: keyed(`<section data-sc-act="pin" data-sc-span="2"><p data-sc-kinetic="lines" data-sc-bad="1">New</p></section>`),
      key: "words",
      current: [{ path: "index", title: "Home", file: "index.html", html: v1 }],
      outDir: join(root, "r2"),
      mediaDir: join(root, "media"),
      resolveMedia: () => null,
      fonts: [],
      defaultFont: null,
    });
    const v2 = readFileSync(join(root, "r2", "index.html"), "utf8");
    expect(v2).toContain('data-sc-act="pin"');
    expect(v2).toContain('data-sc-kinetic="lines"');
    expect(v2).not.toContain("data-sc-bad");
    expect(v2).toContain(SCROLL_BODY_TAGS);
    expect(scrollRuntimeProblems(join(root, "r2"))).toEqual([]);
    expect(readFileSync(join(root, "r2", "styles.css"), "utf8").endsWith(SCROLL_FALLBACK_CSS)).toBe(true);
  });

  it("lists scrub video refs (src and <source>) and ignores plain videos", () => {
    expect(scrubVideoRefs(`<video data-sc-scrub src="stash:a#clip"></video><video data-sc-scrub><source src="stash:b"></video><video src="stash:c"></video><img src="stash:d">`)).toEqual([
      { itemId: "a", part: "clip" },
      { itemId: "b", part: null },
    ]);
  });
});

describe("scroll media authorization (review 2z B2)", () => {
  const deep = (inner: string) => "<div>".repeat(60) + inner + "</div>".repeat(60);
  const HIDDEN = [
    `<svg><foreignObject><video data-sc-scrub src="stash:secret_1"></video></foreignObject></svg>`,
    deep(`<video data-sc-scrub src="stash:secret_2"></video>`),
    `<math><mtext><video data-sc-scrub><source src="stash:secret_3"></video></mtext></math>`,
  ];

  it("lists a scrub ref only where the sanitizer keeps it, and authorization sees the same refs", () => {
    for (const html of HIDDEN) expect(scrubVideoRefs(html), html).toEqual([]);
    const s = scrollSpec({ pages: [{ path: "index", title: "Home", sections: [{ name: "Act", html: SCROLL_HERO }, ...HIDDEN.map((html, i) => ({ name: `Hidden ${i}`, html }))] }] });
    expect(specMediaRefs(s).map((r) => r.itemId)).toEqual(["vid_1"]);
  });

  it("never resolves or encodes media outside the authorized refs", async () => {
    const root = tmp();
    const vid = join(root, "src.mp4");
    writeFileSync(vid, "raw-video");
    const asked: string[] = [];
    const encoded: string[] = [];
    const s = scrollSpec({ pages: [{ path: "index", title: "Home", sections: [{ name: "Act", html: SCROLL_HERO }, ...HIDDEN.map((html, i) => ({ name: `Hidden ${i}`, html }))] }] });
    await buildSite({
      spec: s,
      outDir: join(root, "r1"),
      mediaDir: join(root, "media"),
      resolveMedia: (ref) => (asked.push(ref.itemId), { file: vid, bytes: 9 }),
      fonts: [],
      defaultFont: null,
      encodeScrub: async (file) => (encoded.push(file), null),
    });
    expect([...new Set(asked)]).toEqual(["vid_1"]);
    expect(encoded).toEqual([vid]);
  });
});

describe("scroll export", () => {
  it("copies the runtime and passes a built scroll site", async () => {
    const { root } = await builtScroll();
    const out = join(root, "export");
    const r = exportSite(join(root, "r1"), join(root, "media"), out);
    for (const f of SCROLL_SITE_FILES) expect(r.files).toContain(`runtime/${f}`);
    // An export holds the served runtime (not the stored copy), byte for byte.
    for (const f of ["scrollcraft.js", "boot.js", "scrollcraft.css"] as const) {
      expect(createHash("sha256").update(readFileSync(join(out, "runtime", f))).digest("hex")).toBe(SCROLL_RUNTIME_SERVED_HASHES[f]);
    }
  });

  it("stores the frozen upstream 0.3.1 copy in a fresh rev and exports the served runtime", async () => {
    const { root } = await builtScroll();
    const rev = join(root, "r1");
    const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    expect(sha(join(rev, "runtime", "scrollcraft.js"))).toBe("4a419b3ede51f64790af7b56c0195ea01c98a84df8e0e768ebf343956b922f39");
    const out = join(root, "export");
    exportSite(rev, join(root, "media"), out);
    expect(sha(join(out, "runtime", "scrollcraft.js"))).toBe(SCROLL_RUNTIME_SERVED_HASHES["scrollcraft.js"]);
  });

  it("accepts exactly the stored pin: a rev holding the served bytes is a changed runtime", async () => {
    const { root } = await builtScroll();
    const rev = join(root, "r1");
    writeFileSync(join(rev, "runtime", "scrollcraft.js"), readFileSync(join(__dirname, "../src/site/runtime/scrollcraft.js")));
    expect(scrollRuntimeProblems(rev)).toEqual(["runtime/scrollcraft.js was changed (sha256 does not match the pinned runtime)"]);
  });

  it("rejects a tampered runtime file and keeps the previous export", async () => {
    const { root } = await builtScroll();
    const rev = join(root, "r1");
    const out = join(root, "export");
    exportSite(rev, join(root, "media"), out);
    const before = readFileSync(join(out, "runtime", "scrollcraft.js"));
    writeFileSync(join(rev, "runtime", "scrollcraft.js"), Buffer.concat([readFileSync(join(rev, "runtime", "scrollcraft.js")), Buffer.from("\nfetch('https://evil.example')")]));
    expect(() => exportSite(rev, join(root, "media"), out)).toThrow(SiteExportError);
    expect(() => exportSite(rev, join(root, "media"), out)).toThrow(/runtime\/scrollcraft\.js was changed/);
    expect(readFileSync(join(out, "runtime", "scrollcraft.js")).equals(before)).toBe(true);
  });

  it("rejects a missing or symlinked runtime file", async () => {
    const { root } = await builtScroll();
    const rev = join(root, "r1");
    rmSync(join(rev, "runtime", "boot.js"));
    expect(() => exportSite(rev, join(root, "media"), join(root, "o1"))).toThrow(/runtime\/boot\.js is missing/);
    const other = tmp();
    writeFileSync(join(other, "boot.js"), "x");
    symlinkSync(join(other, "boot.js"), join(rev, "runtime", "boot.js"));
    expect(() => exportSite(rev, join(root, "media"), join(root, "o2"))).toThrow(/not a plain file/);
  });

  it("allows only the two runtime script tags, bare and once each", () => {
    const ok = `<link rel="stylesheet" href="runtime/scrollcraft.css"><main></main>${SCROLL_BODY_TAGS}`;
    expect(htmlProblems(ok, { scroll: true })).toEqual([]);
    expect(htmlProblems(ok)).not.toEqual([]); // static pages carry no script at all
    for (const bad of [
      `<script>alert(1)</script>`,
      `<script src="runtime/evil.js"></script>`,
      `<script src="runtime/boot.js" type="module"></script>`,
      `<script src="runtime/boot.js">x</script>`,
      `${SCROLL_BODY_TAGS}<script src="runtime/boot.js"></script>`,
      `<script src="https://cdn.example/scrollcraft.js"></script>`,
    ]) expect(htmlProblems(bad, { scroll: true }).length, bad).toBeGreaterThan(0);
  });

  it("rejects an inline script added to a scroll page", async () => {
    const { root } = await builtScroll();
    const rev = join(root, "r1");
    const p = join(rev, "index.html");
    writeFileSync(p, readFileSync(p, "utf8").replace("</main>", "</main><script>alert(1)</script>"));
    expect(() => exportSite(rev, join(root, "media"), join(root, "o"))).toThrow(SiteExportError);
  });
});

describe("scroll preview", () => {
  it("allows exactly the selection script and the two pinned runtime files", () => {
    const b64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
    expect(runtimeIntegrity("scrollcraft.js")).toBe(`sha256-${b64(SCROLL_RUNTIME_SERVED_HASHES["scrollcraft.js"])}`);
    expect(SCROLL_PREVIEW_CSP).toContain(`script-src '${SELECTION_SCRIPT_HASH}' '${runtimeIntegrity("scrollcraft.js")}' '${runtimeIntegrity("boot.js")}';`);
    expect(SCROLL_PREVIEW_CSP).toContain("media-src 'self' blob:");
    expect(SCROLL_PREVIEW_CSP).toContain("connect-src 'self'");
    expect(SCROLL_PREVIEW_CSP).toMatch(/default-src 'none'.*sandbox allow-scripts$/);
    expect(SCROLL_PREVIEW_CSP).not.toMatch(/unsafe|https?:|\*/);
  });

  it("adds integrity only to the builder's exact runtime tags", () => {
    const html = `<main></main>${SCROLL_BODY_TAGS}<script src="runtime/boot.js" defer></script>`;
    const out = addRuntimeIntegrity(html);
    expect(out).toContain(`<script src="runtime/scrollcraft.js" integrity="${runtimeIntegrity("scrollcraft.js")}" crossorigin="anonymous"></script>`);
    expect(out).toContain(`<script src="runtime/boot.js" integrity="${runtimeIntegrity("boot.js")}" crossorigin="anonymous"></script>`);
    expect(out).toContain(`<script src="runtime/boot.js" defer></script>`);
  });
});

const ffmpeg = resolveFfmpeg()?.ffmpeg;
describe.skipIf(!ffmpeg)("scrub encode", () => {
  it("makes a short-GOP, audio-free, faststart mp4 plus a frame-0 poster, and caches by source bytes", async () => {
    const root = tmp();
    const src = join(root, "in.mp4");
    execFileSync(ffmpeg!, ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=1", "-f", "lavfi", "-i", "sine=duration=1", "-shortest", "-c:v", "libx264", "-g", "240", "-c:a", "aac", src]);
    const cache = join(root, "cache");
    const a = await encodeScrubVideo(src, cache);
    expect(a.video).toMatch(/scrub-[0-9a-f]{24}-gop8-v1\.mp4$/);
    expect(statSync(a.poster).size).toBeGreaterThan(0);
    const head = readFileSync(a.video).subarray(0, 64).toString("latin1");
    expect(head.indexOf("moov")).toBeGreaterThan(-1); // faststart: moov before mdat
  }, 60_000);

  it("encodes an odd-width source, made even (audit wave 3, neon-pkg-maker-r1-1)", async () => {
    const root = tmp();
    const src = join(root, "odd.mov");
    // PNG frames in a .mov: an 853 px wide source (testsrc2 would round it to 852; libx264 4:2:0 could not write it).
    execFileSync(ffmpeg!, ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x3e46ff:size=853x480:rate=24:duration=0.5", "-c:v", "png", src]);
    const a = await encodeScrubVideo(src, join(root, "cache"));
    const size = execFileSync(resolveFfmpeg()!.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", a.video], { encoding: "utf8" }).trim();
    expect(size).toBe("852,480");
  }, 60_000);

  it("returns the cached pair without encoding again", async () => {
    const root = tmp();
    const src = join(root, "in.mp4");
    execFileSync(ffmpeg!, ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=1", "-c:v", "libx264", src]);
    const cache = join(root, "cache");
    const a = await encodeScrubVideo(src, cache);
    const mtime = statSync(a.video).mtimeMs;
    const b = await encodeScrubVideo(src, cache, { ffmpeg: "/nonexistent/ffmpeg" });
    expect(b).toEqual(a);
    expect(statSync(b.video).mtimeMs).toBe(mtime);
    expect(readdirSync(cache).filter((f) => f.startsWith("."))).toEqual([]);
  }, 60_000);
});

describe("scrub encode args", () => {
  it("caps length, drops audio and forces a keyframe every 8 frames", () => {
    const a = scrubEncodeArgs("/in.mov", "/out.mp4");
    expect(a.slice(a.indexOf("-t"), a.indexOf("-t") + 2)).toEqual(["-t", String(SCRUB_MAX_SECONDS)]);
    for (const f of ["-an", "-sn", "-dn"]) expect(a).toContain(f);
    expect(a.slice(a.indexOf("-g"), a.indexOf("-g") + 2)).toEqual(["-g", "8"]);
    expect(a).toContain("+faststart");
    expect(a.at(-1)).toBe("/out.mp4");
  });
});
