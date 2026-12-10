// @vitest-environment node
/**
 * S4a-1 done checks 8 and 9: the `placeholder_text` warning on every site write path (never blocking, new hits
 * only, first in the list, at most 300 characters), and in the text the change_site tool hands the agent.
 */
import { fixtureScope } from "../../fixture-store";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-s4a1-placeholder");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { createCanvasDoc, createFrame, LOCAL, setFrameMake } = await import("@stash/doc");
const { buildSiteRev, changeSiteRev, editSiteRev, rebuildSectionRev, restoreSiteRev } = await import("@/maker/site/service");
const { TOOL_HANDLERS: T } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const stateRoute = await import("@/app/api/makes/[makeId]/site/route");
const changeRoute = await import("@/app/api/makes/[makeId]/site/change/route");

type Doc = ReturnType<typeof createCanvasDoc>;
type Ctx = import("@stash/agent/tools").ToolContext;
type Res = import("@stash/schema").SiteWriteResponse;

const CANVAS = "c_s4a1";
const sc = fixtureScope(CANVAS, "c_other");
const store = () => getStore(sc);
const deps = () => ({ defaultFontFile: null }) as never;

const SPEC = {
  title: "Studio",
  lang: "en",
  mode: "static" as const,
  palette: ["#101010", "#fafafa"],
  fontItemIds: [] as string[],
  header: { html: `<nav class="flex gap-4"><a href="index">Home</a><a href="about">About</a></nav>` },
  footer: { html: `<p class="text-sm">Made by Studio</p>` },
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8 w-[320px]"><h1 class="text-5xl">Hello there</h1><p>From $49 / month</p></section>` },
        { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><p>Work text</p>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2>Team</h2><p>We are a team.</p>` }] },
  ],
};
type Spec = typeof SPEC;
const withHero = (html: string): Spec => ({ ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ ...SPEC.pages[0]!.sections[0]!, html }, SPEC.pages[0]!.sections[1]!] }, SPEC.pages[1]!] });

async function bound(spec: Spec | null = SPEC): Promise<{ id: string; doc: Doc; frame: string; built: Res | null }> {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const id = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: frame, makeType: "site", title: "Studio" }).id;
  setFrameMake(doc, frame, id, LOCAL);
  const built = spec ? await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps() }) : null;
  return { id, doc, frame, built };
}

const placeholderWarnings = (r: Res) => r.version.warnings.filter((w) => w.startsWith("placeholder_text:"));
/** The rev was written and its one placeholder warning comes first, within 300 characters. */
function expectOneFirst(r: Res, rev: number): string {
  expect(r.unchanged).toBeFalsy();
  expect(r.version.rev).toBe(rev);
  expect(placeholderWarnings(r)).toHaveLength(1);
  const w = r.version.warnings[0]!;
  expect(w.startsWith("placeholder_text:")).toBe(true);
  expect(w.length).toBeLessThanOrEqual(300);
  return w;
}
/** The stash id of the first element with this tag on a rev's page. */
const stashIdOf = (id: string, rev: number, tag: string, file = "index.html") => {
  const html = readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");
  const m = new RegExp(`<${tag}[^>]*data-stash-id="([^"]+)"`).exec(html);
  if (!m) throw new Error(`no ${tag} with a stash id`);
  return m[1]!;
};

