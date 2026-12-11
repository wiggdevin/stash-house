// @vitest-environment node
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
/** Scroll-mode sites (slice 2D): build, plan mode, rev copies, preview serving under the scroll CSP, export gate. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { SitePlanSchema, SitePlanSectionSchema, type FrameNode, type NativeNode, type SitePlan } from "@stash/schema";
import { z } from "zod";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-scroll");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { SCROLL_PREVIEW_CSP, SCROLL_RUNTIME_SERVED_HASHES, SCROLL_RUNTIME_STORED_HASHES, SITE_PREVIEW_CSP, runtimeIntegrity, ScrubEncodeError } = await import("@stash/maker/site");
const preview = await import("@/app/makes/site/[makeId]/[rev]/[[...path]]/route");
const { buildSiteRev, exportSiteRev, restoreSiteRev, SiteHttpError, SCRUB_FALLBACK_WARNING } = await import("@/maker/site/service");
const { readSitePlan, writeSitePlan, EMPTY_PLAN } = await import("@/maker/site/plan-store");
const { siteSpecFromFrames, scrollRole } = await import("@/maker/site/from-canvas");
const { buildMessage, rebuildMessage, SCROLL_RULES } = await import("@/maker/site/plan");
const { siteModeOf } = await import("../../../../../packages/agent/src/maker/site");

const BASE = "http://127.0.0.1:5346";
const H = { host: "127.0.0.1:5346" };
const pctx = (makeId: string, rev: string, path?: string[]) => ({ params: Promise.resolve({ makeId, rev, path }) });

const VIDEO = join(dir, "clip.mp4");
const POSTER = join(dir, "clip.jpg");
const ENCODED = join(dir, "clip-scrub.mp4");

const scrollSpec = (mode: "scroll" | "static" = "scroll") => ({
  title: "Night Drive",
  lang: "en",
  mode,
  palette: ["#0e0e0e", "#fdfdfd"],
  fontItemIds: [],
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { name: "Hero", html: `<h1 data-sc-in class="text-6xl">Night Drive</h1>` },
        {
          name: "Drive",
          html: `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:v_1" alt=""><video data-sc-scrub src="stash:v_1"></video><h2 data-sc-cue="0.2">Lights</h2></div></section>`,
        },
      ],
    },
  ],
});

const resolveMedia = (r: { itemId: string }) => (r.itemId === "v_1" ? { file: VIDEO, bytes: 5 } : null);
const encoded: string[] = [];
const deps = {
  resolveMedia,
  encodeScrub: async (file: string) => (encoded.push(file), { video: ENCODED, poster: POSTER }),
};

let makeId = "";
let staticId = "";
beforeAll(() => {
  writeFileSync(VIDEO, "video");
  writeFileSync(ENCODED, "scrub-video");
  writeFileSync(POSTER, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const makes = new MakeStore(getStore(fixtureScope("c_scroll")));
  makeId = makes.ensure({ canvasId: "c_scroll", frameId: "f_scroll", makeType: "site", title: "Night Drive" }).id;
  staticId = makes.ensure({ canvasId: "c_scroll", frameId: "f_static", makeType: "site", title: "Plain" }).id;
});

const get = (id: string, rev: string, path: string[], headers: Record<string, string> = H) =>
  preview.GET(new Request(`${BASE}/makes/site/${id}/${rev}/${path.join("/")}`, { headers }), pctx(id, rev, path));
const revDir = (id: string, rev: number) => makePath(id, `site/r${rev}`).abs;

describe("scroll build service", () => {
  it("builds a scroll rev with the runtime and a scrub-encoded video", async () => {
    const out = await buildSiteRev(fixtureScope(), makeId, scrollSpec(), { deps });
    expect(out.version.rev).toBe(1);
    expect(existsSync(join(revDir(makeId, 1), "runtime", "scrollcraft.js"))).toBe(true);
    expect(encoded).toEqual([VIDEO]);
    const html = readFileSync(join(revDir(makeId, 1), "index.html"), "utf8");
    expect(html).toContain('<script src="runtime/boot.js"></script>');
    expect(html).toMatch(/<video[^>]+src="media\/m-[0-9a-f]{16}\.mp4"[^>]+data-sc-scrub muted>/);
    expect(readFileSync(join(makePath(makeId, "site/media").abs, html.match(/src="media\/(m-[0-9a-f]{16}\.mp4)"/)![1]!), "utf8")).toBe("scrub-video");
  });

  it("falls back to the source video when the encode fails", async () => {
    const out = await buildSiteRev(fixtureScope(), staticId, scrollSpec(), {
      deps: {
        resolveMedia,
        encodeScrub: async () => {
          throw new ScrubEncodeError("ffmpeg is not installed");
        },
      },
    });
    const html = readFileSync(join(revDir(staticId, out.version.rev), "index.html"), "utf8");
    const file = html.match(/<video[^>]+src="media\/(m-[0-9a-f]{16}\.mp4)"/)![1]!;
    expect(readFileSync(join(makePath(staticId, "site/media").abs, file), "utf8")).toBe("video");
    // The fallback is not silent: the rev says so (SiteSide lists rev warnings).
    expect(out.version.warnings).toContain(SCRUB_FALLBACK_WARNING);
  });

  it("builds a static spec in scroll mode when the plan asks for scroll", async () => {
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "scroll" } as SitePlan);
    const out = await buildSiteRev(fixtureScope(), makeId, scrollSpec("static"), { deps });
    expect(out.state.spec).toMatchObject({ mode: "scroll" });
    expect(existsSync(join(revDir(makeId, out.version.rev), "runtime", "boot.js"))).toBe(true);
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "static" } as SitePlan);
    const plain = await buildSiteRev(fixtureScope(), makeId, scrollSpec("static"), { deps });
    expect(existsSync(join(revDir(makeId, plain.version.rev), "runtime"))).toBe(false);
    expect(readFileSync(join(revDir(makeId, plain.version.rev), "index.html"), "utf8")).not.toMatch(/<script|data-sc-/);
  });

  it("restores a scroll rev with a fresh pinned runtime, even when the old copy was changed", async () => {
    const current = new MakeStore(getStore(fixtureScope("c_scroll"))).get(makeId)!.rev;
    appendFileSync(join(revDir(makeId, 1), "runtime", "boot.js"), "\n/* changed */");
    const out = await restoreSiteRev(fixtureScope(), makeId, { rev: current, restoreRev: 1 });
    const runtime = join(revDir(makeId, out.version.rev), "runtime");
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(readFileSync(join(runtime, "boot.js"))).digest("hex")).toBe(SCROLL_RUNTIME_STORED_HASHES["boot.js"]);
  });

  it("refuses to export a rev whose runtime was changed (422)", async () => {
    await expect(exportSiteRev(makeId, 1, sharedFixtureStore())).rejects.toThrow(SiteHttpError);
    await expect(exportSiteRev(makeId, 1, sharedFixtureStore())).rejects.toThrow(/runtime\/boot\.js was changed/);
    const current = new MakeStore(getStore(fixtureScope("c_scroll"))).get(makeId)!.rev;
    const ok = await exportSiteRev(makeId, current, sharedFixtureStore());
    expect(ok.files).toEqual(expect.arrayContaining(["runtime/scrollcraft.js", "runtime/boot.js", "runtime/scrollcraft.css", "runtime/LICENSE"]));
  });
});

