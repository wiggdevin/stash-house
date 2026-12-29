// @vitest-environment node
import { expect, it, vi } from "vitest";
import { AGENT_TOOL_INPUTS, SITE_READ_MAX_BYTES, SITE_REVIEW_VIEWS } from "@stash/schema";
import type { ImageResult } from "@stash/agent/tools";
import type { PageLike } from "@stash/maker/export";
import { positionSite } from "@/maker/site/position";
import { launchSiteBrowser } from "../../../../../packages/maker/test/site-browser";
import { setup, T, D, host, origin, broken } from "./scroll-lab";
vi.mock("@/library/server/export/make-export", () => ({ exportMake: vi.fn() }));
const { POST } = await import("@/app/api/makes/[makeId]/export/route");
const { exportMake } = await import("@/library/server/export/make-export");

const pin =
  '<section data-sc-act="pin" data-sc-span="2"><div class="sc-stage" data-sc-stage>' +
  '<p data-sc-cue="0 0.3">One</p><p data-sc-cue="0.3 0.6">Two</p><p data-sc-cue="0.6">Three</p>' +
  '<b data-sc-count="0 1200" data-sc-count-at="0 1" data-sc-count-linear>0</b></div></section><div class="w-[425px]">Wide</div>';

it("samples the built pin at 1440 and 390 with the checks kept for built work", async () => {
  const f = setup();
  await f.write(pin);
  for (const width of [1440, 390]) {
    const input = AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width, act: 0, progress: 0.5 } });
    const result = (await T.view_frame(f.ctx, input)) as ImageResult;
    expect(result.meta).toMatchObject({
      siteViewsLeft: SITE_REVIEW_VIEWS - (width === 1440 ? 1 : 2),
      shown: [
        {
          site: {
            viewport: width,
            progress: 0.5,
            counts: ["600"],
            scrollWidth: Math.max(width, 425),
            ...(width === 390 ? { overflow: "index overflows 390 by 35 px" } : {}),
          },
        },
      ],
    });
    expect(result.images).toHaveLength(1);
  }
  for (let i = 2; i < SITE_REVIEW_VIEWS; i++) await T.view_frame(f.ctx, { frameIds: [f.frameId] });
  await expect(T.view_frame(f.ctx, { frameIds: [f.frameId] })).rejects.toThrow(/at most/);
}, 30000);

it("targets a later act, returns every count and skips a missing act", async () => {
  const f = setup();
  await f.write(
    pin +
      '<section data-sc-act="pin" data-sc-span="2"><div class="sc-stage" data-sc-stage>' +
      '<b data-sc-count="0 100" data-sc-count-at="0 1" data-sc-count-linear>0</b>' +
      '<b data-sc-count="0 200" data-sc-count-at="0 1" data-sc-count-linear>0</b></div></section>',
  );
  const view = (act: number) =>
    T.view_frame(f.ctx, { frameIds: [f.frameId], site: { act, progress: 0.75 } }) as Promise<ImageResult>;
  expect((await view(1)).meta).toMatchObject({ shown: [{ site: { progress: expect.closeTo(0.75, 3), counts: ["75", "150"] } }] });
  const missing = await view(2);
  expect(missing.images).toHaveLength(0);
  expect(missing.meta).toMatchObject({ skipped: [{ reason: expect.stringContaining("no active scroll act") }] });
}, 30000);

it("rejects invalid widths, progress, mixed motion and multiple site frames", () => {
  for (const site of [{ width: 500 }, { act: 1 }, { progress: 0 }, { act: -1, progress: 0 }, { act: 0, progress: 1.1 }])
    expect(AGENT_TOOL_INPUTS.view_frame.safeParse({ frameIds: ["f"], site }).success).toBe(false);
  for (const input of [{ frameIds: ["f"], timesMs: [0] }, { frameIds: ["a", "b"] }])
    expect(AGENT_TOOL_INPUTS.view_frame.safeParse({ ...input, site: { width: 390 } }).success).toBe(false);
});

it("warns about child dwell and drift, flow span and the pan end offset", async () => {
  const f = setup();
  const out = String(
    await f.write(
      '<section data-sc-act="flow" data-sc-span="2"><p data-sc-dwell="0.5" data-sc-drift="#123456">A</p></section><section data-sc-act="pan"><div class="sc-stage" data-sc-stage><div data-sc-pan="2">B</div></div></section>',
    ),
  );
  for (const word of ["data-sc-dwell", "data-sc-drift", "data-sc-span", "-3", "overflow"]) expect.soft(out).toContain(word);
});

