// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { repoRoot } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";
import { MOTION_FONTS, motionFonts, motionPage } from "@stash/maker/motion-studio";
import type { MotionStudioSpec } from "@stash/schema";
import { fontsLeftBehind } from "../../../../../packages/maker/src/motion-studio/fonts";
import { launchSiteBrowser } from "../../../../../packages/maker/test/site-browser";
import { exportProject, mp4Stream } from "@/agent-server/motion/exports";
import { fontUrls } from "@/agent-server/motion/fonts";
import { readVersion } from "@/agent-server/motion/projects";
import { informed, project, removeTemps, scope, send, spec, temp, tempStores } from "./kit";

tempStores("motion-fonts"); afterEach(removeTemps);
/** Narrow letters: a font with letters of one width shows them about twice as wide as Inter does. */
const piece = (words = "illi illi illi", family = "Inter, monospace", html = '<p data-part="line" data-slot="words"></p>'): MotionStudioSpec => ({
  ...spec(), html, styles: { line: { position: "absolute", left: 20, top: 40, width: 600, height: 80, fontSize: 60, fontWeight: 600, color: "#000000", fontFamily: family } },
  fit: { line: { mode: "shrink" } }, splits: {}, tracks: [], slots: html.includes("data-slot") ? [{ id: "words", kind: "text", value: words }] : [], markers: [],
});
const files = (s: MotionStudioSpec) => motionFonts(s).map((f) => f.file);

