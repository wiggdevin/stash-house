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
it("lists every font as its package has it", () => {
  for (const f of MOTION_FONTS) {
    const at = (...p: string[]) => join(repoRoot(), "apps", "web", "node_modules", ...f.package.split("/"), ...p), css = readFileSync(at("wght.css"), "utf8");
    expect(readFileSync(at(f.licenceFile), "utf8")).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect([...css.matchAll(/files\/(\S+?)\).*?unicode-range: (.*?);/gs)].map((m) => [m[1], m[2]])).toEqual(f.scripts.map((s) => [`${s.file}${f.ending.normal}`, s.range]));
    for (const s of f.scripts) for (const end of Object.values(f.ending)) expect(existsSync(at("files", s.file + end)), s.file + end).toBe(true);
  }
});

describe.skipIf(!resolveFfmpeg() || !resolveChromium())("a piece in Inter", () => {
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

      const out: Buffer[] = []; let film = false;
      for await (const part of await mp4Stream(scope(), p.id, 1, AbortSignal.timeout(60_000))) { if (film) out.push(Buffer.from(part)); else film = Buffer.from(part).includes('"type":"file"'); }
      const mp4 = join(temp(), "piece.mp4"); writeFileSync(mp4, Buffer.concat(out));
      const frame = execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-i", mp4, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"]);
      expect(Math.abs((await inkEnd(frame)) - preview.end)).toBeLessThanOrEqual(1);
    } finally { await browser.close(); }
  }, 90_000);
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
