// @vitest-environment node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { launchSiteBrowser } from "../../../../../packages/maker/test/site-browser";
import type { LiveRun } from "@/agent-server/state";
import type { ToolContext } from "@stash/agent/tools";
import type { SiteRead } from "@stash/schema";

const root = tempStore("thirst");
process.env.STASH_DATA_HOME = join(root, "library");
mkdirSync(process.env.STASH_DATA_HOME);
writeFileSync(
  join(root, "library", "library.json"),
  JSON.stringify({ version: 1, generated: "2026-12-15", boards: [], items: [] }),
);
const media = vi.hoisted(() => ({ dir: "" }));
media.dir = root;
for (const ext of ["jpg", "mp4"]) writeFileSync(join(root, "spin." + ext), "fixture");
vi.mock("@/maker/site/resolve", async (orig) => ({
  ...(await orig<object>()),
  resolveSiteMedia: (ref: { part: string | null }, _find: unknown, _store: unknown, slot: string) => ({
    file: join(media.dir, ref.part === "cover" || slot === "image" ? "spin.jpg" : "spin.mp4"),
    bytes: 7,
  }),
}));
export const { getStore, MakeStore, makePath } = await import("@stash/data");
export const { createCanvasDoc, createFrame, getFrame, LOCAL, setFrameMake } = await import("@stash/doc");
export const { TOOL_HANDLERS: T, TOOL_DESCRIPTIONS: D, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const { SITE_MAKER_TOOL_INPUTS } = await import("@stash/schema");
const state = await import("@/app/api/makes/[makeId]/site/route");
const build = await import("@/app/api/makes/[makeId]/site/build/route");
const change = await import("@/app/api/makes/[makeId]/site/change/route");
const section = await import("@/app/api/makes/[makeId]/site/section/route");
const preview = await import("@/app/makes/site/[makeId]/[rev]/[[...path]]/route");
const { agentGlobals } = await import("@/agent-server/state");
export const { viewFrames } = await import("@/agent-server/view");
export const host = "127.0.0.1:5550",
  origin = "http://" + host,
  runId = "r_" + "a".repeat(32);
export const hero = `<section data-sc-act="scrub" data-sc-span="2"><div data-sc-stage class="sc-stage">
<img src="stash:spin" class="sc-stage__poster"><video data-sc-scrub src="stash:spin"></video>
<p data-sc-cue="0.14 0.44 0.25 0.25" data-sc-reveal="up">THIRST</p></div></section>`;
export const broken = hero.replace('data-sc-scrub src="stash:spin"', 'data-sc-scrub src="stash:spin#cover"');
afterEach(() => {
  agentGlobals().runs.delete(runId);
});

/** Puts a real film where a page asks for `stash:spin`; without one it gets a few bytes no browser can play. */
export const useFilm = (bytes: Uint8Array | string) => writeFileSync(join(root, "spin.mp4"), bytes);

type Tab = Awaited<ReturnType<Awaited<ReturnType<typeof launchSiteBrowser>>["newPage"]>>;
/** `atShot` runs in the page just before each picture is taken, for what a picture cannot show. `css` is served at the end of the page's own stylesheet. */
export function setup({ atShot, css: extraCss = "" }: { atShot?: (tab: Tab) => Promise<unknown>; css?: string } = {}) {
  const canvasId = "c_thirst",
    storeScope = fixtureScope(canvasId);
  const canvas = createCanvasDoc();
  const frameId = createFrame(canvas, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const makeId = new MakeStore(getStore(storeScope)).ensure({ canvasId, frameId, makeType: "site", title: "THIRST" }).id;
  setFrameMake(canvas, frameId, makeId, LOCAL);
  const newRun = (): LiveRun => ({
    agentName: "chat",
    conversationId: "lab",
    allowGeneration: false,
    maxGenerations: 0,
    generations: 0,
    push: () => {},
    runId,
    storeScope,
    scope: "canvas:" + canvasId,
    sourceItemIds: new Set(["spin"]),
    views: 8,
    tools: new Set(["view_frame", "build_site", "read_site", "change_site", "rebuild_site_section"]),
  });
  let run = newRun();
  agentGlobals().runs.set(runId, run);
  const routePreview = async (tab: Tab) => {
    await tab.route("**/*", async (route) => {
      const target = new URL(route.request().url());
      const [, , , id, rev, ...path] = target.pathname.split("/");
      const res = await preview.GET(new Request(target, { headers: { host } }) as never, {
        params: Promise.resolve({ makeId: id!, rev: rev!, path }),
      });
      const body = Buffer.concat([Buffer.from(await res.arrayBuffer()), Buffer.from(path.at(-1) === "styles.css" ? extraCss : "")]);
      await route.fulfill({
        status: res.status,
        headers: { ...Object.fromEntries(res.headers), "content-length": String(body.length) },
        body,
      });
    });
  };
  const open = async (url: string) => {
    const browser = await launchSiteBrowser();
    try {
      const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await routePreview(tab);
      await tab.goto(url);
      const bytes = await tab.screenshot({ type: "jpeg" });
      await tab.evaluate(() => scrollTo({ top: 240, behavior: "instant" }));
      await tab.waitForFunction(
        () => document.querySelector<HTMLElement>("[data-sc-act]")?.style.getPropertyValue("--sc-p") === "0.3000",
        undefined,
        { timeout: 3000 },
      );
      return { bytes, clip: await tab.locator("p").evaluate((el) => el.style.clipPath) };
    } finally {
      await browser.close();
    }
  };
  const render: typeof import("@stash/maker/export").renderPage = async (req, deps) => {
    const { renderPage } = await import("@stash/maker/export");
    return renderPage(req, {
      ...deps,
      launch: async () => {
        const browser = await launchSiteBrowser();
        return {
          close: () => browser.close(),
          async newPage(options) {
            const page = await browser.newPage(options);
            await routePreview(page);
            // This mock lab sends all requests directly to preview.GET.
            return {
              route: async () => {},
              goto: page.goto.bind(page),
              evaluate: page.evaluate.bind(page),
              emulateMedia: (opts) => page.emulateMedia(opts),
              screenshot: async (opts) => (await atShot?.(page), page.screenshot(opts)),
              pdf: page.pdf.bind(page),
            } as import("@stash/maker/export").PageLike;
          },
        };
      },
    });
  };
  const ctx: ToolContext = {
    canvas,
    budget: { generations: 0, removals: 0, views: 8 },
    config: readConfig({
      STASH_API: origin + "/api",
      STASH_SYNC: "ws://127.0.0.1:5551",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_RUN: runId,
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId }),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [frameId], itemIds: [] }),
    }),
    async api(path, init) {
      if (path === "/agent/view") {
        const { frames, timesMs, site } = JSON.parse(String(init?.body));
        const result = await viewFrames(
          run,
          frames,
          origin,
          {
            read: async () => ({ frame: getFrame(canvas, frameId)!, children: [] }),
            render: async (req, deps) => {
              expect(req.javaScript).toBe(true);
              expect(req.url).toBe(origin + "/makes/site/" + makeId + "/" + rev() + "/index.html");
              return render(req, deps); // with the limits a real view has
            },
          },
          undefined,
          timesMs,
          site,
        );
        return Response.json(result);
      }
      const req = new Request(origin + "/api" + path, {
        ...init,
        headers: { host, "x-stash-agent-run": runId, "content-type": "application/json" },
      });
      const route = path.endsWith("/build")
        ? build.POST
        : path.endsWith("/change")
          ? change.POST
          : path.endsWith("/section")
            ? section.POST
            : state.GET;
      return route(req as never, { params: Promise.resolve({ makeId }) });
    },
  };
  const rev = () => new MakeStore(getStore(storeScope)).get(makeId)!.rev;
  const html = () => readFileSync(join(makePath(makeId, "site/r" + rev()).abs, "index.html"), "utf8");
  const css = () => readFileSync(join(makePath(makeId, "site/r" + rev()).abs, "styles.css"), "utf8");
  const write = (html = hero) =>
    T.build_site(
      ctx,
      SITE_MAKER_TOOL_INPUTS.build_site.parse({
        frameId,
        title: "THIRST",
        pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }],
      }),
    );
  const read = async (detail = true) =>
    (
      JSON.parse(
        String(await T.read_site(ctx, { frameId, ...(detail ? { page: "index", section: "hero" } : {}) })).slice(
          UNTRUSTED_PREFIX.length + 1,
        ),
      ) as SiteRead
    ).fragments[0]!.elements;
  const edit = (ops: unknown[]) =>
    T.change_site(ctx, SITE_MAKER_TOOL_INPUTS.change_site.parse({ frameId, expectRev: rev(), ops }));
  function restart() {
    run = newRun();
    agentGlobals().runs.set(runId, run);
    ctx.budget = { generations: 0, removals: 0, views: 8 };
    return run;
  }
  return { ctx, run, frameId, makeId, write, read, html, css, edit, open, render, rev, restart };
}