describe("S4a-1 done check 8: placeholder_text on every write path", () => {
  it("a clean build has no placeholder warning; class arbitrary values and prices are not hits", async () => {
    const s = await bound();
    expect(s.built!.version.rev).toBe(1);
    expect(placeholderWarnings(s.built!)).toEqual([]);
  });

  it("build with source spec: a first build reports every hit", async () => {
    const s = await bound(withHero(`<h1>[Studio name]</h1><p>Write to [contact@email]</p>`));
    const w = expectOneFirst(s.built!, 1);
    expect(w).toBe(`placeholder_text: page "index" shows "[Studio name]", "[contact@email]"`);
  });

  it("build with source canvas warns the same way", async () => {
    const s = await bound(null);
    const r = await buildSiteRev(sc, s.id, withHero(`<h1>Lorem ipsum dolor</h1>`) as never, { expectRev: 0, source: "canvas", deps: deps() });
    expect(r.version.source).toBe("canvas");
    expect(expectOneFirst(r, 1)).toMatch(/"Lorem ipsum"/i);
  });

  it("section, change and edit each warn for a new placeholder", async () => {
    const s = await bound();
    const sec = await rebuildSectionRev(sc, s.id, { rev: 1, key: "work", html: `<h2>Work</h2><p>Ask [Client name]</p>` }, deps());
    expect(sec.version.kind).toBe("section");
    expect(expectOneFirst(sec, 2)).toContain(`"[Client name]"`);

    const ch = await changeSiteRev(sc, s.id, { expectRev: 2, ops: [{ op: "section", key: "team", html: `<h2>Team</h2><p>{{team_bio}}</p>` }] }, deps());
    expect(expectOneFirst(ch, 3)).toBe(`placeholder_text: page "about" shows "{{team_bio}}"`);

    const ed = await editSiteRev(sc, s.id, { rev: 3, edits: [{ op: "text", page: "index", stashId: stashIdOf(s.id, 3, "h1"), text: "[Brand name]" }] }, deps());
    expect(expectOneFirst(ed, 4)).toBe(`placeholder_text: page "index" shows "[Brand name]"`);
  });

  it("an unrelated change on an old site that holds a placeholder adds no warning", async () => {
    const s = await bound(withHero(`<h1>[Old name]</h1>`));
    expect(placeholderWarnings(s.built!)).toHaveLength(1);
    const r = await changeSiteRev(sc, s.id, { expectRev: 1, ops: [{ op: "section", key: "work", html: `<h2>Work</h2><p>New work text</p>` }] }, deps());
    expect(r.version.rev).toBe(2);
    expect(placeholderWarnings(r)).toEqual([]);
    // A second copy of the same text is new: counted per text.
    const again = await changeSiteRev(sc, s.id, { expectRev: 2, ops: [{ op: "section", key: "work", html: `<h2>Work</h2><p>[Old name]</p>` }] }, deps());
    expect(expectOneFirst(again, 3)).toBe(`placeholder_text: page "index" shows "[Old name]"`);
  });

  it("W2: a new placeholder that shares its first 40 characters with an old one is a new hit", async () => {
    const stem = `[${"a".repeat(45)}`;
    const s = await bound(withHero(`<h1>${stem} old]</h1>`));
    expect(placeholderWarnings(s.built!)).toHaveLength(1);
    const r = await changeSiteRev(sc, s.id, { expectRev: 1, ops: [{ op: "section", key: "hero", html: `<h1>${stem} new]</h1>` }] }, deps());
    expect(expectOneFirst(r, 2)).toBe(`placeholder_text: page "index" shows "${stem.slice(0, 40)}"`);
  });

  it("template docs: 30 {{...}} examples give one warning naming 5 and +25 more", async () => {
    const body = Array.from({ length: 30 }, (_, i) => `<li>{{field_${i}}}</li>`).join("");
    const s = await bound(withHero(`<h1>Template fields</h1><ul>${body}</ul>`));
    const w = expectOneFirst(s.built!, 1);
    expect(w).toBe(`placeholder_text: page "index" shows "{{field_0}}", "{{field_1}}", "{{field_2}}", "{{field_3}}", "{{field_4}}" (+25 more)`);
  });

  it("restore of a rev with placeholders gives no warning", async () => {
    const spec = withHero(`<h1>[Studio name]</h1>`);
    const s = await bound(spec);
    const clean = await changeSiteRev(sc, s.id, { expectRev: 1, ops: [{ op: "section", key: "hero", html: `<h1>Hello</h1>` }] }, deps());
    expect(placeholderWarnings(clean)).toEqual([]);
    const restored = await restoreSiteRev(sc, s.id, { rev: 2, restoreRev: 1 }, deps());
    expect(restored.version.kind).toBe("restore");
    expect(restored.version.rev).toBe(3);
    expect(placeholderWarnings(restored)).toEqual([]);
  });

  it("W3: an unchanged stored-spec rebuild skips the scan only for source spec; a canvas-source build still warns", async () => {
    const spec = withHero(`<h1>[Studio name]</h1>`);
    const seen: Record<string, string[]> = {};
    for (const source of ["spec", "canvas"] as const) {
      const s = await bound(null);
      await buildSiteRev(sc, s.id, spec as never, { expectRev: 0, source, deps: deps() });
      // The rendered base differs from what the stored spec renders (a pre-sync hand edit), so a scan would see a new hit.
      const page = join(makePath(s.id, "site/r1").abs, "index.html");
      writeFileSync(page, readFileSync(page, "utf8").replace("[Studio name]", "Legacy hand edit"));
      const again = await buildSiteRev(sc, s.id, spec as never, { expectRev: 1, source, deps: deps() });
      expect(again.version.rev).toBe(2);
      seen[source] = placeholderWarnings(again);
    }
    expect(seen).toEqual({ spec: [], canvas: [`placeholder_text: page "index" shows "[Studio name]"`] });
  });
});

describe("S4a-1 done check 9: the warning reaches the agent", () => {
  it("a scripted change_site call with a bracket in a text op returns tool text that holds placeholder_text", async () => {
    const s = await bound();
    const ctx: Ctx = {
      config: readConfig({
        STASH_API: "http://127.0.0.1:5346/api",
        STASH_SYNC: "ws://127.0.0.1:5347",
        STASH_AGENT_NAME: "chat",
        STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: CANVAS }),
        STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [s.frame], itemIds: [] }),
        STASH_AGENT_RUN: "r_" + "c".repeat(32),
      }),
      canvas: s.doc,
      budget: { generations: 0, removals: 0 },
      async api(path, init) {
        // The real routes, as in s3b2b-read-change: the identity lookup (GET) and the batch (POST).
        const m = /^\/makes\/([^/?]+)\/site(\/change)?(\?.*)?$/.exec(path);
        const method = init?.method ?? "GET";
        const req = new Request("http://127.0.0.1:5346/api" + path, { method, headers: { host: "127.0.0.1:5346", ...(init?.body ? { "content-type": "application/json" } : {}) }, ...(init?.body ? { body: String(init.body) } : {}) });
        const rctx = { params: Promise.resolve({ makeId: m?.[1] ?? "" }) };
        if (m && !m[2] && method === "GET") return stateRoute.GET(req as never, rctx);
        if (m && m[2] && method === "POST") return changeRoute.POST(req as never, rctx);
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      },
    };
    const raw = String(await T.change_site(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "index", stashId: stashIdOf(s.id, 1, "h1"), text: "Welcome to [Studio name]" }] }));
    expect(raw).toContain(`placeholder_text: page \\"index\\" shows \\"[Studio name]\\"`);
  });
});
