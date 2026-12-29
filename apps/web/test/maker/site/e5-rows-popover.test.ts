// @vitest-environment node
/**
 * W5-E5 done checks (a)-(f): repeated entries through change_site's row form, and open/close panels (popover) with no
 * script. The agent's change_site handler runs against the real site routes on isolated fixture data, as in s3b2b.
 */
import { fixtureScope } from "../../fixture-store";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";

vi.mock("@/maker/site/resolve", async (orig) => ({
  ...(await orig<object>()),
  resolveSiteMedia: () => null,
  resolveSiteFonts: (ids: readonly string[]) => ({ fonts: ids.map((itemId) => ({ itemId, family: "Testa", files: [] })), warnings: [] }),
}));

const dir = tempStore("site-e5");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-14", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { commitMakeVersion, getStore, MakeStore, makePath } = await import("@stash/data");
const { createCanvasDoc, createFrame, LOCAL, setFrameMake } = await import("@stash/doc");
const { buildSiteRev, exportSiteRev, siteState } = await import("@/maker/site/service");
const { htmlProblems, POPOVER_OFF, sanitizeFragment } = await import("@stash/maker/site");
const { TOOL_HANDLERS: T, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const { SITE_MAKER_TOOL_INPUTS } = await import("@stash/schema");
const stateRoute = await import("@/app/api/makes/[makeId]/site/route");
const changeRoute = await import("@/app/api/makes/[makeId]/site/change/route");

type Doc = ReturnType<typeof createCanvasDoc>;
type Ctx = import("@stash/agent/tools").ToolContext;

const CANVAS = "c_e5";
const sc = fixtureScope(CANVAS);
const store = () => getStore(sc);
const deps = () => ({ defaultFontFile: null }) as never;
const H = { host: "127.0.0.1:5346" };
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const make = (id: string) => new MakeStore(store()).get(id)! as { spec: any; rev: number };

const SPEC = {
  title: "Grid",
  lang: "en",
  mode: "static" as "static" | "scroll",
  palette: ["#0b0b0b", "#f4f4f4"],
  fontItemIds: [] as string[],
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { key: "intro", name: "Intro", html: `<section class="bg-p1 text-p2 px-6 pt-12"><h1 class="text-5xl">Squares</h1><p>Pick one.</p></section>` },
        { key: "grid", name: "Grid", html: `<p>Soon.</p>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "about", name: "About", html: `<p>About us.</p>` }] },
  ],
};

async function bound(spec: unknown = SPEC): Promise<{ id: string; doc: Doc; frame: string }> {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const id = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: frame, makeType: "site", title: "Grid" }).id;
  setFrameMake(doc, frame, id, LOCAL);
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps() });
  return { id, doc, frame };
}

function agent(doc: Doc, frame: string): Ctx {
  return {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5346/api",
      STASH_SYNC: "ws://127.0.0.1:5347",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: CANVAS }),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [frame], itemIds: [] }),
      STASH_AGENT_RUN: "r_" + "e".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const method = init?.method ?? "GET";
      const headers = { ...H, ...(init?.body ? { "content-type": "application/json" } : {}) };
      const req = new Request("http://127.0.0.1:5346/api" + path, { method, headers, ...(init?.body ? { body: String(init.body) } : {}) });
      const m = /^\/makes\/([^/?]+)\/site(\/[a-z]+)?(\?.*)?$/.exec(path);
      if (!m) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const rctx = { params: Promise.resolve({ makeId: m[1]! }) };
      if (!m[2] && method === "GET") return stateRoute.GET(req as never, rctx);
      if (m[2] === "/change") return changeRoute.POST(req as never, rctx);
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  };
}

const out = (s: unknown) => JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
/** The tool input as the MCP server takes it: parsed by the tool's input schema first. */
const callChange = async (ctx: Ctx, input: unknown) => out(await T.change_site(ctx, SITE_MAKER_TOOL_INPUTS.change_site.parse(input) as never));

const CLASSES = {
  section: "bg-p1 text-p2 px-6 py-12",
  list: "grid grid-cols-2 gap-3 md:grid-cols-6",
  item: "aspect-square border border-white/15 p-3 flex flex-col gap-1",
  label: "text-left text-sm",
  link: "text-xs underline",
  panel: "m-auto max-w-md p-6 bg-p1 text-p2 border border-white/30",
};
const entries = (n: number, panel = true) =>
  Array.from({ length: n }, (_, i) => ({
    label: `Square ${i + 1}`,
    links: [
      { href: `https://example.com/sq/${i + 1}/a`, text: "A" },
      { href: `https://example.com/sq/${i + 1}/b`, text: "B" },
    ],
    ...(panel ? { panel: `Notes for square ${i + 1}.` } : {}),
  }));

