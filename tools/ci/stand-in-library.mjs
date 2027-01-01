// Writes a small stand-in for the reference library into an empty folder, for the web tests in stand-in-library-web.txt.
// Every row is invented and every picture is the same plain grey. Usage: node tools/ci/stand-in-library.mjs <folder>
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";

const home = process.argv[2];
if (!home || !isAbsolute(home)) throw new Error("give the absolute path of an empty folder");
mkdirSync(home, { recursive: true });
if (readdirSync(home).length) throw new Error(`not empty: ${home}`);

const sharp = createRequire(new URL("../../apps/web/package.json", import.meta.url))("sharp");
const COUNT = 600, width = 800, height = 600;
const rights = { use: "educational", educationalUse: true, commercialUse: false, redistribution: false, attribution: "", note: "", basis: "", setAt: "2026-01-01" };
const items = Array.from({ length: COUNT }, (_, i) => ({
  id: `syn${String(i).padStart(4, "0")}`, source: "cosmos", boards: ["b1"], title: `Stand-in reference ${i}`, tags: ["a", "b"], kind: "image",
  file: `media/${i}.jpg`, remote: null, poster: null, width, height, sourceUrl: "https://example.org/x", rights,
}));
mkdirSync(join(home, "media"));
const first = join(home, items[0].file);
await sharp({ create: { width, height, channels: 3, background: "#808080" } }).jpeg().toFile(first);
for (const row of items.slice(1)) copyFileSync(first, join(home, row.file));
const boards = [{ id: "b1", title: "Stand-in board", source: "cosmos", count: COUNT, description: "", url: "https://example.org" }];
writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "2026-01-01", boards, items }));