describe("scroll preview", () => {
  it("serves a scroll page under the scroll CSP with integrity on the runtime tags", async () => {
    const res = await get(makeId, "2", ["index.html"], { ...H, "sec-fetch-site": "cross-site", origin: "null" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SCROLL_PREVIEW_CSP);
    const html = await res.text();
    expect(html).toContain(`<script src="runtime/scrollcraft.js" integrity="${runtimeIntegrity("scrollcraft.js")}" crossorigin="anonymous"></script>`);
    expect(html).toContain(`<script src="runtime/boot.js" integrity="${runtimeIntegrity("boot.js")}" crossorigin="anonymous"></script>`);
    expect(html).toContain("stash-site-select");
  });

  it("serves the pinned runtime and videos with ACAO * for the opaque-origin fetch", async () => {
    const js = await get(makeId, "2", ["runtime", "scrollcraft.js"]);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(js.headers.get("access-control-allow-origin")).toBe("*");
    expect(js.headers.get("content-security-policy")).toBe(SCROLL_PREVIEW_CSP);
    expect((await get(makeId, "2", ["runtime", "scrollcraft.css"])).headers.get("content-type")).toBe("text/css; charset=utf-8");
    const html = readFileSync(join(revDir(makeId, 2), "index.html"), "utf8");
    const video = html.match(/src="media\/(m-[0-9a-f]{16}\.mp4)"/)![1]!;
    const v = await get(makeId, "2", ["media", video], { ...H, range: "bytes=0-3" });
    expect(v.status).toBe(206);
    expect(v.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("keeps ACAO * to GET of the runtime and of media this rev names (review 2z W1)", async () => {
    const html = readFileSync(join(revDir(makeId, 2), "index.html"), "utf8");
    const video = html.match(/src="media\/(m-[0-9a-f]{16}\.mp4)"/)![1]!;
    // HEAD: no CORS grant on anything.
    const head = (path: string[]) => preview.HEAD(new Request(`${BASE}/makes/site/${makeId}/2/${path.join("/")}`, { method: "HEAD", headers: H }), pctx(makeId, "2", path));
    expect((await head(["runtime", "scrollcraft.js"])).headers.get("access-control-allow-origin")).toBeNull();
    expect((await head(["media", video])).headers.get("access-control-allow-origin")).toBeNull();
    // A file of the shared media folder that this rev does not name is served without a CORS grant.
    writeFileSync(join(makePath(makeId, "site/media").abs, "m-00000000000000aa.mp4"), "other-video");
    const stray = await get(makeId, "2", ["media", "m-00000000000000aa.mp4"]);
    expect(stray.status).toBe(200);
    expect(stray.headers.get("access-control-allow-origin")).toBeNull();
    // Page text or a non-loading attribute that mentions a media file is not a reference (W1 verify): no grant.
    writeFileSync(join(makePath(makeId, "site/media").abs, "m-00000000000000bb.mp4"), "named-in-text");
    appendFileSync(join(revDir(makeId, 2), "index.html"), `<p data-note="media/m-00000000000000bb.mp4">media/m-00000000000000bb.mp4 src="media/m-00000000000000bb.mp4"</p>`);
    expect((await get(makeId, "2", ["media", "m-00000000000000bb.mp4"])).headers.get("access-control-allow-origin")).toBeNull();
    // The runtime CSS is not fetched by the runtime: no grant. Never credentials.
    const css = await get(makeId, "2", ["runtime", "scrollcraft.css"]);
    expect(css.headers.get("access-control-allow-origin")).toBeNull();
    const v = await get(makeId, "2", ["media", video]);
    expect(v.headers.get("access-control-allow-origin")).toBe("*");
    expect(v.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("stores the frozen upstream 0.3.1 copy in a fresh rev and serves the served runtime for it", async () => {
    const { createHash } = await import("node:crypto");
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const stored = readFileSync(join(revDir(makeId, 2), "runtime", "scrollcraft.js"));
    expect(sha(stored)).toBe(SCROLL_RUNTIME_STORED_HASHES["scrollcraft.js"]);
    const js = await get(makeId, "2", ["runtime", "scrollcraft.js"]);
    expect(js.status).toBe(200);
    const served = Buffer.from(await js.arrayBuffer());
    expect(sha(served)).toBe(SCROLL_RUNTIME_SERVED_HASHES["scrollcraft.js"]);
    expect(served.equals(stored)).toBe(false);
    expect(js.headers.get("content-length")).toBe(String(served.byteLength));
  });

  it("404s a changed runtime file, the licence, other scripts, and runtime paths of a static rev", async () => {
    expect((await get(makeId, "1", ["runtime", "boot.js"])).status).toBe(404); // changed above
    expect((await get(makeId, "1", ["runtime", "scrollcraft.js"])).status).toBe(404); // whole runtime refused
    expect((await get(makeId, "2", ["runtime", "LICENSE"])).status).toBe(404);
    expect((await get(makeId, "2", ["runtime", "evil.js"])).status).toBe(404);
    expect((await get(makeId, "2", ["index.js"])).status).toBe(404);
    const plainRev = String(new MakeStore(getStore(fixtureScope("c_scroll"))).get(makeId)!.rev - 1);
    expect((await get(makeId, plainRev, ["runtime", "scrollcraft.js"])).status).toBe(404);
    const page = await get(makeId, plainRev, ["index.html"]);
    expect(page.headers.get("content-security-policy")).toBe(SITE_PREVIEW_CSP);
  });
});

const placed = { scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, orderIndex: "a0" };
const frame = (id: string, top: number): FrameNode =>
  ({ ...placed, id, name: id, type: "frame", parentId: null, makeType: "site", presetId: "site-desktop", left: 720, top, width: 1440, height: 900, background: "#0E0E0E", makeId: null, page: 0 }) as FrameNode;
const text = (id: string, parentId: string, cy: number, t: string, orderIndex = "a1"): NativeNode =>
  ({ ...placed, orderIndex, id, name: id, parentId, type: "text", left: 720, top: cy, width: 720, height: 90, text: t, fontFamily: "Inter", fontItemId: null, fontSize: 64, fontWeight: 600, fontStyle: "normal", lineHeight: 1.1, letterSpacing: 0, color: "#FDFDFD", align: "left" }) as NativeNode;
const video = (id: string, parentId: string, cy: number, w: number, h: number): NativeNode =>
  ({ ...placed, orderIndex: "a0", id, name: "Drive", parentId, type: "layer", left: 720, top: cy, width: w, height: h, itemId: "v_1", itemKind: "video", part: null, media: { root: "library", path: "v.mp4" }, mediaKind: "video", fit: "cover", role: null, radius: 0 }) as NativeNode;

describe("canvas frames in scroll mode", () => {
  const frames = [
    { frame: frame("hero", 450), children: [text("h", "hero", 450, "Night Drive")] },
    { frame: frame("drive", 1500), children: [video("v", "drive", 1500, 1440, 900), text("d1", "drive", 1300, "Lights", "a1"), text("d2", "drive", 1600, "Gone", "a2")] },
    { frame: frame("words", 2500), children: [text("w", "words", 2500, "Slow down")] },
    { frame: frame("outro", 3500), children: [text("o", "outro", 3400, "Fin"), video("small", "outro", 3700, 300, 200)] },
  ];

  it("gives each frame a role: first flow, big video scrub, text-only pin, the rest flow", () => {
    expect(frames.map((f, i) => scrollRole(f.frame, f.children, i === 0))).toEqual(["flow", "scrub", "pin", "flow"]);
  });

  it("writes acts the scroll sanitizer keeps, and stays static without the mode", () => {
    const spec = siteSpecFromFrames({ title: "Night Drive", frames, mode: "scroll" });
    expect(spec.mode).toBe("scroll");
    const [hero, drive, words, outro] = spec.pages[0]!.sections.map((s) => s.html) as [string, string, string, string];
    expect(hero).toMatch(/<h1 data-sc-in class=/);
    expect(drive).toMatch(/^<div data-sc-act="scrub" data-sc-span="3" data-sc-dwell="0.5"[^>]*><div data-sc-stage class="sc-stage bg-\[#0e0e0e\]">/);
    expect(drive).toContain('<img class="sc-stage__poster" src="stash:v_1" alt=""><video data-sc-scrub muted playsinline src="stash:v_1"></video>');
    expect(drive).toMatch(/<h2 data-sc-cue="0.12"/); // the hero holds the page h1
    expect(drive).toMatch(/<h2 data-sc-cue="0.22"/);
    expect(drive.match(/<video/g)).toHaveLength(1); // the scrub video is not drawn twice
    expect(words).toMatch(/^<div data-sc-act="pin" data-sc-span="1.5"/);
    expect(words).toContain('data-sc-kinetic="lines" data-sc-cue="0.12"');
    expect(outro).toMatch(/<video data-sc-in class=[^>]+autoplay muted loop playsinline>/);
    const plain = siteSpecFromFrames({ title: "Night Drive", frames });
    expect(plain.mode).toBe("static");
    expect(JSON.stringify(plain)).not.toContain("data-sc-");
  });

  it("gives the texts of a first-section act cue 0, which the runtime holds from load (Q1)", () => {
    const first = [frames[1]!, frames[2]!];
    expect(first.map((f, i) => scrollRole(f.frame, f.children, i === 0))).toEqual(["scrub", "pin"]);
    const [drive, words] = siteSpecFromFrames({ title: "Night Drive", frames: first, mode: "scroll" }).pages[0]!.sections.map((s) => s.html) as [string, string];
    expect(drive.match(/data-sc-cue="[^"]*"/g)).toEqual(['data-sc-cue="0"', 'data-sc-cue="0"']);
    expect(words).toContain('data-sc-kinetic="lines" data-sc-cue="0.12"'); // later sections keep their cues
  });

  it("builds into a scroll rev with every scroll attribute kept", async () => {
    const spec = siteSpecFromFrames({ title: "Night Drive", frames, mode: "scroll" });
    const id = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: "f_canvas", makeType: "site", title: "Canvas" }).id;
    const out = await buildSiteRev(fixtureScope(), id, spec, { source: "canvas", deps });
    expect(out.version.warnings.filter((w) => /scroll attribute/.test(w))).toEqual([]);
    const html = readFileSync(join(revDir(id, out.version.rev), "index.html"), "utf8");
    for (const a of ['data-sc-act="scrub"', 'data-sc-act="pin"', "data-sc-scrub", 'data-sc-kinetic="lines"', "data-sc-in", 'data-sc-cue="0.12"']) expect(html).toContain(a);
    // Every act sits in a named section landmark with an anchor, like a static section.
    expect(html).toMatch(/<section [^>]*id="drive" aria-label="drive">\n<div [^>]*data-sc-act="scrub"/);
    expect(html).toMatch(/<section [^>]*id="words" aria-label="words">\n<div [^>]*data-sc-act="pin"/);
  });
});

describe("plan scroll roles and rollback (review 2z)", () => {
  // The plan schema of 1281511 (before scroll roles): strict sections with no scrollRole.
  const OldPlanSchema = SitePlanSchema.extend({ sections: z.array(SitePlanSectionSchema.omit({ scrollRole: true })) });
  const sec = (key: string, scrollRole?: "scrub" | "pin" | "flow") => ({ key, type: "hero" as const, name: key, brief: "", refs: [], ...(scrollRole ? { scrollRole } : {}) });

  it("keeps plan.json in the shape an older build parses, and reads the scroll acts back", () => {
    const makeId = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: "f_roles", makeType: "site", title: "Roles" }).id;
    const plan = { ...EMPTY_PLAN, mode: "scroll", sections: [sec("hero", "scrub"), sec("body")] } as SitePlan;
    expect(OldPlanSchema.safeParse(plan).success, "the old schema refuses an inline role").toBe(false);
    writeSitePlan(makeId, plan);
    const onDisk = JSON.parse(readFileSync(makePath(makeId, "site/plan.json").abs, "utf8"));
    expect(OldPlanSchema.safeParse(onDisk).success).toBe(true);
    expect(readSitePlan(makeId).sections.map((s) => s.scrollRole)).toEqual(["scrub", undefined]);
    // Clearing a role clears it on disk too.
    writeSitePlan(makeId, { ...plan, sections: [sec("hero"), sec("body", "pin")] } as SitePlan);
    expect(readSitePlan(makeId).sections.map((s) => s.scrollRole)).toEqual([undefined, "pin"]);
  });

  it("ignores roles written for another plan.json: a crash between the two writes, or an older build's rewrite (verify N3)", () => {
    const makeId = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: "f_digest", makeType: "site", title: "Digest" }).id;
    const planFile = makePath(makeId, "site/plan.json").abs;
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "scroll", sections: [sec("hero", "scrub"), sec("body")] } as SitePlan);
    const oldText = readFileSync(planFile, "utf8");
    // The next save (a renamed section and new roles) writes its roles, then crashes before plan.json: the old plan must
    // not take the new roles. (A save that changes roles only writes the same plan.json text, so its roles stay valid.)
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "scroll", sections: [sec("hero", "pin"), { ...sec("body", "flow"), name: "Renamed" }] } as SitePlan);
    writeFileSync(planFile, oldText);
    expect(readSitePlan(makeId).sections.map((s) => s.scrollRole)).toEqual([undefined, undefined]);
    // An older build rewrites plan.json (same keys, its own edit): the stale roles stay ignored.
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "scroll", sections: [sec("hero", "pin"), sec("body")] } as SitePlan);
    writeFileSync(planFile, JSON.stringify({ ...EMPTY_PLAN, mode: "scroll", sections: [sec("hero"), { ...sec("body"), name: "Edited" }] }));
    expect(readSitePlan(makeId).sections.map((s) => s.scrollRole)).toEqual([undefined, undefined]);
  });

  it("still reads a plan.json that holds roles inline", () => {
    const makeId = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: "f_inline", makeType: "site", title: "Inline" }).id;
    const file = makePath(makeId, "site/plan.json").abs;
    writeSitePlan(makeId, EMPTY_PLAN);
    writeFileSync(file, JSON.stringify({ ...EMPTY_PLAN, sections: [sec("hero", "pin")] }));
    expect(readSitePlan(makeId).sections[0]?.scrollRole).toBe("pin");
  });
});