describe("W5-E5 row form", () => {
  it("(a) 84 entries with two links each: one revision, all 168 links stored, nothing cut, input smaller than the html", async () => {
    const s = await bound();
    const ctx = agent(s.doc, s.frame);
    const input = { frameId: s.frame, expectRev: 1, ops: [{ op: "section", key: "grid", name: "Grid", rows: { heading: "All squares", classes: CLASSES, entries: entries(84) } }] };
    const res = await callChange(ctx, input);
    expect(res).toMatchObject({ makeId: s.id, rev: 2 });
    expect(siteState(s.id, store()).versions.map((v: { rev: number }) => v.rev).sort()).toEqual([1, 2]);
    const html = page(s.id, 2);
    for (let i = 1; i <= 84; i++) for (const k of ["a", "b"]) expect(html).toContain(`href="https://example.com/sq/${i}/${k}"`);
    expect(html.match(/href="https:\/\/example\.com\/sq\//g)).toHaveLength(168);
    expect(html.match(/<button [^>]*popovertarget="anchor-grid-\d+"/g)).toHaveLength(84);
    expect(html.match(/<div [^>]*popover="auto"[^>]*id="anchor-grid-\d+"/g)).toHaveLength(84);
    expect(JSON.stringify(res.warnings ?? [])).not.toMatch(/cut|removed/);
    const stored = make(s.id).spec.pages[0].sections.find((x: { key: string }) => x.key === "grid").html as string;
    expect(stored).toContain("Square 84");
    expect(JSON.stringify(make(s.id).spec)).not.toContain('"rows"');
    const inputBytes = Buffer.byteLength(JSON.stringify(input));
    const htmlBytes = Buffer.byteLength(stored);
    console.log(`[e5] tool input ${inputBytes} bytes; expanded section html ${htmlBytes} bytes`);
    expect(inputBytes).toBeLessThan(htmlBytes);
    if (process.env.E5_PREVIEW_DIR) {
      writeFileSync(join(process.env.E5_PREVIEW_DIR, "tool-call.json"), JSON.stringify({ tool: "change_site", input }, null, 2));
      writeFileSync(join(process.env.E5_PREVIEW_DIR, "byte-counts.txt"), `tool input: ${inputBytes} bytes\nexpanded section html (stored): ${htmlBytes} bytes\n`);
    }

    // (b) one square edited afterwards survives Build again.
    const label = /<button data-stash-id="([^"]+)"[^>]*>Square 7<\/button>/.exec(html)![1]!;
    await callChange(ctx, { frameId: s.frame, expectRev: 2, ops: [{ op: "text", page: "index", stashId: label, text: "Square seven, edited" }] });
    expect(page(s.id, 3)).toContain("Square seven, edited</button>");
    expect(page(s.id, 3).match(/<div [^>]*popover="auto"[^>]*id="anchor-grid-\d+"/g)).toHaveLength(84);
    // Removing a panel would leave its button pointing at nothing: refused, no revision.
    const panel = /<div data-stash-id="([^"]+)" popover="auto"[^>]*id="anchor-grid-9"/.exec(page(s.id, 3))![1]!;
    await expect(callChange(ctx, { frameId: s.frame, expectRev: 3, ops: [{ op: "remove_element", page: "index", stashId: panel }] })).rejects.toThrow(/anchor-grid-9.*missing/);
    expect(make(s.id).rev).toBe(3);
    const again = await buildSiteRev(sc, s.id, make(s.id).spec, { expectRev: 3, deps: deps() });
    expect(again.version.rev).toBe(4);
    const rebuilt = page(s.id, 4);
    expect(rebuilt).toContain("Square seven, edited</button>");
    expect(rebuilt.match(/<div [^>]*popover="auto"[^>]*id="anchor-grid-\d+"/g)).toHaveLength(84);
    expect((again.version.warnings ?? []).some((w: string) => w.includes(POPOVER_OFF))).toBe(false);

    // (e, f) the static export keeps buttons and panels and has no script.
    const ex = await exportSiteRev(s.id, 4, store());
    const exported = readFileSync(join(ex.folder, "index.html"), "utf8");
    expect(exported).toMatch(/<div [^>]*popover="auto"[^>]*id="anchor-grid-7"/);
    expect(exported).toMatch(/<button [^>]*popovertarget="anchor-grid-7"[^>]*>Square seven, edited<\/button>/);
    expect(exported).not.toMatch(/<script/i);
    expect(htmlProblems(exported)).toEqual([]);
    if (process.env.E5_PREVIEW_DIR) {
      cpSync(ex.folder, join(process.env.E5_PREVIEW_DIR, "export"), { recursive: true });
      writeFileSync(join(process.env.E5_PREVIEW_DIR, "stored-spec.json"), JSON.stringify(make(s.id).spec, null, 2));
    }
  });

  it("(c) an over-limit list is refused with its numbers; no revision; the edit unit stays spent", async () => {
    const s = await bound();
    const ctx = agent(s.doc, s.frame);
    const before = JSON.stringify(make(s.id));
    const long = entries(301).map((e, i) => (i === 0 ? { ...e, links: [...e.links, { href: "https://example.com/c" }] } : e));
    await expect(callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "section", key: "grid", rows: { classes: CLASSES, entries: long } }] })).rejects.toThrow(
      /refused, nothing was changed: operation 0 rows: 301 entries; at most 300.*entry 1 has 3 links; at most 2.*expands to \d+ characters; at most 40000 per section/,
    );
    expect(JSON.stringify(make(s.id))).toBe(before);
    expect(siteState(s.id, store()).versions).toHaveLength(1);
    expect(ctx.budget.maker?.siteEdits).toBe(1);
    // A bad link is refused up front, not dropped by the sanitizer.
    await expect(callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "section", key: "grid", rows: { entries: [{ label: "x", links: [{ href: "javascript:alert(1)" }] }] } }] })).rejects.toThrow(
      /entry 1 link 1 "javascript:alert\(1\)" is not a page/,
    );
    expect(siteState(s.id, store()).versions).toHaveLength(1);
  });

  it("(d) a label with markup in it is escaped, never parsed", async () => {
    const s = await bound();
    const ctx = agent(s.doc, s.frame);
    const label = `<img src=x onerror="alert(1)"><b>Bold</b> & "q"`;
    await callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "section", key: "grid", rows: { entries: [{ label, links: [{ href: "about" }], panel: "<script>x</script>" }] } }] });
    const html = page(s.id, 2);
    expect(html).toContain(`>&lt;img src=x onerror="alert(1)"&gt;&lt;b&gt;Bold&lt;/b&gt; &amp; "q"</button>`);
    expect(make(s.id).spec.pages[0].sections[1].html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;</p>");
    expect(html).not.toMatch(/<img src="?x|<b>Bold|<script>x/);
  });
});

