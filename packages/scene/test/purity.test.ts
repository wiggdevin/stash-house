// The core and the GLB reader run in browsers, workers and the server: no Node, DOM, three.js or Yjs.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = join(import.meta.dirname, "..", "src");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? (n === "export" ? [] : walk(p)) : p.endsWith(".ts") ? [p] : [];
});

describe("purity", () => {
  it("the core and @stash/scene/glb import only each other and zod", () => {
    const files = walk(src);
    expect(files.length).toBeGreaterThan(10);
    const bad: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
        const spec = m[1]!;
        if (!(spec.startsWith("./") || spec.startsWith("../") || spec === "zod")) bad.push(`${f.slice(src.length)} imports ${spec}`);
        if (spec.includes("/export")) bad.push(`${f.slice(src.length)} reaches into export`);
      }
      if (/\b(document|window|process|Buffer|require)\b\s*[.(]/.test(text)) bad.push(`${f.slice(src.length)} touches a host global`);
    }
    expect(bad).toEqual([]);
  });
});