describe("plan messages and agent mode", () => {
  const plan = { ...EMPTY_PLAN, sections: [{ key: "hero", type: "hero" as const, name: "Hero", brief: "", refs: [] }] } as SitePlan;

  it("adds the scroll rules to Build and Rebuild only in scroll mode", () => {
    const site = { frameId: "f1", title: "T" };
    expect(buildMessage(plan, site)).not.toContain(SCROLL_RULES[0]);
    const scroll = { ...plan, mode: "scroll" as const };
    for (const line of SCROLL_RULES) expect(buildMessage(scroll, site)).toContain(line);
    expect(rebuildMessage(scroll, "hero", { makeId: "m", rev: 1 })).toContain(SCROLL_RULES[0]);
    expect(SCROLL_RULES.join(" ")).not.toMatch(/data-sc-(src|sequence)|worldflight/);
  });

  it("asks build_site for mode scroll and names each section's scroll act in scroll mode only", () => {
    const site = { frameId: "f1", title: "T" };
    const withRole = { ...plan, sections: [{ ...plan.sections[0]!, scrollRole: "scrub" as const }] };
    expect(buildMessage(withRole, site)).not.toMatch(/mode "scroll"|scroll act/);
    const scroll = buildMessage({ ...withRole, mode: "scroll" }, site);
    expect(scroll).toContain('with frameId f1, mode "scroll"');
    expect(scroll).toContain("· scroll act scrub ·");
  });

  it("marks an agent spec scroll when a section carries any data-sc-* attribute (dock intent, audit F3)", () => {
    // A static site keeps no data-sc-*, so a reveal or a count alone asks for scroll mode.
    expect(siteModeOf([{ sections: [{ html: `<p data-sc-in>x</p>` }] }])).toBe("scroll");
    expect(siteModeOf([{ sections: [{ html: `<p>data-sc-act="pin"</p>` }] }])).toBe("static");
    expect(siteModeOf([{ sections: [{ html: `<p>a</p>` }] }, { sections: [{ html: `<section class="x" data-sc-act="pin">` }] }])).toBe("scroll");
  });
});
