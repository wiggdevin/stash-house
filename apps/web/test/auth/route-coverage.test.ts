// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { remoteRouteDecisions, remoteModalDecisions, remoteTemplateDecision } from "@/lib/auth/remote-routes";
import { metadataPolicies, modalPolicies, pagePolicies, policyForMethod, routePolicies } from "@/lib/auth/route-policy";

const app = resolve("src/app");
function* files(root:string):Generator<string> {
  for(const f of readdirSync(root,{withFileTypes:true})) {
    const p = join(root,f.name);
    if(f.isDirectory()) yield* files(p);
    else if (/\.tsx?$/.test(p)) yield p;
  }
}
const method = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
function exportsOf(file:string) {
  const tree=ts.createSourceFile(file,readFileSync(file,"utf8"),ts.ScriptTarget.Latest,true);
  const names:string[]=[];
  for(const item of tree.statements) {
    if(ts.isExportDeclaration(item) && item.exportClause && ts.isNamedExports(item.exportClause)) {
      names.push(...item.exportClause.elements.map(e=>e.name.text));
    } else if(ts.canHaveModifiers(item) && ts.getModifiers(item)?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)) {
      if(ts.isFunctionDeclaration(item)&&item.name) names.push(item.name.text);
      if(ts.isVariableStatement(item)) for(const decl of item.declarationList.declarations) if(ts.isIdentifier(decl.name)) names.push(decl.name.text);
    }
  }
  return names;
}
it("classifies every method, re-export, implicit HEAD/OPTIONS, page and metadata export",()=>{
  const routes:string[]=[],pages:string[]=[],metadata:string[]=[];
  for(const f of files(app)){
    const rel=relative(app,f);
    const dir=rel.replace(/\/?(?:route\.ts|page\.tsx|layout\.tsx)$/,"");
    if(f.endsWith("/route.ts")){
      const path="/"+dir;
      routes.push(path);
      const verbs=exportsOf(f).filter(e=>method.test(e));
      expect(verbs.length,path).toBeGreaterThan(0);
      for(const verb of [...verbs,"OPTIONS",...(verbs.includes("GET")?["HEAD"]:[])]) {
        expect(policyForMethod(path,verb),path+" "+verb).toBeTruthy();
      }
      expect(Object.keys(routePolicies[path]??{}).filter(v=>v!=="OPTIONS").sort(),path).toEqual(verbs.filter(v=>v!=="OPTIONS").sort());
    } else if(f.endsWith("/page.tsx")){
      if(dir.startsWith("@modal")) expect(modalPolicies[dir],dir).toBeTruthy();
      else {
        const path="/"+dir.split("/").filter(p=>!p.startsWith("(")).join("/");
        pages.push(path);
        expect(pagePolicies[path],path).toBeTruthy();
      }
    }
    if(exportsOf(f).some(e=>["metadata","generateMetadata"].includes(e))) metadata.push(rel);
  }
  expect(routes.sort()).toEqual(Object.keys(routePolicies).sort());
  expect(pages.sort()).toEqual(Object.keys(pagePolicies).sort());
  expect(metadata.sort()).toEqual(Object.keys(metadataPolicies).sort());
});

it("shipping app code has no raw Store constructor or DB prepare call",()=>{
  const failures:string[]=[];
  for(const f of files(resolve("src"))){
    const tree=ts.createSourceFile(f,readFileSync(f,"utf8"),ts.ScriptTarget.Latest,true);
    function visit(n:ts.Node) {
      if(ts.isNewExpression(n)&&n.expression.getText(tree)==="Store") failures.push(f+": new Store");
      if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==="prepare"&&
        !(f.endsWith("/agent-server/runner.ts")&&n.expression.expression.getText(tree)==="driver")) failures.push(f+": "+n.expression.getText(tree));
      ts.forEachChild(n,visit);
    }
    visit(tree);
  }
  expect(failures).toEqual([]);
});

it("client code does not contain bare data-route literals",()=>{
  const failures:string[]=[];
  for(const f of files(resolve("src"))){
    if(/\/(?:server|agent-server|ext-server|lib\/auth|app\/api)\//.test(f))continue;
    const tree=ts.createSourceFile(f,readFileSync(f,"utf8"),ts.ScriptTarget.Latest,true);
    function visit(n:ts.Node){
      if(ts.isStringLiteral(n)||ts.isNoSubstitutionTemplateLiteral(n)||ts.isTemplateExpression(n)){
        const path=ts.isTemplateExpression(n)?n.head.text:n.text;
        if(/^\/api\/(?!auth\/|w\/)/.test(path)){
          const parent=n.parent;
          if(!ts.isCallExpression(parent)||parent.expression.getText(tree)!=="appPath"||parent.arguments[0]!==n) failures.push(f+": "+path);
        }
      }
      ts.forEachChild(n,visit);
    }
    visit(tree);
  }
  expect(failures).toEqual([]);
});

it("explicitly classifies each route, exported method, implicit HEAD/OPTIONS and page/modal for remote open",()=>{
  expect(Object.keys(remoteRouteDecisions).sort()).toEqual([...Object.keys(routePolicies),...Object.keys(pagePolicies)].sort());
  expect(Object.keys(remoteModalDecisions).sort()).toEqual(Object.keys(modalPolicies).sort());
  for(const [path,methods] of Object.entries(routePolicies)){
    const verbs=Object.keys(methods);
    // Explicit decisions are not inferred from a generic role: even a new method on an existing route must be reviewed.
    expect(remoteRouteDecisions[path]?.split(" ").map(v=>v.replace(/^!/,"")).sort(),path).toEqual(verbs.sort());
    for(const verb of [...verbs,"OPTIONS",...(verbs.includes("GET")?["HEAD"]:[])])
      expect(["allow","deny"],path+" "+verb).toContain(remoteTemplateDecision(path,verb));
  }
  for(const path of Object.keys(pagePolicies)){
    expect(remoteRouteDecisions[path]?.replace(/^!/,""),path).toBe("GET");
    for(const verb of ["GET","HEAD"])expect(["allow","deny"],path+" "+verb).toContain(remoteTemplateDecision(path,verb));
  }
  for(const decision of Object.values(remoteModalDecisions))expect(["allow","deny"]).toContain(decision);
});
