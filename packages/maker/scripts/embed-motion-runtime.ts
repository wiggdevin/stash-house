/**
 * Writes the Motion Studio player as text, for the pages and exports that carry it with them. Run it after changing
 * `src/motion-studio/runtime.ts`: `pnpm --filter @stash/maker embed:motion-runtime`. A test fails when it is stale.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const RUNTIME = fileURLToPath(new URL("../src/motion-studio/runtime.ts", import.meta.url));
const CURVES = fileURLToPath(new URL("../../schema/src/maker/motion.ts", import.meta.url));
export const EMBED_FILE = fileURLToPath(new URL("../src/motion-studio/runtime.generated.ts", import.meta.url));

const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

function source(): string {
  const curves = parse(CURVES), runtime = parse(RUNTIME);
  const bezier = curves.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === "cubicBezier");
  if (!bezier) throw new Error("cubicBezier is no longer a function in the schema");
  const own = runtime.statements.filter((s) => {
    if (!ts.isImportDeclaration(s)) return true;
    if (s.getText(runtime) !== 'import { cubicBezier } from "@stash/schema";') throw new Error(`the player may import nothing but cubicBezier: ${s.getText(runtime)}`);
    return false;
  });
  const print = (s: ts.Statement, file: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, s, file).replace(/^export /, "");
  return [print(bezier, curves), ...own.map((s) => print(s, runtime))].join("\n");
}

export function buildEmbed(): string {
  const text = source();
  const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } }).outputText;
  const player = `const StashMotion = (() => {\n${js.replace(/^export \{\};?\n?/m, "")}return { mountMotion };\n})();\n`;
  if (/<\/script|<!--/i.test(player)) throw new Error("the player contains text that would end a script element");
  return `// Generated from runtime.ts by scripts/embed-motion-runtime.ts. Do not edit.\n/** Defines \`StashMotion.mountMotion\` in a page. */\nexport const RUNTIME_JS = ${JSON.stringify(player)};\n/** The same player as TypeScript, for the React export. */\nexport const RUNTIME_TS = ${JSON.stringify(text)};\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(EMBED_FILE, buildEmbed());
