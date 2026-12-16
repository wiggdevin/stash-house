// @vitest-environment node
/**
 * Audit 3 (2026-12-15), restoring a site rev: the restored rev shows its site-wide warnings again
 * (astra-maker-site-r1-5), and a restore without a stored spec records no spec in its own provenance, so a later
 * restore of it still says the spec was kept (neon-maker-site-r1-1). The library resolver is replaced by spies.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SITE_SPEC_KEPT_WARNINGS } from "@stash/schema";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";

const lib = vi.hoisted(() => ({ files: {} as Record<string, string> }));
vi.mock("@/maker/site/resolve", async (orig) => {
  const { readFileSync: read } = await import("node:fs");
  return {
    ...(await orig<object>()),
    resolveSiteMedia: (ref: { itemId: string }) => {
      const f = lib.files[ref.itemId];
      return f ? { file: f, bytes: read(f).length } : null;
    },
    resolveSiteFonts: (ids: readonly string[]) => ({ fonts: ids.map((itemId) => ({ itemId, family: "Testa", files: [] })), warnings: [] }),
  };
});

const dir = tempStore("site-restore-audit3");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-15", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { ScrubEncodeError } = await import("@stash/maker/site");
const { buildSiteRev, restoreSiteRev, SCRUB_FALLBACK_WARNING } = await import("@/maker/site/service");

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
lib.files.vid_1 = join(src, "vid.mp4");
writeFileSync(lib.files.vid_1, "fake-mp4-bytes");

const sc = fixtureScope("c_restore3");
const store = () => getStore(sc);
let n = 0;
const newMake = () => new MakeStore(store()).ensure({ canvasId: "c_restore3", frameId: `f_restore3_${++n}`, makeType: "site", title: "Studio" }).id;
const failing = { defaultFontFile: null, encodeScrub: async () => { throw new ScrubEncodeError("no ffmpeg"); } } as never;
const plain = { defaultFontFile: null } as never;
const onePage = (html: string, mode: "static" | "scroll" = "static") => ({
  title: "Studio",
  lang: "en",
  mode,
  palette: ["#101010", "#fafafa"],
  fontItemIds: [],
  pages: [{ path: "index", title: "Home", sections: [{ key: "a", name: "A", html }] }],
});
const provOf = (id: string, rev: number) => JSON.parse(readFileSync(join(makePath(id, `site/r${rev}`).abs, "provenance.json"), "utf8")) as { spec: { pages: { sections: { html: string }[] }[] } | null };

describe("restoreSiteRev (audit 3)", () => {
  it("a restored rev carries the site-wide scrub-fallback warning of the rev it restores (astra-maker-site-r1-5)", async () => {
    const film = `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><video data-sc-scrub muted playsinline src="stash:vid_1"></video><p data-sc-cue="0.2">Scroll words</p></div></section>`;
    const id = newMake();
    const r1 = await buildSiteRev(sc, id, onePage(film, "scroll") as never, { expectRev: 0, deps: failing });
    expect(r1.version.warnings).toContain(SCRUB_FALLBACK_WARNING);
    const r2 = await buildSiteRev(sc, id, onePage("<p>No film</p>") as never, { expectRev: 1, deps: plain });
    expect(r2.version.warnings).not.toContain(SCRUB_FALLBACK_WARNING);
    const r3 = await restoreSiteRev(sc, id, { rev: 2, restoreRev: 1 }, plain);
    expect(r3.version.warnings).toContain(SCRUB_FALLBACK_WARNING);
  });

  it("a restore without a stored spec records none, so restoring it again keeps the kept-spec warning (neon-maker-site-r1-1)", async () => {
    const id = newMake();
    await buildSiteRev(sc, id, onePage("<p>Version A</p>") as never, { expectRev: 0, deps: plain });
    // Rev 1 as a legacy rev: its provenance has no spec.
    const p1 = join(makePath(id, "site/r1").abs, "provenance.json");
    writeFileSync(p1, JSON.stringify({ ...JSON.parse(readFileSync(p1, "utf8")), spec: null }));
    await buildSiteRev(sc, id, onePage("<p>Version B</p>") as never, { expectRev: 1, deps: plain });
    const r3 = await restoreSiteRev(sc, id, { rev: 2, restoreRev: 1 });
    expect(r3.version.warnings).toContain(SITE_SPEC_KEPT_WARNINGS[1]);
    // The rev's files are A; its provenance must not claim spec B describes them.
    expect(provOf(id, 3).spec).toBeNull();
    await buildSiteRev(sc, id, onePage("<p>Version C</p>") as never, { expectRev: 3, deps: plain });
    const r5 = await restoreSiteRev(sc, id, { rev: 4, restoreRev: 3 });
    expect(r5.version.warnings).toContain(SITE_SPEC_KEPT_WARNINGS[1]);
  });
});
