// Build the Saver into dist/chrome (load it unpacked from there). esbuild only; no other tools.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist", "chrome");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: { sw: join(here, "src/sw.ts"), panel: join(here, "src/panel/panel.ts"), hover: join(here, "src/hover.ts") },
  outdir: out,
  bundle: true,
  format: "iife",
  target: "chrome121",
  legalComments: "none",
  logLevel: "warning",
});
const manifest = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));
manifest.version = JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version;
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
for (const f of ["panel.html", "panel.css", "familjen-grotesk-700.woff2"]) cpSync(join(here, "src/panel", f), join(out, f));
// The panel's font licence travels with the font (SIL OFL 1.1).
cpSync(join(here, "fonts/OFL-FamiljenGrotesk.txt"), join(out, "OFL-FamiljenGrotesk.txt"));
console.log(`built ${out}`);
