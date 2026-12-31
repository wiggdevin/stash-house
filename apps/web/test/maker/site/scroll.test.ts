// @vitest-environment node
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SitePlanSchema, SitePlanSectionSchema, type FrameNode, type NativeNode, type SitePlan } from "@stash/schema";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
import { BASE, H } from "./server-helpers";

const dir = tempStore("site-scroll");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { SCROLL_PREVIEW_CSP, SCROLL_RUNTIME_SERVED_HASHES, SCROLL_RUNTIME_STORED_HASHES, SITE_PREVIEW_CSP, runtimeIntegrity, ScrubEncodeError } = await import("@stash/maker/site");
const preview = await import("@/app/makes/site/[makeId]/[rev]/[[...path]]/route");
const { buildSiteRev, editSiteRev, exportSiteRev, rebuildSectionRev, restoreSiteRev, SiteHttpError, SCRUB_FALLBACK_WARNING } = await import("@/maker/site/service");
const { readSitePlan, writeSitePlan, EMPTY_PLAN } = await import("@/maker/site/plan-store");
const { siteSpecFromFrames, scrollRole } = await import("@/maker/site/from-canvas");
const { buildMessage, rebuildMessage, SCROLL_RULES } = await import("@/maker/site/plan");
const { siteModeOf } = await import("../../../../../packages/agent/src/maker/site");

const pctx = (makeId: string, rev: string, path?: string[]) => ({ params: Promise.resolve({ makeId, rev, path }) });
const VIDEO = join(dir, "clip.mp4"), POSTER = join(dir, "clip.jpg"), ENCODED = join(dir, "clip-scrub.mp4");
const scrollSpec = (mode: "scroll" | "static" = "scroll") => ({
  title: "Night Drive", lang: "en", mode, palette: ["#0e0e0e", "#fdfdfd"], fontItemIds: [],
  pages: [{
    path: "index", title: "Home", sections: [
      { name: "Hero", html: `<h1 data-sc-in class="text-6xl">Night Drive</h1>` },
      { name: "Drive", html: `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:v_1" alt=""><video data-sc-scrub src="stash:v_1"></video><h2 data-sc-cue="0.2">Lights</h2></div></section>` },
    ],
  }],
});

const resolveMedia = (r: { itemId: string }) => (r.itemId === "v_1" ? { file: VIDEO, bytes: 5 } : null);
const encoded: string[] = [];
const deps = { resolveMedia, encodeScrub: async (file: string) => (encoded.push(file), { video: ENCODED, poster: POSTER }) };
const get = (id: string, rev: string, path: string[], headers: Record<string, string> = H) =>
  preview.GET(new Request(`${BASE}/makes/site/${id}/${rev}/${path.join("/")}`, { headers }), pctx(id, rev, path));