it("refuses PNG before a blank output can be recorded", async () => {
  const f = setup();
  await f.write(pin);
  const res = await POST(
    new Request(origin + "/api/makes/" + f.makeId + "/export", {
      method: "POST",
      headers: { host, "content-type": "application/json" },
      body: JSON.stringify({ format: "png", scale: 1 }),
    }) as never,
    { params: Promise.resolve({ makeId: f.makeId }) },
  );
  expect.soft(res.status).toBe(422);
  expect.soft(await res.text()).toContain("site/export");
  expect(exportMake).not.toHaveBeenCalled();
});

it("keeps trailing text in a media-heavy plain read", async () => {
  const f = setup();
  await f.write(
    '<section data-sc-act="flow">' +
      '<img src="stash:spin" data-sc-parallax="1">'.repeat(145) +
      "<p>Last line</p></section>",
  );
  expect((await f.read(false)).at(-1)?.text).toBe("Last line");
});

it("keeps a plain read small and edits bare text beside child elements", async () => {
  const f = setup();
  await f.write('<section data-sc-act="flow"><h1>Clay,<br><span>fired slow</span>!</h1><img src="stash:spin"></section>');
  const plain = await f.read(false);
  expect.soft(JSON.stringify(plain)).not.toMatch(/resolved|data-sc-/);
  const h = plain.find((e) => e.tag === "h1")!;
  expect.soft(h).toMatchObject({ textRuns: ["Clay,", "!"] });
  await f.edit([{ op: "text", stashId: h.stashId, page: "index", run: 0, text: "Stone & sand" }]);
  await f.edit([{ op: "text", stashId: h.stashId, page: "index", run: 1, text: "?" }]);
  await expect(f.edit([{ op: "text", stashId: h.stashId, page: "index", run: 2, text: "bad" }])).rejects.toThrow(
    /listed run/,
  );
  expect(f.html()).toMatch(/Stone &amp; sand<br[^>]*><span[^>]*>fired slow<\/span>\?/);
});

it("explains the selection rule for refused media and still refuses the same id", async () => {
  const f = setup();
  await expect(f.write('<img src="stash:outside">')).rejects.toThrow(/selection.*fixed.*sent.*select.*send again.*without/i);
  expect(f.rev()).toBe(0);
});
it("names actionable scroll facts and avoids a fixed review allowance", () => {
  expect.soft(D.view_frame).not.toContain("two such checks");
  expect(D.view_frame).toMatch(/travel.*note/);
  for (const s of ['data-sc-clip-map="travel"', "100px", "mid-act", "kinetic", "0.18", "0.3", "0.1 0.55", "data-sc-pan=0"])
    expect.soft(D.build_site).toContain(s);
  for (const s of ["ids change", "read again", "classes only", "tel:", ".html"]) expect.soft(D.read_site).toContain(s);
});
it("explains literal recolor refusal without advancing the revision", async () => {
  const f = setup();
  await f.write('<p class="bg-white">White</p>');
  await expect(f.edit([{ op: "palette", recolor: [{ from: "#FFFFFF", to: "#000000" }] }])).rejects.toThrow(
    /literal.*bg-white.*revision did not move/i,
  );
  expect(f.rev()).toBe(1);
});