it("takes the files a piece needs for its words, and those of the font shown in place of a family it cannot carry", () => {
  expect(files(piece())).toEqual(["inter-latin-wght-normal.woff2"]);
  expect(files(piece("Łódź"))).toEqual(["inter-latin-ext-wght-normal.woff2", "inter-latin-wght-normal.woff2"]);
  expect(files(piece("x", "Georgia, 'Inter Variable'", '<p data-part="line">Now <em>here</em></p>'))).toEqual(["inter-latin-wght-normal.woff2", "inter-latin-wght-italic.woff2"]);
  expect(files(piece("x", "Interstate, Helvetica, sans-serif"))).toEqual(["inter-latin-wght-normal.woff2"]);
  expect(files(piece("x", "sans-serif"))).toEqual([]);
  expect(files({ ...piece("x", "serif"), brand: { name: "Ελλάδα", colors: {}, fonts: { display: { stack: "Inter" } } } })).toEqual(["inter-greek-wght-normal.woff2", "inter-latin-wght-normal.woff2"]);
});
/** A headline in one font and a line in another. */
const two = (headline: string, line: string, over: Partial<MotionStudioSpec["styles"][string]> = {}): MotionStudioSpec => {
  const s = piece("illi illi", line); return { ...s, html: `<h1 data-part="head" data-slot="head"></h1>${s.html}`, styles: { ...s.styles, head: { ...s.styles.line, top: 200, fontFamily: headline, ...over } }, fit: { ...s.fit, head: { mode: "shrink" } }, slots: [...s.slots, { id: "head", kind: "text", value: "Half off" }] };
};
it("takes no file of a family, a style or a script that no part shows", () => {
  expect(files(two("Futura, League Spartan", "'Playfair Display', serif"))).toEqual(["league-spartan-latin-wght-normal.woff2", "playfair-display-latin-wght-normal.woff2"]);
  // Italic is of the part that has it, or that it is inside of. League Spartan has no such file.
  expect(files(two("League Spartan", "Playfair Display", { fontStyle: "italic" }))).toEqual(["league-spartan-latin-wght-normal.woff2", "playfair-display-latin-wght-normal.woff2"]);
  expect(files(two("Playfair Display", "JetBrains Mono", { fontStyle: "italic" }))).toEqual(["playfair-display-latin-wght-normal.woff2", "playfair-display-latin-wght-italic.woff2", "jetbrains-mono-latin-wght-normal.woff2"]);
  const inside = two("Inter", "JetBrains Mono"), nested = { ...inside, html: '<h1 data-part="head">Half <em>off</em></h1><p data-part="line">Now</p>', slots: [] };
  expect(files(nested)).toEqual(["inter-latin-wght-normal.woff2", "inter-latin-wght-italic.woff2", "jetbrains-mono-latin-wght-normal.woff2"]);
  expect(files({ ...nested, html: nested.html.replaceAll("em>", "span>"), splits: { line: { by: "characters" } }, styles: { ...nested.styles, "line.1": { fontStyle: "italic" } } })).toEqual(["inter-latin-wght-normal.woff2", "jetbrains-mono-latin-wght-normal.woff2", "jetbrains-mono-latin-wght-italic.woff2"]);
  // The second of a stack is there for the letters the first lacks.
  expect(files(piece("Zażółć", "League Spartan, Inter, sans-serif"))).toEqual(["league-spartan-latin-ext-wght-normal.woff2", "league-spartan-latin-wght-normal.woff2"]);
  expect(files(piece("Привет", "League Spartan, Inter, sans-serif"))).toEqual(["inter-cyrillic-wght-normal.woff2", "league-spartan-latin-wght-normal.woff2"]);
  // Also when the stack does not name one that has them.
  expect(files(piece("Привет", "League Spartan, sans-serif"))).toEqual(["inter-cyrillic-wght-normal.woff2", "league-spartan-latin-wght-normal.woff2"]);
  const kin = two("Playfair Display", "Inter"), child = { ...kin, html: '<p data-part="line">Now <em data-part="child">here</em></p><h1 data-part="head">Buy</h1>', slots: [] };
  for (const fontFamily of ["inherit", "unset"]) expect(files({ ...child, styles: { ...child.styles, child: { fontFamily } } })).toEqual(["inter-latin-wght-normal.woff2", "inter-latin-wght-italic.woff2", "playfair-display-latin-wght-normal.woff2"]);
  const turkish = piece("x", "Playfair Display", '<p data-part="line" lang="tr">izmir</p>'); expect(files(turkish)).toEqual(["playfair-display-latin-ext-wght-normal.woff2", "playfair-display-latin-wght-normal.woff2"]);
  expect(files({ ...turkish, html: turkish.html.replace("tr", "en") })).toEqual(["playfair-display-latin-wght-normal.woff2"]);
  expect(fontsLeftBehind(two("Futura, League Spartan", "Futura, Playfair Display")).map((f) => f.instead)).toEqual(["Playfair Display", "League Spartan"]);
});
it("writes the same font rules as before for a piece in Inter", () => {
  const page = motionPage(piece("x", "Inter, sans-serif", '<p data-part="line">Now <em>here</em></p>'), { "family:inter-latin-normal": "data:a", "family:inter-latin-italic": "data:b" });
  const range = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
  expect([...page.matchAll(/@font-face\{font-family:"[\w-]+-font-inter";src:url\("data:\w"\)[^;]*;(.*?)\}/g)].map((m) => m[1])).toEqual(["normal", "italic"].map((s) => `font-weight:100 900;font-style:${s};font-display:block;unicode-range:${range}`));
  expect(page).not.toContain("font-synthesis");
});
it("lists every font as its package has it", () => {
  for (const f of MOTION_FONTS) {
    const at = (...p: string[]) => join(repoRoot(), "apps", "web", "node_modules", ...f.package.split("/"), ...p), css = readFileSync(at("wght.css"), "utf8"), slanted = f.ending.italic === undefined ? undefined : readFileSync(at("wght-italic.css"), "utf8");
    expect(readFileSync(at(f.licenceFile), "utf8")).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect([...css.matchAll(/files\/(\S+?)\).*?unicode-range: (.*?);/gs)].map((m) => [m[1], m[2]])).toEqual(f.scripts.map((s) => [`${s.file}${f.ending.normal}`, s.range]));
    if (slanted) expect([...slanted.matchAll(/files\/(\S+?)\).*?unicode-range: (.*?);/gs)].map((m) => [m[1], m[2]])).toEqual(f.scripts.map((s) => [`${s.file}${f.ending.italic}`, s.range]));
    expect(new Set([...(css + (slanted ?? "")).matchAll(/font-weight: (.*?);/g)].map((m) => m[1]))).toEqual(new Set([f.weight.join(" ")]));
    expect(existsSync(at("wght-italic.css")), `${f.family} italic`).toBe(f.ending.italic !== undefined);
    for (const s of f.scripts) for (const end of Object.values(f.ending)) expect(existsSync(at("files", s.file + end)), s.file + end).toBe(true);
  }
});