const revDir = (id: string, rev: number) => makePath(id, `site/r${rev}`).abs;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let makeId = "", staticId = "";
beforeAll(() => {
  writeFileSync(VIDEO, "video");
  writeFileSync(ENCODED, "scrub-video");
  writeFileSync(POSTER, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const makes = new MakeStore(getStore(fixtureScope("c_scroll")));
  makeId = makes.ensure({ canvasId: "c_scroll", frameId: "f_scroll", makeType: "site", title: "Night Drive" }).id;
  staticId = makes.ensure({ canvasId: "c_scroll", frameId: "f_static", makeType: "site", title: "Plain" }).id;
});

describe("scroll build, preview, cascade, and export", () => {
  it("builds scroll rev with runtime & scrub encode, falls back on encode error, toggles plan mode, restores fresh runtime, and gates export", async () => {
    const out = await buildSiteRev(fixtureScope(), makeId, scrollSpec(), { deps });
    expect(out.version.rev).toBe(1);
    expect(encoded).toEqual([VIDEO]);
    const html1 = readFileSync(join(revDir(makeId, 1), "index.html"), "utf8");
    expect(html1).toContain('<script src="runtime/boot.js"></script>');
    expect(readFileSync(join(makePath(makeId, "site/media").abs, html1.match(/src="media\/(m-[0-9a-f]{16}\.mp4)"/)![1]!), "utf8")).toBe("scrub-video");

    const fb = await buildSiteRev(fixtureScope(), staticId, scrollSpec(), { deps: { resolveMedia, encodeScrub: async () => { throw new ScrubEncodeError("no ffmpeg"); } } });
    expect(fb.version.warnings).toContain(SCRUB_FALLBACK_WARNING);
    const fbFile = readFileSync(join(revDir(staticId, fb.version.rev), "index.html"), "utf8").match(/<video[^>]+src="media\/(m-[0-9a-f]{16}\.mp4)"/)![1]!;
    expect(readFileSync(join(makePath(staticId, "site/media").abs, fbFile), "utf8")).toBe("video");

    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "scroll" } as SitePlan);
    const r2 = await buildSiteRev(fixtureScope(), makeId, scrollSpec("static"), { deps });
    expect(existsSync(join(revDir(makeId, r2.version.rev), "runtime", "boot.js"))).toBe(true);
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "static" } as SitePlan);
    const r3 = await buildSiteRev(fixtureScope(), makeId, scrollSpec("static"), { deps });
    expect(existsSync(join(revDir(makeId, r3.version.rev), "runtime"))).toBe(false);

    // Tampered runtime fails export, restore replaces with pinned runtime & exports cleanly
    appendFileSync(join(revDir(makeId, 1), "runtime", "boot.js"), "\n/* changed */");
    await expect(exportSiteRev(makeId, 1, sharedFixtureStore())).rejects.toThrow(SiteHttpError);
    const r4 = await restoreSiteRev(fixtureScope(), makeId, { rev: r3.version.rev, restoreRev: 1 });
    expect(sha(readFileSync(join(revDir(makeId, r4.version.rev), "runtime", "boot.js")))).toBe(SCROLL_RUNTIME_STORED_HASHES["boot.js"]);
    expect((await exportSiteRev(makeId, r4.version.rev, sharedFixtureStore())).files).toEqual(expect.arrayContaining(["runtime/scrollcraft.js", "runtime/boot.js", "runtime/scrollcraft.css"]));
  });

  it("serves scroll CSP, SRI, served runtime, range/CORS scoping, and 404s tampered/static runtimes", async () => {
    const res = await get(makeId, "2", ["index.html"], { ...H, "sec-fetch-site": "cross-site", origin: "null" });
    expect([res.status, res.headers.get("content-security-policy")]).toEqual([200, SCROLL_PREVIEW_CSP]);
    const html = await res.text();
    expect(html).toContain(`<script src="runtime/scrollcraft.js" integrity="${runtimeIntegrity("scrollcraft.js")}" crossorigin="anonymous"></script>`);
    expect(html).toContain(`<script src="runtime/boot.js" integrity="${runtimeIntegrity("boot.js")}" crossorigin="anonymous"></script>`);

    const stored = readFileSync(join(revDir(makeId, 2), "runtime", "scrollcraft.js"));
    expect(sha(stored)).toBe(SCROLL_RUNTIME_STORED_HASHES["scrollcraft.js"]);
    const js = await get(makeId, "2", ["runtime", "scrollcraft.js"]);
    const served = Buffer.from(await js.arrayBuffer());
    expect([js.status, js.headers.get("access-control-allow-origin"), sha(served)]).toEqual([200, "*", SCROLL_RUNTIME_SERVED_HASHES["scrollcraft.js"]]);
    expect(served.equals(stored)).toBe(false);

    const video = readFileSync(join(revDir(makeId, 2), "index.html"), "utf8").match(/src="media\/(m-[0-9a-f]{16}\.mp4)"/)![1]!;
    const vRange = await get(makeId, "2", ["media", video], { ...H, range: "bytes=0-3" });
    expect([vRange.status, vRange.headers.get("access-control-allow-origin"), vRange.headers.get("access-control-allow-credentials")]).toEqual([206, "*", null]);

    const head = (path: string[]) => preview.HEAD(new Request(`${BASE}/makes/site/${makeId}/2/${path.join("/")}`, { method: "HEAD", headers: H }), pctx(makeId, "2", path));
    expect((await head(["runtime", "scrollcraft.js"])).headers.get("access-control-allow-origin")).toBeNull();
    expect((await head(["media", video])).headers.get("access-control-allow-origin")).toBeNull();
    expect((await get(makeId, "2", ["runtime", "scrollcraft.css"])).headers.get("access-control-allow-origin")).toBeNull();

    writeFileSync(join(makePath(makeId, "site/media").abs, "m-00000000000000aa.mp4"), "other");
    expect((await get(makeId, "2", ["media", "m-00000000000000aa.mp4"])).headers.get("access-control-allow-origin")).toBeNull();
    writeFileSync(join(makePath(makeId, "site/media").abs, "m-00000000000000bb.mp4"), "text");
    appendFileSync(join(revDir(makeId, 2), "index.html"), `<p data-note="media/m-00000000000000bb.mp4">src="media/m-00000000000000bb.mp4"</p>`);
    expect((await get(makeId, "2", ["media", "m-00000000000000bb.mp4"])).headers.get("access-control-allow-origin")).toBeNull();

    for (const [rev, path] of [["1", ["runtime", "boot.js"]], ["1", ["runtime", "scrollcraft.js"]], ["2", ["runtime", "evil.js"]], ["2", ["index.js"]], ["3", ["runtime", "scrollcraft.js"]]] as [string, string[]][])
      expect((await get(makeId, rev, path)).status).toBe(404);
    expect((await get(makeId, "3", ["index.html"])).headers.get("content-security-policy")).toBe(SITE_PREVIEW_CSP);
  });

  it("keeps unlayered utility color correction across scroll rebuild, text edit, and section rebuild", async () => {
    const id = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: "f_cascade", makeType: "site", title: "Provenance" }).id;
    const hero = (label: string) => `<section class="bg-[#0E0B0A] text-[#EEEDE8]"><a href="#cellar" class="rounded-full bg-[#EEEDE8] text-[#111111]">${label}</a></section>`;
    const spec = { title: "Provenance", lang: "en", mode: "static" as const, palette: ["#0E0B0A", "#EEEDE8", "#111111"], fontItemIds: [], pages: [{ path: "index", title: "Provenance", sections: [{ key: "onboarding", name: "Onboarding", html: hero("Go") }, { key: "cellar", name: "Cellar", html: `<section id="cellar"><h2>Cellar</h2></section>` }] }] };
    const CORRECTED = (c: string) => /:where\(a\) \{ color: revert-layer; \}\nbutton, input, select, textarea \{ font: revert-layer; color: revert-layer; \}/.test(c);
    const LAYERED = (c: string) => /@layer utilities \{[\s\S]*\.text-\\\[\\#111111\\\] \{\n\s+color: #111111;/.test(c);
    const r = (rev: number, f: string) => readFileSync(join(revDir(id, rev), f), "utf8");

    writeSitePlan(id, { ...EMPTY_PLAN, mode: "static" } as SitePlan);
    const r1 = await buildSiteRev(fixtureScope(), id, spec);
    expect(CORRECTED(r(1, "styles.css"))).toBe(false);
    writeSitePlan(id, { ...EMPTY_PLAN, mode: "scroll" } as SitePlan);
    await buildSiteRev(fixtureScope(), id, r1.state.spec!, { expectRev: 1 });
    expect([CORRECTED(r(2, "styles.css")), LAYERED(r(2, "styles.css"))]).toEqual([true, true]);
    const aId = /<a data-stash-id="(s0[0-9a-z]+)"/.exec(r(2, "index.html"))![1]!;
    await editSiteRev(fixtureScope(), id, { rev: 2, edits: [{ op: "text", page: "index", stashId: aId, text: "Open" }] });
    expect(r(3, "styles.css")).toBe(r(2, "styles.css"));
    await rebuildSectionRev(fixtureScope(), id, { rev: 3, key: "onboarding", html: hero("Let's go") });
    expect([CORRECTED(r(4, "styles.css")), LAYERED(r(4, "styles.css"))]).toEqual([true, true]);
  });
});

