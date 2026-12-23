// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { compare, growth, inspect, renameBaseline, scan } from "../../../../tools/ui-drift.ts";
import { transitions, transitionFor } from "@/ui/motion";
import { pathPolicy } from "@/lib/auth/route-policy";
import { remoteRouteAllowed } from "@/lib/auth/remote-routes";
import { captureAllowed } from "@/lib/telemetry/privacy";
import baseline from "./baseline.json";

it("holds every source file to its own UI baseline", () => {
  const { increases, decreases } = compare(scan(resolve("src")), baseline);
  expect(increases, increases.join("\n")).toEqual([]);
  expect(decreases, `Run node tools/ui-baseline.mjs from the repo root.\n${decreases.join("\n")}`).toEqual([]);
}, 30000);

it("counts JSX and utility fragments, including conditional styles and class constants", () => {
  const hits = inspect("sample.tsx", `
    const cls = "rounded-t-[11px] text-[13px] hover:bg-[#fff] focus:text-[rebeccapurple]";
    const style = { borderRadius: 7, color: active ? "rgb(0 0 0)" : "#fefefe", fontSize: 14 };
    const el = <><button title="Send" className={cls} style={style} />
      <a title="Open" /><Button title="prop" /><span title="note" />
      <input className={cn("border-[1.5px]", ok && "text-[1rem]")} /></>;
    // <button title="ignore" />
    const data = "#abc";
  `);
  expect(hits.map(h => h.kind).sort()).toEqual([
    "button", "color", "color", "color", "color", "radius", "radius", "text", "text", "text", "title", "title",
  ]);
  expect(hits.find(h => h.kind === "button")?.line).toBe(4);
});

it("exempts the item swatch fill only", () => {
  const src = 'function SwatchButton() { return <span style={{backgroundColor: swatch.hex, color: "#fff"}} /> }';
  expect(inspect("kinds/shared/ui.tsx", src)).toHaveLength(1);
  expect(inspect("elsewhere.tsx", src)).toHaveLength(2);
  expect(inspect("kinds/shared/ui.tsx", src.replace("swatch.hex", '"#444"'))).toHaveLength(2);
});

it("detects new files, category swaps and removed files independently", () => {
  const result = compare({ counts: { a: { title: 1 }, b: { button: 1 } }, locations: new Map() },
    { a: { button: 1 }, c: { color: 2 } });
  expect(result.increases).toEqual(["src/a:1 title 0 → 1", "src/b:1 button 0 → 1"]);
  expect(result.decreases).toEqual(["src/a:1 button 1 → 0", "src/c:1 color 2 → 0"]);
});

it("keeps CSS and Motion timings together and jumps on reduced motion", () => {
  const css = readFileSync("src/app/globals.css", "utf8");
  for (const name of ["open", "close", "hover", "row"] as const) {
    expect(css).toContain(`--motion-${name}: ${transitions[name].duration}s`);
    expect(css).toContain(`--motion-ease: cubic-bezier(${transitions[name].ease.join(", ")})`);
  }
  expect(transitionFor("panelRise", true)).toEqual({ duration: 0 });
});

it("keeps the reference local and outside telemetry", () => {
  expect(pathPolicy("/design", "GET")).toBe("self");
  for (const verb of ["GET", "HEAD"]) expect(remoteRouteAllowed("/design", verb)).toBe(false);
  for (const path of ["/design", "/w/studio/design"]) expect(captureAllowed(path)).toBe(false);
});

it("counts button equivalents and interactive titles once each", () => {
  const hits = inspect("x.tsx", `
    const el = <><motion.button role="button" title="one"/><div role={"button"} title="two"/>
      <input type="button"/><input type={'submit'}/><input type="text"/>
      <Link title="three"/><ScopedAnchor title="four"/><motion.a title="five"/></>;
    createElement("button"); React.createElement("button", {}); document.createElement("button");
  `);
  expect(hits.filter(h => h.kind === "button")).toHaveLength(7);
  expect(hits.filter(h => h.kind === "title")).toHaveLength(5);
});

it("counts palette classes and named radii, leaving system tokens alone", () => {
  const source = '<p className="bg-red-500 sm:hover:text-zinc-300/50 border-l-amber-700 text-gray-300 rounded-t-lg rounded-full rounded-2xl rounded-row rounded-media"/>';
  expect(inspect("x.tsx", source).map(h => h.kind).sort()).toEqual(["color", "color", "color", "radius", "radius", "radius"]);
});

it("distinguishes prose, zero, inherit and token-only styles from hardcoded branches", () => {
  const source = `const msg = "Use text-[14px] here";
    const el = <div className="bg-[rgb(var(--brand))]" style={{ borderRadius: 0, fontSize: "inherit",
      color: on ? "var(--a)" : "var(--b)", backgroundColor: "rgb(var(--white))" }} />;`;
  expect(inspect("x.tsx", source)).toEqual([]);
  expect(inspect("x.tsx", source.replace("var(--a)", "#fff"))).toHaveLength(1);
  expect(inspect("x.tsx", 'const cls = "text-[14px]";')).toHaveLength(1);
});

it("handles destructuring defaults without a variable initializer", () => {
  expect(inspect("x.tsx", 'for (const [el = <i style={{backgroundColor: c}}/>] of rows) {}')).toHaveLength(1);
});

it("blocks per-kind growth against the merge base and accepts a first baseline", () => {
  const old = { a: { button: 3, title: 1 } };
  const next = { b: { button: 1, title: 2 } };
  expect(growth(next, null)).toEqual([]);
  expect(growth(next, old)).toEqual(["title 1 → 2"]);
  expect(growth({ b: old.a }, old)).toEqual([]);
});

it("transfers only an existing file's allowance on an explicit rename", () => {
  const old = { a: { button: 3, title: 1 } };
  const moved = renameBaseline(old, "a", "b");
  expect(moved).toEqual({ b: old.a });
  expect(() => renameBaseline(old, "c", "b")).toThrow();
  expect(() => renameBaseline({ ...old, b: {} }, "a", "b")).toThrow();
});

it("uses chrome tokens on the canvas rail and panels", () => {
  for (const file of ["canvas/sidebar/CanvasRail", "canvas/CanvasHost", "maker/panels/storyboard", "maker/clip/ClipPanel", "genui/lib/panel-ui"])
    expect(readFileSync(`src/${file}.tsx`, "utf8")).not.toMatch(/#(?:2f2f2f|0e0e0e|151515)/i);
});
