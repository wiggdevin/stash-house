import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { fixtureScope } from "../../fixture-store";

export const BASE = "http://127.0.0.1:5346";
export const H = { host: "127.0.0.1:5346" };
export const jsonInit = (b: unknown, extra: Record<string, string> = {}, method = "POST") => ({
  method,
  headers: { ...H, "content-type": "application/json", ...extra },
  body: JSON.stringify(b),
});
export const routeCtx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
export const jsonBody = async (res: Response) => (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function initLibrary(dir: string) {
  const libDir = join(dir, "library");
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
  process.env.STASH_DATA_HOME = libDir;
  return libDir;
}

export function idOf(html: string, tag: string, text: string): string {
  const m = new RegExp(`<${tag} data-stash-id="(s[0-9a-z]+)"[^>]*>${text.replace(/[.?*+()]/g, "\\$&")}</${tag}>`).exec(html);
  if (!m) throw new Error(`no <${tag}> "${text}"`);
  return m[1]!;
}

export function normIds(html: string): string {
  const seen = new Map<string, string>();
  return html.replace(/data-stash-id="([^"]+)"/g, (_m, v: string) => `data-stash-id="${seen.get(v) ?? (seen.set(v, `n${seen.size}`), `n${seen.size - 1}`)}"`);
}

export const liveRun = (runId: string, scope: string, sources: string[] = [], storeScope = fixtureScope()) => ({
  runId, scope, agentName: "a", conversationId: "c", storeScope,
  allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(sources), push: () => undefined,
});

export function siteSnapshot(
  getMake: (id: string) => unknown,
  getVersions: (id: string) => unknown,
  siteDir: string,
  id: string,
) {
  const walk = (d: string): string[] =>
    existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)).map((f) => `${e.name}/${f}`) : [e.name])).sort() : [];
  return {
    make: JSON.stringify(getMake(id)),
    versions: JSON.stringify(getVersions(id)),
    files: walk(siteDir).map((f) => [f, readFileSync(join(siteDir, f)).toString("base64")]),
  };
}

export async function expectFullSiteRender(opts: {
  id: string; rev: number; revDir: string; mediaDir: string; make: { rev: number; spec: unknown };
  buildSite: (args: any) => Promise<{ pages: { file: string }[] }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  tailwindDir: string;
}) {
  const prov = JSON.parse(readFileSync(join(opts.revDir, "provenance.json"), "utf8")) as { spec: never; bindings?: never };
  expect(opts.make.rev).toBe(opts.rev);
  expect(opts.make.spec).toEqual(prov.spec);
  const outDir = mkdtempSync(join(tmpdir(), "site-render-"));
  try {
    const res = await opts.buildSite({ spec: prov.spec, outDir, mediaDir: opts.mediaDir, resolveMedia: () => null, fonts: [], defaultFont: null, tailwindDir: opts.tailwindDir, bindings: prov.bindings });
    const htmlIn = (d: string) => readdirSync(d).filter((f) => f.endsWith(".html")).sort();
    expect(res.pages.map((p) => p.file).sort()).toEqual(htmlIn(opts.revDir));
    expect(htmlIn(outDir)).toEqual(htmlIn(opts.revDir));
    for (const f of htmlIn(opts.revDir)) expect(normIds(readFileSync(join(outDir, f), "utf8")), f).toBe(normIds(readFileSync(join(opts.revDir, f), "utf8")));
    expect(readFileSync(join(outDir, "styles.css"), "utf8")).toBe(readFileSync(join(opts.revDir, "styles.css"), "utf8"));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