describe("canvas scroll frames, plan scroll roles, and agent mode", () => {
  const placed = { scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, orderIndex: "a0" };
  const frame = (id: string, top: number): FrameNode => ({ ...placed, id, name: id, type: "frame", parentId: null, makeType: "site", presetId: "site-desktop", left: 720, top, width: 1440, height: 900, background: "#0E0E0E", makeId: null, page: 0 }) as FrameNode;
  const text = (id: string, parentId: string, cy: number, t: string, orderIndex = "a1"): NativeNode => ({ ...placed, orderIndex, id, name: id, parentId, type: "text", left: 720, top: cy, width: 720, height: 90, text: t, fontFamily: "Inter", fontItemId: null, fontSize: 64, fontWeight: 600, fontStyle: "normal", lineHeight: 1.1, letterSpacing: 0, color: "#FDFDFD", align: "left" }) as NativeNode;
  const video = (id: string, parentId: string, cy: number, w: number, h: number): NativeNode => ({ ...placed, orderIndex: "a0", id, name: "Drive", parentId, type: "layer", left: 720, top: cy, width: w, height: h, itemId: "v_1", itemKind: "video", part: null, media: { root: "library", path: "v.mp4" }, mediaKind: "video", fit: "cover", role: null, radius: 0 }) as NativeNode;
  const frames = [
    { frame: frame("hero", 450), children: [text("h", "hero", 450, "Night Drive")] },
    { frame: frame("drive", 1500), children: [video("v", "drive", 1500, 1440, 900), text("d1", "drive", 1300, "Lights", "a1"), text("d2", "drive", 1600, "Gone", "a2")] },
    { frame: frame("words", 2500), children: [text("w", "words", 2500, "Slow down")] },
    { frame: frame("outro", 3500), children: [text("o", "outro", 3400, "Fin"), video("small", "outro", 3700, 300, 200)] },
  ];

  it("assigns roles, builds sanitized scroll attributes, and sets cue 0 on first-section acts", async () => {
    expect(frames.map((f, i) => scrollRole(f.frame, f.children, i === 0))).toEqual(["flow", "scrub", "pin", "flow"]);
    const spec = siteSpecFromFrames({ title: "Night Drive", frames, mode: "scroll" });
    const [hero, drive, words, outro] = spec.pages[0]!.sections.map((s) => s.html) as [string, string, string, string];
    expect(hero).toMatch(/<h1 data-sc-in class=/);
    expect(drive).toContain('<img class="sc-stage__poster" src="stash:v_1" alt=""><video data-sc-scrub muted playsinline src="stash:v_1"></video>');
    expect(drive.match(/<video/g)).toHaveLength(1);
    expect(words).toContain('data-sc-kinetic="lines" data-sc-cue="0.12"');
    expect(outro).toMatch(/<video data-sc-in class=[^>]+autoplay muted loop playsinline>/);
    expect(JSON.stringify(siteSpecFromFrames({ title: "Night Drive", frames }))).not.toContain("data-sc-");

    const firstAct = siteSpecFromFrames({ title: "Night Drive", frames: [frames[1]!, frames[2]!], mode: "scroll" }).pages[0]!.sections.map((s) => s.html);
    expect(firstAct[0]!.match(/data-sc-cue="[^"]*"/g)).toEqual(['data-sc-cue="0"', 'data-sc-cue="0"']);
    expect(firstAct[1]).toContain('data-sc-cue="0.12"');

    const id = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: "f_canvas", makeType: "site", title: "Canvas" }).id;
    const out = await buildSiteRev(fixtureScope(), id, spec, { source: "canvas", deps });
    expect(out.version.warnings.filter((w) => /scroll attribute/.test(w))).toEqual([]);
    const html = readFileSync(join(revDir(id, out.version.rev), "index.html"), "utf8");
    for (const a of ['data-sc-act="scrub"', 'data-sc-act="pin"', "data-sc-scrub", 'data-sc-kinetic="lines"', "data-sc-in", 'data-sc-cue="0.12"']) expect(html).toContain(a);
  });

  it("names the classes the runtime's stylesheet overrides on a picture or a film, on a page with scroll scenes only", async () => {
    const html = `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage"><img src="stash:v_1" alt="" class="hidden md:block w-[60vw] max-w-none"><video src="stash:v_1" class="motion-reduce:hidden max-w-full"></video><img src="stash:v_1" alt="" class="hidden! motion-reduce:block! max-w-none! md:max-w-[80vw]!"><p class="hidden md:block max-w-md">Words</p></div></section>`;
    const warned = async (mode: "static" | "scroll") => {
      const id = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: `f_lost_${mode}`, makeType: "site", title: "Lost" }).id;
      const spec = { ...scrollSpec(mode), pages: [{ path: "index", title: "Home", sections: [{ name: "Scene", html }] }] };
      return (await buildSiteRev(fixtureScope(), id, spec, { deps })).version.warnings.filter((w) => w.includes("on a picture or a film does nothing"));
    };
    expect(await warned("scroll")).toEqual([expect.stringMatching(/^page "index": hidden, max-w-none, motion-reduce:hidden on a picture .* such as hidden!, or put it on an element around the picture$/)]);
    expect(await warned("static")).toEqual([]);
  });

  it("stores plan scroll roles out-of-band with digest guard, supports inline roles, and gates scroll rules/mode", () => {
    const OldPlanSchema = SitePlanSchema.extend({ sections: z.array(SitePlanSectionSchema.omit({ scrollRole: true })) });
    const sec = (key: string, scrollRole?: "scrub" | "pin" | "flow") => ({ key, type: "hero" as const, name: key, brief: "", refs: [], ...(scrollRole ? { scrollRole } : {}) });
    const id = new MakeStore(getStore(fixtureScope("c_scroll"))).ensure({ canvasId: "c_scroll", frameId: "f_roles", makeType: "site", title: "Roles" }).id;
    const planFile = makePath(id, "site/plan.json").abs;
    const p = { ...EMPTY_PLAN, mode: "scroll", sections: [sec("hero", "scrub"), sec("body")] } as SitePlan;
    expect(OldPlanSchema.safeParse(p).success).toBe(false);
    writeSitePlan(id, p);
    expect(OldPlanSchema.safeParse(JSON.parse(readFileSync(planFile, "utf8"))).success).toBe(true);
    expect(readSitePlan(id).sections.map((s) => s.scrollRole)).toEqual(["scrub", undefined]);
    const oldText = readFileSync(planFile, "utf8");
    writeSitePlan(id, { ...p, sections: [sec("hero", "pin"), { ...sec("body", "flow"), name: "Renamed" }] } as SitePlan);
    writeFileSync(planFile, oldText);
    expect(readSitePlan(id).sections.map((s) => s.scrollRole)).toEqual([undefined, undefined]);
    writeFileSync(planFile, JSON.stringify({ ...EMPTY_PLAN, sections: [sec("hero", "pin")] }));
    expect(readSitePlan(id).sections[0]?.scrollRole).toBe("pin");

    const basePlan = { ...EMPTY_PLAN, sections: [{ key: "hero", type: "hero" as const, name: "Hero", brief: "", refs: [], scrollRole: "scrub" as const }] } as SitePlan;
    expect(buildMessage(basePlan, { frameId: "f1", title: "T" })).not.toMatch(/mode "scroll"|scroll act/);
    const scMsg = buildMessage({ ...basePlan, mode: "scroll" }, { frameId: "f1", title: "T" });
    for (const line of SCROLL_RULES) expect(scMsg).toContain(line);
    expect(scMsg).toContain('with frameId f1, mode "scroll"');
    expect(scMsg).toContain("· scroll act scrub ·");
    expect(rebuildMessage({ ...basePlan, mode: "scroll" }, "hero", { makeId: "m", rev: 1 })).toContain(SCROLL_RULES[0]);
    expect(siteModeOf([{ sections: [{ html: `<p data-sc-in>x</p>` }] }])).toBe("scroll");
    expect(siteModeOf([{ sections: [{ html: `<p>data-sc-act="pin"</p>` }] }])).toBe("static");
  });
});
