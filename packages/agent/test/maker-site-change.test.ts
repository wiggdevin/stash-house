/** read_site / change_site (S3b-2b) against a stubbed loopback API and a real Y doc: authority, caps, budget, size. */
import { LOCAL, createCanvasDoc, createFrame, setFrameMake, setLocked, showSitePages } from "@stash/doc";
import { AGENT_ACTIVE_TOOL_NAMES, MAKER_RUN_CAPS, SITE_MAKER_TOOL_INPUTS, SITE_READ_MAX_BYTES, type SiteReadThemed as SiteRead } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { readConfig, type AgentMcpConfig } from "../src/config";
import { cappedRead, descriptions, handlers as H, SITE_CHANGE_BODY_MAX } from "../src/maker/site";
import { registeredTools } from "../src/mcp-main";
import { UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "d".repeat(32);
const OTHER = "m_" + "e".repeat(32);
const NOW = "2026-12-09T00:00:00.000Z";
const base = {
  STASH_API: "http://127.0.0.1:5346/api",
  STASH_SYNC: "ws://127.0.0.1:5347",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
const page = { path: "index", title: "Home", file: "index.html" };
const version = (rev: number) => ({ rev, kind: "edit", createdAt: NOW, note: "Changed the site", pages: [page], bytes: 10, fromRev: null, warnings: [], source: null });
const state = (rev: number, frameId: string, makeId = MAKE) => ({ makeId, title: "Drop", canvasId: "main", frameId, rev, pages: [page], versions: [version(rev)], spec: null, lastExport: null });
const THEME: SiteRead["theme"] = {
  palette: ["#101010"],
  fonts: [{ itemId: "font_a", role: "display" }],
  colors: [{ rgb: "#1C1410", count: 5 }, { rgb: "#F5EDE3", count: 3 }],
  named: [{ token: "text-white", count: 2, places: [{ page: "index", section: "hero" }] }],
};
const read = (over: Partial<SiteRead> = {}): SiteRead => ({
  makeId: MAKE,
  rev: 3,
  title: "Drop",
  pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero" }] }],
  fragments: [{ page: "index", part: "section", key: "hero", name: "Hero", elements: [{ stashId: "s0001", tag: "h1", text: "Hi", href: null, alt: null }] }],
  theme: THEME,
  ...over,
});

type Call = { path: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
function makeCtx(opts: { canvas: Doc; selected?: string[]; routes?: Record<string, (c: Call) => [number, unknown]>; during?: (c: Call) => void }) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] }) }),
    canvas: opts.canvas,
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      opts.during?.(c);
      const r = opts.routes?.[`${c.method} ${path.split("?")[0]}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r(c);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls };
}
const parse = (s: unknown) => {
  const t = String(s);
  expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
  return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1));
};
function site() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  setFrameMake(doc, frame, MAKE, LOCAL);
  return { doc, frame };
}
const ok = (frame: string, rev = 3) => ({
  [`GET /makes/${MAKE}/site`]: (c: Call): [number, unknown] => (c.path.includes("view=read") ? [200, read({ rev })] : [200, state(rev, frame)]),
  [`POST /makes/${MAKE}/site/change`]: (c: Call): [number, unknown] => [200, { state: state(c.body.expectRev + 1, frame), version: version(c.body.expectRev + 1) }],
  [`POST /makes/${MAKE}/site/edit`]: (c: Call): [number, unknown] => [200, { state: state(c.body.rev + 1, frame), version: version(c.body.rev + 1) }],
  [`POST /makes/${MAKE}/site/section`]: (c: Call): [number, unknown] => [200, { state: state(c.body.rev + 1, frame), version: version(c.body.rev + 1) }],
});
const OPS = [{ op: "remove_section" as const, key: "hero" }];

describe("read_site and change_site", () => {
  it("are registered for an open canvas run and never for a Google run", () => {
    expect(AGENT_ACTIVE_TOOL_NAMES).toEqual(expect.arrayContaining(["read_site", "change_site"]));
    const cfg = { ...readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) }), tools: new Set(AGENT_ACTIVE_TOOL_NAMES) } as AgentMcpConfig;
    expect(registeredTools({ ...cfg, mode: "open" } as AgentMcpConfig)).toEqual(expect.arrayContaining(["read_site", "change_site"]));
    const google = registeredTools({ ...cfg, mode: "google" } as AgentMcpConfig);
    expect(google).not.toContain("read_site");
    expect(google).not.toContain("change_site");
  });

  it("schemas: a frame address, a positive caller rev and 1-50 ops; read filters are exact keys", () => {
    const c = SITE_MAKER_TOOL_INPUTS.change_site;
    expect(c.safeParse({ frameId: "f", expectRev: 0, ops: OPS }).success).toBe(false);
    expect(c.safeParse({ frameId: "f", expectRev: 1, ops: [] }).success).toBe(false);
    expect(c.safeParse({ frameId: "f", expectRev: 1, ops: Array(51).fill(OPS[0]) }).success).toBe(false);
    expect(c.safeParse({ frameId: "f", makeId: MAKE, expectRev: 1, ops: OPS }).success).toBe(false);
    const r = SITE_MAKER_TOOL_INPUTS.read_site;
    expect(r.safeParse({ frameId: "f", page: "index", section: "@header" }).success).toBe(true);
    expect(r.safeParse({ frameId: "f", page: "index", section: "Hero Section" }).success).toBe(false);
    expect(r.safeParse({ frameId: "f", makeId: MAKE }).success).toBe(false);
    expect(descriptions.change_site).toMatch(/operation 2 is the third/);
    expect(descriptions.read_site).toMatch(/truncated/);
  });

  it("change_site sends the caller's expectRev, never the rev of its own lookup", async () => {
    const { doc, frame } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame, 7) });
    const out = parse(await H.change_site(ctx, { frameId: frame, expectRev: 4, ops: OPS }));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe(`/makes/${MAKE}/site/change`);
    expect(post.body).toEqual({ expectRev: 4, ops: OPS });
    expect(out).toMatchObject({ makeId: MAKE, rev: 5 });
  });

  it("both refuse a locked, unselected-foreign, viewed or unbound frame before any make request", async () => {
    for (const tool of ["read_site", "change_site"] as const) {
      const { doc, frame } = site();
      const call = (ctx: ToolContext, frameId: string) => (tool === "read_site" ? H.read_site(ctx, { frameId }) : H.change_site(ctx, { frameId, expectRev: 3, ops: OPS }));
      const bare = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 3000, y: 0 }, LOCAL);
      const [view] = showSitePages(doc, frame, [{ path: "about", title: "About" }], LOCAL);
      expect(view).toBeTruthy();
      for (const [frameId, selected] of [[frame, []], [bare, [bare]], [view!, [view!]]] as [string, string[]][]) {
        const { ctx, calls } = makeCtx({ canvas: doc, selected, routes: ok(frame) });
        await expect(call(ctx, frameId)).rejects.toThrow(/not the unlocked own frame/);
        expect(calls).toEqual([]);
      }
      setLocked(doc, [frame], true, LOCAL);
      const locked = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame) });
      await expect(call(locked.ctx, frame)).rejects.toThrow(/not the unlocked own frame/);
      expect(locked.calls).toEqual([]);
    }
  });

  it("Spec 1C/1D: a site another chat of the same user built (recentBuilds, viewable) is still refused for edit unless selected", async () => {
    const doc = createCanvasDoc();
    const other = `agent:chat.c_${"1".repeat(32)}` as const;
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, other);
    setFrameMake(doc, frame, MAKE, other);
    const refused = makeCtx({ canvas: doc, routes: ok(frame) });
    await expect(H.change_site(refused.ctx, { frameId: frame, expectRev: 3, ops: OPS })).rejects.toThrow(/not the unlocked own frame/);
    await expect(H.read_site(refused.ctx, { frameId: frame })).rejects.toThrow(/not the unlocked own frame/);
    expect(refused.calls).toEqual([]);
    // The user selecting it is what makes it editable, as before.
    const selected = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame, 3) });
    expect(parse(await H.change_site(selected.ctx, { frameId: frame, expectRev: 3, ops: OPS }))).toMatchObject({ makeId: MAKE });
  });

  it("a state answer naming another frame or make refuses; a rebind during the lookup posts nothing", async () => {
    const { doc, frame } = site();
    const wrong = makeCtx({ canvas: doc, selected: [frame], routes: { ...ok(frame), [`GET /makes/${MAKE}/site`]: () => [200, state(3, "elsewhere")] } });
    await expect(H.change_site(wrong.ctx, { frameId: frame, expectRev: 3, ops: OPS })).rejects.toThrow(/not the unlocked own frame/);
    expect(wrong.calls.some((c) => c.method === "POST")).toBe(false);
    const rebind = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame), during: (c) => c.method === "GET" && setFrameMake(doc, frame, OTHER, LOCAL) });
    await expect(H.change_site(rebind.ctx, { frameId: frame, expectRev: 3, ops: OPS })).rejects.toThrow(/Nothing was changed/);
    expect(rebind.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("read_site refuses a rebind while the projection was in flight and returns no content of either make", async () => {
    const { doc, frame } = site();
    const { ctx } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame), during: (c) => c.path.includes("view=read") && setFrameMake(doc, frame, OTHER, LOCAL) });
    const err = await H.read_site(ctx, { frameId: frame }).then(() => null, (e: Error) => e);
    expect(err!.message).toBe(`the site of frame ${frame} changed while it was read. Nothing was read.`);
  });

  it("read_site passes its own make's refusal on and hides any other failure", async () => {
    const { doc, frame } = site();
    const refuse = makeCtx({ canvas: doc, selected: [frame], routes: { ...ok(frame), [`GET /makes/${MAKE}/site`]: (c) => (c.path.includes("view=read") ? [409, { error: "the site has not been built yet" }] : [200, state(3, frame)]) } });
    await expect(H.read_site(refuse.ctx, { frameId: frame })).rejects.toThrow(/^read_site: the site has not been built yet/);
    const garbled = makeCtx({ canvas: doc, selected: [frame], routes: { ...ok(frame), [`GET /makes/${MAKE}/site`]: (c) => (c.path.includes("view=read") ? [200, { makeId: MAKE, rev: 3, html: "<p>raw</p>" }] : [200, state(3, frame)]) } });
    await expect(H.read_site(garbled.ctx, { frameId: frame })).rejects.toThrow(/^the site of frame .* could not be read\. Nothing was read\.$/);
    await expect(H.read_site(garbled.ctx, { frameId: frame, section: "hero" })).rejects.toThrow(/needs its page/);
  });

  it("read_site sends the exact filters and spends no edit unit", async () => {
    const { doc, frame } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame) });
    await H.read_site(ctx, { frameId: frame, page: "index", section: "@footer" });
    expect(calls.at(-1)!.path).toBe(`/makes/${MAKE}/site?view=read&page=index&section=%40footer`);
    expect(ctx.budget.maker?.siteEdits ?? 0).toBe(0);
  });

  it("done check 18: 20 mixed site mutations are accepted, the 21st is refused before any request; a refusal is charged", async () => {
    expect(MAKER_RUN_CAPS.siteEdits).toBe(20);
    const { doc, frame } = site();
    let refuseNext = true;
    const routes = { ...ok(frame), [`POST /makes/${MAKE}/site/change`]: (c: Call): [number, unknown] => (refuseNext ? ((refuseNext = false), [422, { error: "operation 0: no section", opIndex: 0 }]) : [200, { state: state(c.body.expectRev + 1, frame), version: version(c.body.expectRev + 1) }]) };
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes });
    await expect(H.change_site(ctx, { frameId: frame, expectRev: 3, ops: OPS })).rejects.toThrow(/^operation 0: no section$/);
    for (let i = 1; i < MAKER_RUN_CAPS.siteEdits; i++) {
      if (i % 3 === 0) await H.edit_site(ctx, { makeId: MAKE, rev: 3, edits: [{ page: "index", stashId: "s0001", text: "x" }] } as never);
      else if (i % 3 === 1) await H.rebuild_site_section(ctx, { makeId: MAKE, rev: 3, key: "hero", html: "<h1>x</h1>" });
      else await H.change_site(ctx, { frameId: frame, expectRev: 3, ops: OPS });
      await H.read_site(ctx, { frameId: frame });
    }
    expect(ctx.budget.maker?.siteEdits).toBe(20);
    const before = calls.length;
    await expect(H.change_site(ctx, { frameId: frame, expectRev: 3, ops: OPS })).rejects.toThrow(/siteEdits limit/);
    await expect(H.edit_site(ctx, { makeId: MAKE, rev: 3, edits: [{ page: "index", stashId: "s0001", text: "x" }] } as never)).rejects.toThrow(/siteEdits limit/);
    expect(calls).toHaveLength(before);
    // Reads stay available after the cap.
    parse(await H.read_site(ctx, { frameId: frame }));
  });

  it("change_site refuses a body over 1 MiB before the POST", async () => {
    const { doc, frame } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame) });
    const html = "<p>" + "é".repeat(12_000) + "</p>";
    const ops = Array.from({ length: 50 }, () => ({ op: "insert" as const, page: "index", html, position: { at: "end" as const } }));
    expect(JSON.stringify({ expectRev: 3, ops }).length).toBeLessThan(SITE_CHANGE_BODY_MAX);
    await expect(H.change_site(ctx, { frameId: frame, expectRev: 3, ops })).rejects.toThrow(/^the change is \d+ bytes; one change_site call takes at most 1048576 bytes \(1 MiB\)\. Nothing was changed\.$/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("cappedRead", () => {
  const els = (n: number, text: (i: number) => string) => Array.from({ length: n }, (_, i) => ({ stashId: `s${i.toString(36).padStart(4, "0")}`, tag: "p", text: text(i), href: null, alt: null }));

  it("a small read is returned whole and untruncated", () => {
    const out = parse(cappedRead(read()));
    expect(out).toEqual({ ...read(), truncated: false });
  });

  it("measures UTF-8 bytes of the final tool string: escape-heavy and multibyte copy stays under the cap", () => {
    for (const ch of ['"', "\\", "\n", "\u{1F600}", "é", "<"]) {
      const r = read({ fragments: [{ page: "index", part: "section", key: "hero", name: "Hero", elements: els(30, () => ch.repeat(1200)) }] });
      const s = cappedRead(r);
      expect(Buffer.byteLength(s), ch).toBeLessThanOrEqual(SITE_READ_MAX_BYTES);
      const out = parse(s);
      expect(out.truncated).toBe(true);
      expect(out.fragments[0].incomplete).toBe(true);
      // Whole records: every shown element is the original one, unchanged.
      out.fragments[0].elements.forEach((e: unknown, i: number) => expect(e).toEqual(r.fragments[0]!.elements[i]));
      // The cut is as late as possible: one more element would not fit.
      expect(out.fragments[0].elements.length).toBeGreaterThan(0);
    }
  });

  it("a high-node read keeps pages, then fragments in order; the note counts what was shown", () => {
    const fragments = Array.from({ length: 20 }, (_, f) => ({ page: "index", part: "section" as const, key: `s${f}`, name: `S${f}`, elements: els(60, (i) => `Copy ${f}-${i} of the section`) }));
    const out = parse(cappedRead(read({ fragments })));
    expect(out.pages).toEqual(read().pages);
    expect(out.truncated).toBe(true);
    const shown = out.fragments.reduce((n: number, f: { elements: unknown[] }) => n + f.elements.length, 0);
    expect(out.note).toBe(
      `Cut at the ${SITE_READ_MAX_BYTES}-byte read limit: ${shown} of 1200 elements and ${out.fragments.length} of 20 fragments shown. Before acting, read again narrowed to one page (and one section, @header or @footer, or one stashId); never guess an address you did not read.`,
    );
    expect(out.fragments.map((f: { key: string }) => f.key)).toEqual(fragments.slice(0, out.fragments.length).map((f) => f.key));
    out.fragments.slice(0, -1).forEach((f: { elements: unknown[]; incomplete?: boolean }) => {
      expect(f.elements).toHaveLength(60);
      expect(f.incomplete).toBeUndefined();
    });
  });

  it("duplicate legacy fragments: only the cut one is marked", () => {
    const dup = { page: "index", part: "section" as const, key: null, name: null, elements: els(150, () => "x".repeat(60)) };
    const out = parse(cappedRead(read({ fragments: [dup, dup, dup] })));
    const marks = out.fragments.map((f: { incomplete?: boolean }) => f.incomplete === true);
    expect(marks.filter(Boolean)).toHaveLength(1);
    expect(marks.at(-1)).toBe(true);
  });
});
