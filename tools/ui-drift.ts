import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const kinds = ["button", "title", "color", "radius", "text"] as const;
type Kind = typeof kinds[number];
type Counts = Partial<Record<Kind, number>>;
export type Baseline = Record<string, Counts>;
type Finding = { kind: Kind; line: number };

const interactive = /^(?:a|Link|ScopedAnchor|motion\.a|area|button|motion\.button|input|select|textarea|option|summary|details|label|audio|video|iframe|embed|object)$/;
const literalColor = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color(?:-mix)?)\(/ig;
const dimension = /^(?:length:|clamp\(|min\(|max\(|calc\(|[.\d]+(?:px|r?em|%|pt|v[hw]|cq[whi]))/i;
// Match utilities in shared class constants, cn() branches and template fragments too.
const arbitrary = /(?:^|[\s:!])((?:rounded(?:-[a-z]{1,2})?|text|bg|from|via|to|ring(?:-offset)?|border(?:-[trblxyse])?|outline|decoration|fill|stroke|caret|accent|placeholder|divide|shadow|inset-shadow|drop-shadow)-\[|\[(?:color|background(?:-color)?|border(?:-color|-radius)?|font-size):)([^\]\s]*)/g;

const palette = /(?:^|[\s:!])(?:text|bg|from|via|to|ring(?:-offset)?|border(?:-[trblxyse])?|outline|decoration|fill|stroke|caret|accent|placeholder|divide|shadow|inset-shadow|drop-shadow|text-shadow)-(?:slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|taupe|mauve|mist|olive)-(?:50|[1-9]00|950)(?=[/!\s]|$)/g;
const namedRadius = /(?:^|[\s:!])rounded(?:-(?:[trblse]|[tb][lr]|[se][se]))?(?:-(?:none|xs|sm|md|lg|[234]?xl|full))?(?=[!\s]|$)/g;
const token = /^(?:0(?:px|rem|em|%)?|inherit|var\(--[\w-]+\)|rgba?\(var\(--[\w-]+\)(?:\s*\/\s*[\d.]+%?)?\))$/;

function tokenValue(value: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(value)) return tokenValue(value.expression);
  if (ts.isConditionalExpression(value)) return tokenValue(value.whenTrue) && tokenValue(value.whenFalse);
  return (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)) && token.test(value.text);
}

function isClassContext(node: ts.Node, value: string) {
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (ts.isJsxAttribute(owner)) return owner.name.getText() === "className";
    if (ts.isJsxElement(owner) || ts.isJsxFragment(owner)) return false;
    if (ts.isCallExpression(owner) && /^(cn|clsx|classNames|twMerge)$/.test(owner.expression.getText())) return true;
    if (ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner)) {
      if (/(?:class(?:name|es)?|cls|style|btn)$/i.test(owner.name.getText())) return true;
      break;
    }
    if (ts.isStatement(owner)) break;
  }
  // Outside a class expression, distinguish standalone utility lists from sentences.
  return value.split(/\s+/).every(word => !/^[a-z]+[.,;:]?$/i.test(word)
    || /^(?:absolute|relative|fixed|sticky|static|block|hidden|flex|grid|inline|truncate|container|table|italic|underline|uppercase|lowercase|capitalize|transition|isolate|grow|shrink|border|rounded|shadow|ring|outline|transform|antialiased|group|peer|visible|invisible|contents|resize|blur|invert|filter|grayscale|collapse|sr|sepia)$/.test(word));
}

function attribute(node: ts.JsxOpeningLikeElement, name: string) {
  for (const prop of node.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || prop.name.getText() !== name) continue;
    const value = prop.initializer;
    const literal = value && ts.isJsxExpression(value) ? value.expression : value;
    if (literal && ts.isStringLiteralLike(literal)) return literal.text;
  }
}

// Only the colour painted from the item in these swatch renderers. Literal overrides,
// borders, labels, and the same expressions anywhere else still count.
const swatches = new Set([
  "kinds/shared/ui.tsx:SwatchButton:swatch.hex", "kinds/shared/ui.tsx:SwatchStrip:c",
  "kinds/image/index.tsx:ImageSheet:c", "kinds/palette/index.tsx:PaletteCard:c",
  "kinds/palette/index.tsx:PaletteDetail:s.hex", "kinds/palette/index.tsx:PaletteSheet:s.hex",
  "canvas/part.tsx:PartBody:s.hex",
]);
function enclosingName(node: ts.Node) {
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n)) return n.name?.text;
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isArrowFunction(n.initializer)) return n.name.getText();
  }
}