describe.skipIf(!resolveFfmpeg() || !resolveChromium())("a piece in a font it carries", () => {
  /** How far right the ink of a picture goes. */
  async function inkEnd(picture: Buffer): Promise<number> {
    const { data, info } = await sharp(picture).greyscale().raw().toBuffer({ resolveWithObject: true });
    for (let x = info.width - 1; x >= 0; x--) for (let y = 40; y < 120; y++) if (data[y * info.width + x]! < 110) return x;
    return -1;
  }
  it("shows Inter in the preview, the HTML file on its own and the MP4", async () => {
    const p = project(), browser = await launchSiteBrowser();
    expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: piece() })).text).toContain("revision 1");
    try {
      const shot = async (load: (page: Awaited<ReturnType<typeof browser.newPage>>) => Promise<unknown>, ready: string) => {
        const context = await browser.newContext({ viewport: { width: 640, height: 360 }, offline: true }), page = await context.newPage();
        await load(page); await page.evaluate(ready);
        const loaded = await page.evaluate("[...document.fonts].map((f) => f.status)"), end = await inkEnd(await page.screenshot());
        await context.close();
        return { loaded, end };
      };
      const stored = readVersion(scope(), p.id, 1), wait = "window.__motion.ready()", fallback = await shot((g) => g.setContent(motionPage(stored.spec, {})), wait);
      const preview = await shot((g) => g.setContent(motionPage(stored.spec, stored.urls)), wait), file = join(temp(), "piece.html"), html = exportProject(scope(), p.id, 1, "html");
      writeFileSync(file, html.parts[0]!);
      const page = await shot((g) => g.goto(pathToFileURL(file).href), "player.ready()");
      expect(preview.loaded).toEqual(["loaded"]); expect(page).toEqual(preview); expect(fallback.end - preview.end).toBeGreaterThan(100);

      expect(Math.abs((await inkEnd(await mp4Frame(p.id))) - preview.end)).toBeLessThanOrEqual(1);
    } finally { await browser.close(); }
  }, 90_000);
  /** The first frame of a project's MP4. */
  async function mp4Frame(id: string): Promise<Buffer> {
    const out: Buffer[] = []; let film = false;
    for await (const part of await mp4Stream(scope(), id, 1, AbortSignal.timeout(60_000))) { if (film) out.push(Buffer.from(part)); else film = Buffer.from(part).includes('"type":"file"'); }
    const mp4 = join(temp(), "piece.mp4"); writeFileSync(mp4, Buffer.concat(out));
    return execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-i", mp4, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"]);
  }
  /** A page of its own for each piece: a player left in a page would go on with elements that are gone. */
  async function shown(browser: Awaited<ReturnType<typeof launchSiteBrowser>>, html: string) {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 }, offline: true });
    await page.setContent(html); await page.evaluate("window.__motion.ready()"); return page;
  }
  /** How far the left edge of a letter leans to the right, in degrees. */
  async function lean(picture: Buffer): Promise<number> {
    const { data, info } = await sharp(picture).greyscale().raw().toBuffer({ resolveWithObject: true }), rows: [number, number][] = [];
    for (let y = 40; y < 120; y++) for (let x = 0; x < info.width; x++) if (data[y * info.width + x]! < 110) { rows.push([y, x]); break; }
    const [y1, x1] = rows[Math.floor(rows.length * 0.1)]!, [y2, x2] = rows[Math.floor(rows.length * 0.9)]!;
    return (Math.atan2(x1 - x2, y2 - y1) * 180) / Math.PI;
  }
  it("draws each family in letters of its own, also when a family that cannot travel stands before it", async () => {
    const browser = await launchSiteBrowser();
    try {
      const ends: number[] = [], end = async (s: MotionStudioSpec, urls: Record<string, string>) => { const page = await shown(browser, motionPage(s, urls)), x = await inkEnd(await page.screenshot()); await page.close(); return x; };
      for (const f of MOTION_FONTS) {
        const s = piece("Hamburg ill", `Futura, '${f.family}', ${f.family === "JetBrains Mono" ? "serif" : "monospace"}`), own = await end(s, fontUrls(s));
        expect(Math.abs(own - (await end(s, {}))), `${f.family} against the fallback`).toBeGreaterThan(15); ends.push(own);
      }
      for (const [i, a] of ends.entries()) for (const b of ends.slice(i + 1)) expect(Math.abs(a - b), ends.join()).toBeGreaterThan(2);
    } finally { await browser.close(); }
  }, 60_000);
  it("leans the upright letters of a font with no italic, the same in the preview, the HTML file and the MP4", async () => {
    const p = project(), s = piece("I", "League Spartan, sans-serif"), slanted = { ...s, styles: { line: { ...s.styles.line, fontStyle: "italic" as const } } }, browser = await launchSiteBrowser();
    expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: slanted })).text).toContain("revision 1");
    try {
      const stored = readVersion(scope(), p.id, 1); expect(Math.abs(await lean(await (await shown(browser, motionPage(s, fontUrls(s)))).screenshot()))).toBeLessThan(1);
      const page = await shown(browser, motionPage(stored.spec, stored.urls)), angle = await lean(await page.screenshot());
      expect(angle).toBeGreaterThan(11); expect(angle).toBeLessThan(17);
      // A page may forbid it for itself, and an exported piece can stand in such a page.
      await page.addStyleTag({ content: "*{font-synthesis:none}" }); expect(await lean(await page.screenshot())).toBeCloseTo(angle, 5);
      const file = join(temp(), "piece.html"); writeFileSync(file, exportProject(scope(), p.id, 1, "html").parts[0]!);
      await page.goto(pathToFileURL(file).href); await page.evaluate("player.ready()"); expect(await lean(await page.screenshot())).toBeCloseTo(angle, 5);
      expect(Math.abs((await lean(await mp4Frame(p.id))) - angle)).toBeLessThan(2);
      expect(String(exportProject(scope(), p.id, 1, "react").parts[0])).toContain(".sm-stage *{font-synthesis-style:auto}");
    } finally { await browser.close(); }
  }, 90_000);
  it("exports two families with both licences and nothing of the others, and asks the network for nothing", async () => {
    const p = project(), browser = await launchSiteBrowser(), owners = ["The League Spartan Project Authors", "The Playfair Display Project Authors"], limits = { html: 1e8, reactFile: 10, reactFolder: 1e8 };
    expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: two("League Spartan, Inter", "Playfair Display, serif") })).text).toContain("revision 1");
    const html = String(exportProject(scope(), p.id, 1, "html").parts[0]), react = String(exportProject(scope(), p.id, 1, "react").parts[0]), zip = Buffer.concat(exportProject(scope(), p.id, 1, "react", limits).parts.map((x) => Buffer.from(x as Uint8Array))).toString("latin1");
    for (const text of [html, react, zip]) { for (const o of owners) expect(text).toContain(o); expect(text).not.toContain("The Inter Project Authors"); }
    for (const n of ["LICENSE-League-Spartan.txt", "LICENSE-Playfair-Display.txt"]) expect(zip).toContain(n);
    // Two Latin files of 24 and 38 KB, a third more as text, with the player around them.
    for (const text of [html, react]) { expect(text.match(/data:font\/woff2;base64,/g)).toHaveLength(2); expect(Buffer.byteLength(text)).toBeLessThan(180_000); }
    try {
      const page = await browser.newPage(), asked: string[] = [], file = join(temp(), "piece.html"); page.on("request", (r) => { if (!r.url().startsWith("data:")) asked.push(new URL(r.url()).protocol); });
      writeFileSync(file, html); await page.goto(pathToFileURL(file).href); await page.evaluate("player.ready()");
      expect(await page.evaluate("[...document.fonts].map((f) => f.status)")).toEqual(["loaded", "loaded"]); expect(asked).toEqual(["file:"]);
    } finally { await browser.close(); }
  }, 60_000);
  it("names no family that the piece does not carry, in the preview page or in an export", async () => {
    const p = project(), wished = { ...piece("illi illi illi", "'Quill Grotesk', Arial, monospace"), brand: { name: "Marl", colors: {}, fonts: { display: { stack: "Trebuchet MS, serif" } } } };
    const sent = await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: wished });
    expect(sent.text).toContain('the font "Quill Grotesk" cannot travel with the piece, so Inter is shown instead');
    const stored = readVersion(scope(), p.id, 1), folder = Buffer.concat(exportProject(scope(), p.id, 1, "react", { html: 1e8, reactFile: 10, reactFolder: 1e8 }).parts.map((x) => Buffer.from(x as Uint8Array))).toString("latin1");
    expect(stored.spec.styles.line!.fontFamily).toBe("'Quill Grotesk', Arial, monospace");
    for (const text of [motionPage(stored.spec, stored.urls), String(exportProject(scope(), p.id, 1, "html").parts[0]), String(exportProject(scope(), p.id, 1, "react").parts[0]), folder]) {
      expect(text).not.toMatch(/Quill|Arial|Trebuchet/i); expect(text).toMatch(/font-family:\\?"[\w-]+-font-inter\\?",monospace/);
    }
  });
  it("carries the licence with the font in every kind of export", async () => {
    const p = project(), licence = "This Font Software is licensed under the SIL Open Font License, Version 1.1.";
    expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: piece() })).text).toContain("revision 1");
    for (const kind of ["html", "react"] as const) { const text = String(exportProject(scope(), p.id, 1, kind).parts[0]); expect(text).toContain(licence); expect(text).toContain("data:font/woff2;base64,"); }
    const zip = Buffer.concat(exportProject(scope(), p.id, 1, "react", { html: 1e8, reactFile: 10, reactFolder: 1e8 }).parts.map((x) => Buffer.from(x as Uint8Array))).toString("latin1");
    expect(zip).toContain("LICENSE-Inter.txt"); expect(zip).toContain(licence);
  });
});
it("gives the preview the font inside the page itself", () => { expect(Object.values(fontUrls(piece())).every((u) => u.startsWith("data:font/woff2;base64,"))).toBe(true); });
