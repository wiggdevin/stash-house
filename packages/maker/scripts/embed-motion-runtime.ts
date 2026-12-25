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

/** Only a React file with split text calls these, so it gets them apart from the player. */
const SPLIT = ["SEGMENTER", "splitText", "countMembers", "MotionWord", "splitCopy"];
const namesOf = (s: ts.Statement): string[] => ts.isVariableStatement(s) ? s.declarationList.declarations.map((d) => d.name.getText()) : (ts.isFunctionDeclaration(s) || ts.isTypeAliasDeclaration(s)) && s.name ? [s.name.text] : [];

function source(): { player: string; split: string } {
  const curves = parse(CURVES), runtime = parse(RUNTIME);
  const bezier = curves.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === "cubicBezier");
  if (!bezier) throw new Error("cubicBezier is no longer a function in the schema");
  const own = runtime.statements.filter((s) => {
    if (!ts.isImportDeclaration(s)) return true;
    if (s.getText(runtime) !== 'import { cubicBezier } from "@stash/schema";') throw new Error(`the player may import nothing but cubicBezier: ${s.getText(runtime)}`);
    return false;
  });
  const print = (s: ts.Statement, file: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, s, file).replace(/^export /, "");
  const split = own.filter((s) => namesOf(s).some((n) => SPLIT.includes(n)));
  if (split.length !== SPLIT.length) throw new Error(`the player no longer has all of ${SPLIT.join(", ")}`);
  return { player: [print(bezier, curves), ...own.filter((s) => !split.includes(s)).map((s) => print(s, runtime))].join("\n"), split: split.map((s) => print(s, runtime)).join("\n") };
}

export function buildEmbed(): string {
  const { player: text, split } = source();
  const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } }).outputText;
  const player = `const StashMotion = (() => {\n${js.replace(/^export \{\};?\n?/m, "")}return { mountMotion };\n})();\n`;
  if (/<\/script|<!--/i.test(player)) throw new Error("the player contains text that would end a script element");
  return `// Generated from runtime.ts by scripts/embed-motion-runtime.ts. Do not edit.\n/** Defines \`StashMotion.mountMotion\` in a page. */\nexport const RUNTIME_JS = ${JSON.stringify(player)};\n/** The same player as TypeScript, for the React export. */\nexport const RUNTIME_TS = ${JSON.stringify(text)};\n/** What a React file needs besides the player when it splits text. */\nexport const RUNTIME_SPLIT_TS = ${JSON.stringify(split)};\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(EMBED_FILE, buildEmbed());
