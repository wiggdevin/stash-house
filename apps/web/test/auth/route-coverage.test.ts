// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { remoteModalDecisions, remoteRouteDecisions, remoteTemplateDecision } from "@/lib/auth/remote-routes";
import { metadataPolicies, modalPolicies, pagePolicies, policyForMethod, routePolicies } from "@/lib/auth/route-policy";

const app = resolve("src/app"), METHOD = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
function* files(root: string): Generator<string> {
  for (const f of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, f.name);
    if (f.isDirectory()) yield* files(p);
    else if (/\.tsx?$/.test(p)) yield p;
  }
}
const parse = (f: string) => ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true);
function exportsOf(file: string) {
  const names: string[] = [];
  for (const s of parse(file).statements) {
    if (ts.isExportDeclaration(s) && s.exportClause && ts.isNamedExports(s.exportClause)) names.push(...s.exportClause.elements.map((e) => e.name.text));
    else if (ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isFunctionDeclaration(s) && s.name) names.push(s.name.text);
      if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text);
    }
  }
  return names;
}
function scan(filter: (f: string) => boolean, check: (n: ts.Node, tree: ts.SourceFile, f: string, fail: (msg: string) => void) => void) {
  const failures: string[] = [];
  for (const f of files(resolve("src"))) {
    if (!filter(f)) continue;
    const tree = parse(f), visit = (n: ts.Node) => { check(n, tree, f, (m) => failures.push(m)); ts.forEachChild(n, visit); };
    visit(tree);
  }
  return failures;
}

it("classifies every method, re-export, implicit HEAD/OPTIONS, page and metadata export", () => {
  const routes: string[] = [], pages: string[] = [], metadata: string[] = [];
  for (const f of files(app)) {
    const rel = relative(app, f), dir = rel.replace(/\/?(?:route\.ts|page\.tsx|layout\.tsx)$/, ""), names = exportsOf(f);
    if (f.endsWith("/route.ts")) {
      const path = "/" + dir, verbs = names.filter((e) => METHOD.test(e));
      routes.push(path);
      expect(verbs.length, path).toBeGreaterThan(0);
      for (const v of [...verbs, "OPTIONS", ...(verbs.includes("GET") ? ["HEAD"] : [])]) expect(policyForMethod(path, v), `${path} ${v}`).toBeTruthy();
      expect(Object.keys(routePolicies[path] ?? {}).filter((v) => v !== "OPTIONS").sort(), path).toEqual(verbs.filter((v) => v !== "OPTIONS").sort());
    } else if (f.endsWith("/page.tsx")) {
      if (dir.startsWith("@modal")) expect(modalPolicies[dir], dir).toBeTruthy();
      else { const path = "/" + dir.split("/").filter((p) => !p.startsWith("(")).join("/"); pages.push(path); expect(pagePolicies[path], path).toBeTruthy(); }
    }
    if (names.some((e) => e === "metadata" || e === "generateMetadata")) metadata.push(rel);
  }
  expect([routes.sort(), pages.sort(), metadata.sort()]).toEqual([Object.keys(routePolicies).sort(), Object.keys(pagePolicies).sort(), Object.keys(metadataPolicies).sort()]);
});
it("shipping app code has no raw Store constructor or DB prepare call", () => {
  expect(scan(() => true, (n, tree, f, fail) => {
    if (ts.isNewExpression(n) && n.expression.getText(tree) === "Store") fail(`${f}: new Store`);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "prepare" && !(/\/agent-server\/(?:motion\/)?runner\.ts$/.test(f) && n.expression.expression.getText(tree) === "driver")) fail(`${f}: ${n.expression.getText(tree)}`);
  })).toEqual([]);
});
it("client code does not contain bare data-route literals", () => {
  expect(scan((f) => !/\/(?:server|agent-server|ext-server|insights-server|lib\/auth|app\/api)\//.test(f), (n, tree, f, fail) => {
    if (!ts.isStringLiteral(n) && !ts.isNoSubstitutionTemplateLiteral(n) && !ts.isTemplateExpression(n)) return;
    const path = ts.isTemplateExpression(n) ? n.head.text : n.text;
    if (/^\/api\/(?!auth\/|w\/)/.test(path) && (!ts.isCallExpression(n.parent) || n.parent.expression.getText(tree) !== "appPath" || n.parent.arguments[0] !== n)) fail(`${f}: ${path}`);
  })).toEqual([]);
});
it("explicitly classifies each route, exported method, implicit HEAD/OPTIONS and page/modal for remote open", () => {
  expect(Object.keys(remoteRouteDecisions).sort()).toEqual([...Object.keys(routePolicies), ...Object.keys(pagePolicies)].sort());
  expect(Object.keys(remoteModalDecisions).sort()).toEqual(Object.keys(modalPolicies).sort());
  for (const [path, methods] of Object.entries(routePolicies)) {
    const verbs = Object.keys(methods);
    expect(remoteRouteDecisions[path]?.split(" ").map((v) => v.replace(/^!/, "")).sort(), path).toEqual(verbs.sort());
    for (const v of [...verbs, "OPTIONS", ...(verbs.includes("GET") ? ["HEAD"] : [])]) expect(["allow", "deny"], `${path} ${v}`).toContain(remoteTemplateDecision(path, v));
  }
  for (const path of Object.keys(pagePolicies)) {
    expect(remoteRouteDecisions[path]?.replace(/^!/, ""), path).toBe("GET");
    for (const v of ["GET", "HEAD"]) expect(["allow", "deny"], `${path} ${v}`).toContain(remoteTemplateDecision(path, v));
  }
  for (const d of Object.values(remoteModalDecisions)) expect(["allow", "deny"]).toContain(d);
});