describe("W5-E5 panels (popover)", () => {
  const PAIR = `<button popovertarget="anchor-p1" class="underline">Open</button><div popover="auto" id="anchor-p1" class="p-6"><p>Inside</p></div>`;

  it("(e) the sanitizer keeps a button's target and a div's popover, and only those", () => {
    let n = 0;
    const opts = { nextId: () => `t${n++}`, pages: new Set(["index"]), media: () => null, popover: true };
    const keep = sanitizeFragment(PAIR, opts);
    expect(keep.html).toMatch(/<button [^>]*popovertarget="anchor-p1"/);
    expect(keep.html).toMatch(/<div [^>]*popover="auto"[^>]*id="anchor-p1"/);
    expect(sanitizeFragment(PAIR, { ...opts, popover: false }).html).not.toMatch(/popover/);
    const bad = sanitizeFragment(`<a popovertarget="anchor-p1">x</a><p popover="auto">y</p><div popover="manual" id="anchor-q">z</div><button popovertarget="other">w</button>`, opts);
    expect(bad.html).not.toMatch(/popover/);
    expect(bad.warnings.join("\n")).toMatch(/removed popover/);
    expect(bad.warnings.join("\n")).toMatch(/removed popovertarget/);
  });

  it("(e) a missing, duplicate or ambiguous target is refused with a plain message and makes no revision", async () => {
    const s = await bound();
    const ctx = agent(s.doc, s.frame);
    const missing = `<button popovertarget="anchor-none">Open</button>`;
    await expect(callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "section", key: "grid", html: missing }] })).rejects.toThrow(/anchor-none.*(no|not).*page|missing/i);
    const dup = PAIR + `<div popover="auto" id="anchor-p1"><p>Twin</p></div>`;
    await expect(callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "section", key: "grid", html: dup }] })).rejects.toThrow(/anchor-p1/);
    // A target in another section of the same page with the same id: the dedupe would hide it; it is refused first.
    const twin = await bound({ ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [...SPEC.pages[0]!.sections, { key: "more", name: "More", html: `<h2 id="anchor-p1">Clash</h2>` }] }, SPEC.pages[1]] });
    const tctx = agent(twin.doc, twin.frame);
    await expect(callChange(tctx, { frameId: twin.frame, expectRev: 1, ops: [{ op: "section", key: "grid", html: PAIR }] })).rejects.toThrow(/anchor-p1/);
    expect(siteState(s.id, store()).versions).toHaveLength(1);
    expect(siteState(twin.id, store()).versions).toHaveLength(1);
    // A full build with a broken target is refused too.
    await expect(bound({ ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ key: "x", name: "X", html: missing }] }] })).rejects.toThrow(/anchor-none/);
  });

  it("(e, f) a button and its panel survive the scroll build and the scroll export, which adds only the pinned runtime", async () => {
    const s = await bound({ ...SPEC, mode: "scroll", pages: [{ ...SPEC.pages[0]!, sections: [{ key: "hero", name: "Hero", html: `<h1 data-sc-in class="text-6xl">Squares</h1>` }, { key: "grid", name: "Grid", html: PAIR }] }] });
    const html = page(s.id, 1);
    expect(html).toContain('<script src="runtime/boot.js"></script>');
    expect(html).toMatch(/<button [^>]*popovertarget="anchor-p1"/);
    const ex = await exportSiteRev(s.id, 1, store());
    const exported = readFileSync(join(ex.folder, "index.html"), "utf8");
    expect(exported).toMatch(/<button [^>]*popovertarget="anchor-p1"[^>]*>Open<\/button>/);
    expect(exported).toMatch(/<div [^>]*popover="auto"[^>]*id="anchor-p1"/);
    expect(htmlProblems(exported, { scroll: true })).toEqual([]);
    expect(exported.match(/<script[^>]*>/g)).toEqual(['<script src="runtime/scrollcraft.js">', '<script src="runtime/boot.js">']);
  });

  it("a site stored before panels were kept (attributes dropped from its pages) can still be edited, and Build again turns them on", async () => {
    const s = await bound({ ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [...SPEC.pages[0]!.sections, { key: "panel", name: "Panel", html: PAIR }] }, SPEC.pages[1]] });
    // What the old sanitizer wrote: the same pages with both attributes silently dropped.
    const file = join(makePath(s.id, "site/r1").abs, "index.html");
    const old = readFileSync(file, "utf8").replace(/ popovertarget="[^"]*"| popover="auto"/g, "");
    expect(old).not.toMatch(/popover/);
    writeFileSync(file, old);
    const ctx = agent(s.doc, s.frame);
    const stash = /data-stash-id="([^"]+)">Pick one\.<\/p>/.exec(old)![1]!;
    const edited = await callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "index", stashId: stash, text: "Pick any." }] });
    expect(edited.rev).toBe(2);
    expect(JSON.stringify(edited)).toContain(POPOVER_OFF);
    expect(page(s.id, 2)).toContain("Pick any.");
    expect(page(s.id, 2)).not.toMatch(/popover/);
    const again = await buildSiteRev(sc, s.id, make(s.id).spec, { expectRev: 2, deps: deps() });
    expect(page(s.id, again.version.rev)).toMatch(/<button [^>]*popovertarget="anchor-p1"/);
    expect(page(s.id, again.version.rev)).toContain("Pick any.");
  });

  const withPanel = (html: string) => ({ ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [...SPEC.pages[0]!.sections, { key: "panel", name: "Panel", html }] }, SPEC.pages[1]] });
  /** The pages as the sanitizer before W5-E5 wrote them: both attributes dropped (any case). */
  const dropPopovers = (id: string, rev = 1) => {
    const file = join(makePath(id, `site/r${rev}`).abs, "index.html");
    writeFileSync(file, readFileSync(file, "utf8").replace(/ popovertarget="[^"]*"| popover="auto"/g, ""));
  };

  it("fix 1: upper-case panel attributes are checked like lower-case ones, in a full build and on an old site", async () => {
    await expect(bound(withPanel(`<BUTTON POPOVERTARGET="anchor-none">Open</BUTTON>`))).rejects.toThrow(/anchor-none.*missing/);
    const s = await bound(withPanel(`<BUTTON POPOVERTARGET="anchor-p1">Open</BUTTON><DIV POPOVER="auto" ID="anchor-p1"><p>Inside</p></DIV>`));
    expect(page(s.id, 1)).toMatch(/<button [^>]*popovertarget="anchor-p1"/);
    dropPopovers(s.id);
    const stash = /data-stash-id="([^"]+)">Pick one\.<\/p>/.exec(page(s.id, 1))![1]!;
    const edited = await callChange(agent(s.doc, s.frame), { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "index", stashId: stash, text: "Pick any." }] });
    expect(edited.rev).toBe(2);
  });

  it("fix 2: removing the only button of a panel is refused with no revision; removing both together is fine", async () => {
    const s = await bound(withPanel(`<div><p>Keep</p>${PAIR}</div>`));
    const ctx = agent(s.doc, s.frame);
    const html = page(s.id, 1);
    const button = /<button data-stash-id="([^"]+)"[^>]*popovertarget="anchor-p1"/.exec(html)![1]!;
    const panel = /<div data-stash-id="([^"]+)" popover="auto"[^>]*id="anchor-p1"/.exec(html)![1]!;
    await expect(callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_element", page: "index", stashId: button }] })).rejects.toThrow(/anchor-p1.*no button/);
    expect(make(s.id).rev).toBe(1);
    const both = await callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_element", page: "index", stashId: button }, { op: "remove_element", page: "index", stashId: panel }] });
    expect(both.rev).toBe(2);
    expect(page(s.id, 2)).not.toMatch(/popover/);
  });

  it("fix 3: on a site drawn before panels, a new section whose button names a missing panel is refused", async () => {
    const s = await bound(withPanel(PAIR));
    dropPopovers(s.id);
    const ctx = agent(s.doc, s.frame);
    await expect(callChange(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "section", key: "panel", html: `<button popovertarget="anchor-gone">Open</button>` }] })).rejects.toThrow(/anchor-gone.*missing/);
    expect(make(s.id).rev).toBe(1);
  });

  const css = (id: string) => readFileSync(join(makePath(id, "site/r1").abs, "styles.css"), "utf8");

  it("fix 4: a site with panels gets the placement rule (below its button, flipped when it does not fit); one without is unchanged", async () => {
    const s = await bound(withPanel(PAIR));
    expect(css(s.id)).toContain("position-area: block-end span-inline-end");
    expect(css(s.id)).toContain("position-try-fallbacks: flip-inline, flip-block, flip-block flip-inline");
    const plain = await bound();
    expect(css(plain.id)).not.toMatch(/popover|position-area/);
  });

  it("a panel is centred by its own classes, so the stylesheet keeps the end every release checks it against; one centred by m-auto alone gets a warning", async () => {
    const panel = (cls: string) => bound(withPanel(`<button popovertarget="anchor-p1" class="underline">Open</button><div popover="auto" id="anchor-p1" class="${cls}"><p>Inside</p></div>`));
    const warned = (s: Awaited<ReturnType<typeof bound>>) => JSON.stringify(siteState(s.id, store()).versions.map((v: { warnings?: string[] }) => v.warnings ?? [])).includes("opens beside its button");
    const tail = (id: string) => css(id).slice(css(id).indexOf("\n/* stash panels"));
    const beside = await bound(withPanel(PAIR)), auto = await panel("m-auto p-6"), centred = await panel("inset-0 m-auto max-h-dvh max-w-[100dvw] overflow-auto [position-area:none] p-6");
    expect([beside, auto, centred].map(warned)).toEqual([false, true, false]);
    const two = await bound(withPanel(["one", "two"].map((n) => `<button popovertarget="anchor-${n}">Open</button><div popover="auto" id="anchor-${n}" class="m-auto p-6"><p>Inside</p></div>`).join("")));
    expect(siteState(two.id, store()).versions.at(-1)!.warnings!.filter((w: string) => w.includes("opens beside its button")).map((w: string) => /panel "([^"]+)"/.exec(w)![1])).toEqual(["anchor-one", "anchor-two"]);
    expect(css(centred.id)).toMatch(/\{\s*position-area: none;/);
    expect([auto, centred].map((s) => tail(s.id))).toEqual([tail(beside.id), tail(beside.id)]);
    expect(tail(beside.id)).toMatch(/^\n\/\* stash panels: open beside the button that opens them \*\/\n@layer base \{[^/]*\}\n$/);
  });

  it("Build again of a stored spec whose panels are broken draws them as plain blocks with a warning, never refused", async () => {
    const s = await bound();
    // A spec stored before this check existed: a button naming a panel that is not on the page.
    const spec = make(s.id).spec;
    const broken = structuredClone(spec);
    broken.pages[0].sections[1].html = `<button popovertarget="anchor-gone">Open</button>`;
    commitMakeVersion(store(), { makeId: s.id, expectRev: 1, kind: "site", json: () => ({}), patch: { spec: broken } });
    const again = await buildSiteRev(sc, s.id, make(s.id).spec, { expectRev: 2, deps: deps() });
    expect(again.version.warnings.some((w: string) => w.startsWith(POPOVER_OFF) && w.includes("anchor-gone"))).toBe(true);
    expect(page(s.id, again.version.rev)).not.toMatch(/popovertarget/);
  });
});