export function inspect(file: string, source: string): Finding[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: Finding[] = [];
  function report(kind: Kind, node: ts.Node, offset = 0) {
    hits.push({ kind, line: tree.getLineAndCharacterOfPosition(node.getStart(tree) + offset).line + 1 });
  }
  function classes(node: ts.Node, value: string) {
    if (!/(?:rounded|-[a-z]+-\d|\[)/.test(value)) return;
    if (!isClassContext(node, value)) return;
    for (const match of value.matchAll(palette)) report("color", node, match.index + 1);
    for (const match of value.matchAll(namedRadius)) report("radius", node, match.index + 1);
    for (const match of value.matchAll(arbitrary)) {
      const [, key = "", arg = ""] = match;
      const at = match.index + 1;
      if (token.test(arg.replaceAll("_", " "))) continue;
      if (key.startsWith("rounded") || key === "[border-radius:") report("radius", node, at);
      else if (key === "[font-size:" || (key === "text-[" && dimension.test(arg))) report("text", node, at);
      else if (arg.match(literalColor)) {
        for (const color of arg.matchAll(literalColor)) report("color", node, at + color.index);
      } else if (!dimension.test(arg) && !/^(?:url|image|position|size|length|linear-gradient|radial-gradient)[:(]/.test(arg)
        && !/shadow|^\[border:/.test(key) && !/^[\d.]+$/.test(arg)) report("color", node, at);
    }
  }

  const bindings = new Map<string, ts.Expression>();
  const styles = new Set<ts.Node>();
  function style(node: ts.Node) {
    if (styles.has(node)) return;
    styles.add(node);
    if (ts.isIdentifier(node)) {
      const init = bindings.get(node.text);
      if (init) style(init);
    } else if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const key = node.name.getText(tree).replace(/["']/g, "");
      const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;
      if (tokenValue(value)) return;
      const raw = value.getText(tree);
      if (/^(?:border\w*Radius|border-radius|fontSize|font-size)$/.test(key)) {
        report(key.startsWith("font") ? "text" : "radius", value);
      } else if (key === "backgroundColor" && swatches.has(`${file}:${enclosingName(node)}:${raw}`)) {
        return;
      } else {
        const colors = [...raw.matchAll(literalColor)];
        for (const color of colors) report("color", value, color.index);
        if (!colors.length && /^(?:color|background(?:Color)?|fill|stroke|.*Color)$/.test(key)
          && !/^[`"'](?:var\(--[\w-]+\)|inherit|transparent|none|currentColor)[`"']$/.test(raw)) report("color", value);
      }
    } else ts.forEachChild(node, style);
  }

  const roots: ts.Node[] = [];
  function visit(n: ts.Node) {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(tree);
      const button = tag === "button" || tag === "motion.button" || attribute(n, "role") === "button"
        || (tag === "input" && /^(button|submit)$/i.test(attribute(n, "type") ?? ""));
      if (button) report("button", n);
      for (const attr of n.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        if (attr.name.getText(tree) === "title" && (button || interactive.test(tag))) report("title", attr);
        if (attr.name.getText(tree) === "style" && attr.initializer) roots.push(attr.initializer);
      }
    }
    if (ts.isCallExpression(n) && (ts.isIdentifier(n.expression) ? n.expression.text === "createElement"
      : ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "createElement")) {
      const [tag] = n.arguments;
      if (tag && ts.isStringLiteralLike(tag) && tag.text === "button") report("button", n);
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      bindings.set(n.name.text, n.initializer);
      if (n.type?.getText(tree).includes("CSSProperties")) roots.push(n.initializer);
    }
    if (ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n)) classes(n, n.text);
    ts.forEachChild(n, visit);
  }
  visit(tree);
  roots.forEach(style);
  return hits;
}

export function scan(root: string) {
  const counts: Baseline = {};
  const locations = new Map<string, Finding[]>();
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
    if (file.startsWith("ui/") || !/\.[jt]sx?$/.test(file)) continue;
    const hits = inspect(file, readFileSync(join(root, file), "utf8"));
    if (!hits.length) continue;
    const row: Counts = {};
    for (const { kind } of hits) row[kind] = (row[kind] ?? 0) + 1;
    counts[file] = row;
    locations.set(file, hits);
  }
  return { counts, locations };
}

export function compare({ counts, locations }: ReturnType<typeof scan>, baseline: Baseline) {
  const increases: string[] = [], decreases: string[] = [];
  for (const file of Object.keys({ ...baseline, ...counts })) {
    for (const kind of kinds) {
      const before = baseline[file]?.[kind] ?? 0, after = counts[file]?.[kind] ?? 0;
      if (after === before) continue;
      const lines = locations.get(file)?.filter(hit => hit.kind === kind).map(hit => hit.line);
      const message = `src/${file}:${lines?.join(",") || 1} ${kind} ${before} → ${after}`;
      (after > before ? increases : decreases).push(message);
    }
  }
  return { increases, decreases };
}

export function totals(baseline: Baseline) {
  const sums = { button: 0, title: 0, color: 0, radius: 0, text: 0 };
  for (const row of Object.values(baseline)) {
    for (const kind of kinds) {
      const count = row[kind] ?? 0;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error(`Invalid UI baseline count for ${kind}`);
      sums[kind] += count;
    }
  }
  return sums;
}

export function growth(next: Baseline, base: Baseline | null) {
  if (!base) return [];
  const before = totals(base), after = totals(next);
  return kinds.filter(k => after[k] > before[k]).map(k => `${k} ${before[k]} → ${after[k]}`);
}

export function renameBaseline(baseline: Baseline, from: string, to: string): Baseline {
  if (!Object.hasOwn(baseline, from) || Object.hasOwn(baseline, to)) throw new Error("Expected existing source and new destination");
  const { [from]: row, ...rest } = baseline;
  if (!row) throw new Error("Missing baseline row");
  return { ...rest, [to]: row };
}