it("a stored poster video warns on unrelated text and still refuses touching the video", async () => {
  const f = setup();
  await f.write();
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { siteRevDir } = await import("@/maker/site/paths");
  const dir = siteRevDir(f.makeId, 1);
  const files = f.html().match(/media\/m-[a-f0-9]+\.(jpg|mp4)/g)!;
  const poster = files.find((x) => x.endsWith("jpg"))!.slice(6);
  const video = files.find((x) => x.endsWith("mp4"))!.slice(6);
  for (const name of ["index.html", "provenance.json"]) {
    const path = dir + "/" + name;
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(video, poster));
  }
  const els = await f.read();
  const result = await f.edit([
    { op: "text", page: "index", stashId: els.find((e) => e.tag === "p")!.stashId, text: "Revised" },
  ]);
  expect(String(result)).toContain("video source resolved to an image");
  expect(f.html()).toContain("Revised");
  await expect(
    f.edit([{ op: "class", page: "index", stashId: els.find((e) => e.tag === "video")!.stashId, add: ["opacity-50"] }]),
  ).rejects.toThrow(/video source/);
  const videoId = els.find(e => e.tag === "video")!.stashId;
  await f.edit([{ op: "remove_element", page: "index", stashId: els.find(e => e.tag === "img")!.stashId }]);
  expect((await f.read()).find(e => e.tag === "video")?.stashId).toBe(videoId);
  await f.edit([{ op: "insert", page: "index", html: "<p>Intro</p>", position: { before: "hero" } }]);
  expect((await f.read()).find(e => e.tag === "video")?.stashId).toBe(videoId);
  await expect(f.edit([{ op: "section", key: "hero", html: broken }])).rejects.toThrow(/video source/);
  expect(f.rev()).toBe(4);
});

it.each([120, 180])("keeps every plain read id when %i mixed runs exceed the tool budget", async (count) => {
  const f = setup();
  const paragraphs = (run: string) => "<section>" + ("<p>" + run + "<em>word</em></p>").repeat(count) + "</section>";
  await f.write(paragraphs(""));
  const baseline = (await f.read(false)).map(e => e.stashId);
  if (count === 120) expect(baseline.length).toBe(240);
  else expect(baseline.length).toBeLessThan(2 * count);
  const mixedSite = setup();
  await mixedSite.write(paragraphs("Clay, ".repeat(24)));
  const reply = String(await T.read_site(mixedSite.ctx, { frameId: mixedSite.frameId }));
  expect(Buffer.byteLength(reply)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES);
  const mixed = await mixedSite.read(false);
  expect(mixed.map(e => e.stashId)).toEqual(expect.arrayContaining(baseline));
  expect(mixed.some(e => e.tag === "p" && e.clipped && !e.textRuns)).toBe(true);
  expect((await mixedSite.read()).find(e => e.tag === "p")?.textRuns).toEqual(["Clay, ".repeat(24)]);
});

it.each([
  ["scrub", "1", 0.25, 1, /no travel/],
  ["pin", "2", 0.5, 900, null],
  ["flow", "", 0.1, 1800, /top/],
] as const)("explains measured travel for %s", async (act, span, progress, travel, note) => {
  const f = setup();
  const out = await f.write(`<section data-sc-act="${act}" ${span ? 'data-sc-span="' + span + '"' : ""}><div class="h-screen">Stage</div></section><div class="h-screen">Next</div>`);
  if (span === "1") expect.soft(String(out)).toMatch(/scrub.*jump from 0 to 1.*1.5.*flow/);
  else expect(String(out)).not.toContain("jump from 0 to 1");
  const result = await T.view_frame(f.ctx, { frameIds: [f.frameId], site: { act: 0, progress } }) as ImageResult;
  const { shown } = result.meta as { shown: { site: { travel: number; note?: string } }[] };
  expect(shown[0]!.site.travel).toBeCloseTo(travel);
  if (note) expect(shown[0]!.site.note).toMatch(note);
  else expect(shown[0]!.site.note).toBeUndefined();
}, 30000);

it.each([
  ["the scroll can only stop on whole pixels", 918, 0.53, "", "Scroll rounded to a whole pixel."],
  ["the page scrolls itself back", 2700, 0.5, "addEventListener('scroll', () => scrollTo(0, 0))", "The scene did not hold the requested position."],
] as const)("says why a scene is not where it was asked to be when %s", async (_, height, progress, script, note) => {
  const browser = await launchSiteBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    // written by hand: a built site has no scripts of its own
    await page.setContent(`<body style="margin:0"><section data-sc-act="pin" style="height:${height}px;--sc-p:0"></section><div style="height:3000px"></div><script>${script}</script></body>`);
    expect((await positionSite(page as unknown as PageLike, { width: 1440, act: 0, progress })).note).toBe(note);
  } finally { await browser.close(); }
}, 30000);

it("does not warn for explicit or default span 1.5", async () => {
  const f = setup();
  expect(String(await f.write('<section data-sc-act="pin" data-sc-span="1.5">A</section><section data-sc-act="pan">B</section>'))).not.toContain("jump from 0 to 1");
});
