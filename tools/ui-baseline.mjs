import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compare, growth, renameBaseline, scan, totals } from "./ui-drift.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const src = join(root, "apps/web/src");
const path = "apps/web/test/ui/baseline.json";
const file = join(root, path);
const baseline = JSON.parse(readFileSync(file, "utf8"));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

function checkBase(ref, head = "HEAD") {
  const base = git("merge-base", head, ref);
  const previous = git("ls-tree", "--name-only", base, "--", path)
    ? JSON.parse(git("show", `${base}:${path}`)) : null;
  console.log(base, previous ? totals(previous) : "First UI baseline", "→", totals(baseline));
  const increases = growth(baseline, previous);
  if (increases.length) throw new Error(`UI totals grew since merge base.\n${increases.join("\n")}`);
}

function update(from, to) {
  if (from && (existsSync(join(src, from)) || !existsSync(join(src, to)))) {
    throw new Error("Move the source file first. Paths are relative to apps/web/src.");
  }
  const before = from ? renameBaseline(baseline, from, to) : baseline;
  const result = scan(src);
  const { increases, decreases } = compare(result, before);
  if (increases.length) throw new Error(`Refusing to increase UI debt.\n${increases.join("\n")}`);
  if (!from && !decreases.length) return console.log("UI baseline unchanged.");
  writeFileSync(file, `${JSON.stringify(result.counts, null, 2)}\n`);
  if (from) console.log(`${from} → ${to}`);
  if (decreases.length) console.log(decreases.join("\n"));
}

const [mode, a, b, ...other] = process.argv.slice(2);
if (mode === undefined) update();
else if (mode === "--check-base" && a && !other.length) checkBase(a, b);
else if (mode === "--rename" && a && b && !other.length) update(a, b);
else throw new Error("Usage: node tools/ui-baseline.mjs [--check-base REF [HEAD] | --rename OLD NEW]");
