import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SiteSpecSchema, type SiteWriteOp, type SiteSpec } from "@stash/schema";
import { buildSite, writeSiteChange, type SiteWriteInput, type SiteFontSource } from "../src/site";
import { chromiumEnv, resolveChromium } from "../src/export";
import { elementRecords } from "../src/site/write";

async function fixture(html: string, palette = ["#111111", "#222222"], images: string[] = [], initialFonts: string[] = [], extra: Partial<SiteSpec> = {}) {
  const root = mkdtempSync(join(tmpdir(), "stash-style-"));
  const spec = SiteSpecSchema.parse({ title: "Test", palette, fontItemIds: initialFonts, pages: [{path: "index", title: "Home", sections: [{key: "hero", name: "Hero", html}]}], ...extra });
  for (const id of images) writeFileSync(join(root, id+".png"), id);
  const font = (id:string): SiteFontSource => ({itemId:id, family:id, files:[{file:join(root,id+".woff2"),format:"woff2",style:"normal",variable:true}]});
  for (const id of initialFonts) writeFileSync(join(root,id+".woff2"),id);
  const common = { mediaDir: join(root, "media"), resolveMedia: (ref: {itemId:string}) => images.includes(ref.itemId) ? {file:join(root,ref.itemId+".png"),bytes:ref.itemId.length} : null, fonts: initialFonts.map(font), defaultFont: null };
  const built = await buildSite({ ...common, spec, outDir: join(root, "r1") });
  const current = built.pages.map(p => ({ ...p, html: readFileSync(join(root, "r1", p.file), "utf8") }));
  const id = (tag: string, nth = 0, page = 0) => [...elementRecords(current[page]!.html)].filter(([, r]) => r.el.tagName === tag)[nth]![0];
  const input: SiteWriteInput = {...common, spec, bindings: built.bindings, current, outDir: join(root, "r2"), ops: []};
  const change = async (ops: SiteWriteOp[]) => {
    const result = await writeSiteChange({...input, ops});
    if (result.unchanged) throw new Error("expected a rev");
    const before = readFileSync(join(input.outDir, "index.html"), "utf8");
    const outDir = join(root, "replay");
    await buildSite({...common, spec: result.spec, bindings: result.bindings, outDir});
    const norm = (html:string) => {
      const ids=new Map<string,string>();
      return html.replace(/data-stash-id="([^"]+)"/g,(_m,v:string)=>`data-stash-id="${ids.get(v) ?? (ids.set(v,`n${ids.size}`),ids.get(v))}"`);
    };
    for (const p of result.pages) expect(norm(readFileSync(join(outDir,p.file),"utf8"))).toBe(norm(readFileSync(join(input.outDir,p.file),"utf8")));
    expect(readFileSync(join(outDir, "styles.css"), "utf8")).toBe(readFileSync(join(input.outDir, "styles.css"), "utf8"));
    return { result, html: before, css: readFileSync(join(input.outDir, "styles.css"), "utf8") };
  };
  const refuse = async (ops: SiteWriteOp[], code: string, opIndex: number | null = 0) => {
    await expect(writeSiteChange({...input, ops})).rejects.toMatchObject({code, opIndex});
    expect(existsSync(input.outDir)).toBe(false);
  };
  return { root, input, id, change, refuse, font, cleanup: () => rmSync(root, {recursive: true, force: true}) };
}

describe("targeted style writes", () => {
  it("replaces only the selected class list using decoded kept tokens", async () => {
    const f = await fixture('<section><h1 class="text-5xl &#108;eading-[1.05] url(bad)">Hello</h1><p class="text-5xl">Other</p></section>');
    try {
      const r = await f.change([{op:"class", page:"index", stashId:f.id("h1"), add:["text-6xl"], remove:["text-5xl"]}]);
      expect(r.html).toContain('class="leading-[1.05] text-6xl">Hello');
      expect(r.html).toContain('class="text-5xl">Other');
      expect(r.css).toContain(".text-6xl");
      expect(r.css).toContain(".text-5xl");
    } finally { f.cleanup(); }
  });
  it("refuses ineffective or conflicting candidates; permits distinct properties and variants", async () => {
    const f = await fixture('<section><h1 class="text-5xl md:text-7xl leading-[1.05]">Hello</h1></section>');
    const op = (add: string[], remove?: string[]): SiteWriteOp => ({op:"class", page:"index", stashId:f.id("h1"), add, remove});
    try {
      await f.refuse([op(["text-bogus"])], "no_effect");
      await f.refuse([op(["bg-p9"])], "no_effect");
      await f.refuse([op(["text-6xl"])], "class_conflict");
      await f.refuse([op(["text-[5rem]"])], "class_conflict");
      await f.refuse([op(["p-4", "p-6!"])], "class_conflict");
      const r = await f.change([op(["text-6xl", "md:text-8xl", "text-[#F5EDE3]", "ring-2", "shadow-lg", "p-4", "px-6", "before:text-lg", "before:text-white", "group", "peer/name"], ["text-5xl", "md:text-7xl"])]);
      expect(r.html).toContain("leading-[1.05] text-6xl md:text-8xl");
      expect(r.css).toContain("var(--text-8xl)");
    } finally { f.cleanup(); }
  });
  it("changes palette-only CSS and keeps page bytes; refuses an unused palette even with another class change", async () => {
    const f = await fixture('<section><h1 class="bg-p1">Hello</h1></section>');
    try {
      await f.refuse([{op:"palette", colors:["#111111", "#222222"]}], "no_effect");
      const r = await f.change([{op:"palette", colors:["#ABCDEF"]}]);
      expect(r.html).toBe(f.input.current[0]!.html);
      expect(r.css).toContain("--color-p1: #ABCDEF");
    } finally { f.cleanup(); }
    const g = await fixture('<section><h1 class="text-[#111111]">Hello</h1></section>');
    try {
      await g.refuse([{op:"class",page:"index",stashId:g.id("h1"),add:["p-4"]},{op:"palette",colors:["#ABCDEF"]}], "no_effect", 1);
    } finally { g.cleanup(); }
  });
  it("recolors only literal class colors after other source edits, preserves alpha and selectors", async () => {
    const f = await fixture(`<section class="bg-[#1C1410]"><h1 class="text-[#F5EDE3]/70 hover:bg-[#C2562B]">Hello</h1><p class="bg-[radial-gradient(circle,#c2562b55,transparent)] before:content-['#C2562B'] [&>#C2562B]:text-lg group/#C2562B">#C2562B</p><a href="#C2562B" class="text-[#abcd] bg-[#fff]">link</a></section>`);
    try {
      const r = await f.change([{op:"text",page:"index",stashId:f.id("h1"),text:"Longer heading"}, {op:"class",page:"index",stashId:f.id("h1"), add:["p-4"]}, {op:"palette", recolor:[{from:"#1C1410",to:"#1B3331"},{from:"#F5EDE3",to:"#F2E8CF"},{from:"#C2562B",to:"#FF6F59"},{from:"#AABBCC",to:"#112233"},{from:"#FFFFFF",to:"#EEEEEE"}]}]);
      expect(r.html).toContain("bg-[#1B3331]");
      expect(r.html).toContain("text-[#F2E8CF]/70 hover:bg-[#FF6F59] p-4");
      expect(r.html).toContain("radial-gradient(circle,#FF6F5955,transparent)");
      expect(r.html).toContain("before:content-['#C2562B']");
      expect(r.html).toContain("group/#C2562B");
      expect(r.html).toContain('href="#C2562B"');
      expect(r.html).toContain("text-[#112233dd] bg-[#EEEEEE]");
      expect(r.html).toContain(">#C2562B</p>");
    } finally { f.cleanup(); }
  });
  it("swaps an image with class and alt edits and refuses invalid or unavailable media", async () => {
    const f = await fixture('<section><img src="stash:img_a"><p>Other</p></section>', undefined, ["img_a","img_b"]);
    const media = (src: string, stashId = f.id("img")): SiteWriteOp => ({op:"media",page:"index",stashId,src});
    try {
      await f.refuse([media("https://example.com/a.png")], "bad_value");
      await f.refuse([media("stash:img_a")], "no_effect");
      await f.refuse([media("stash:missing")], "bad_value");
      await f.refuse([media("stash:img_b",f.id("p"))], "bad_value");
      const r = await f.change([media("stash:img_b"),{op:"class",page:"index",stashId:f.id("img"),add:["w-full"]},{op:"attr",page:"index",stashId:f.id("img"),name:"alt",value:"New alt"}]);
      const bound = r.result.bindings.media["img_b#@image"]!;
      expect(r.result.bindings.media["img_a#@image"]).toBeUndefined();
      expect(r.html).toContain(`src="media/${bound}"`);
      expect(r.html).toContain('class="w-full"');
      expect(r.html).toContain('alt="New alt"');
      expect(readFileSync(join(f.input.mediaDir,bound),"utf8")).toBe("img_b");
    } finally { f.cleanup(); }
  });
  it("rebinds only new fonts, preserves retained faces and maps font families in order", async () => {
    const f = await fixture('<section><h1 class="font-display">Hello</h1><p class="font-sans">Body</p></section>',undefined,[],["font_a","font_b"]);
    try {
      await f.refuse([{op:"fonts",itemIds:["font_a","font_b"]}], "no_effect");
      await f.refuse([{op:"fonts",itemIds:["font_a","font_a"]}], "bad_value");
      await f.refuse([{op:"fonts",itemIds:["font_missing"]}], "bad_value");
      const initial = f.input.bindings!.fonts!;
      const kept = initial.faces.find(face=>face.family==="font_b")!;
      writeFileSync(join(f.root,"font_b.woff2"),"live changed");
      writeFileSync(join(f.root,"font_c.woff2"),"new font");
      let read: readonly string[] = [];
      f.input.prepareResources = async (_spec,bindings,_uses,requirements) => {
        read = requirements.freshFontIds!;
        return {bindings,fonts:read.map(f.font),resolveMedia:f.input.resolveMedia};
      };
      const r = await f.change([{op:"fonts",itemIds:["font_b","font_c"]},{op:"class",page:"index",stashId:f.id("p"),add:["font-f2"],remove:["font-sans"]}]);
      expect(read).toEqual(["font_c"]);
      expect(r.result.bindings.fonts!.families).toEqual(["font_b","font_c"]);
      expect(r.result.bindings.fonts!.faces).toContainEqual(kept);
      expect(r.result.bindings.fonts!.faces.find(face=>face.family==="font_a")).toBeUndefined();
      expect(readFileSync(join(f.input.mediaDir,kept.src.slice(6)),"utf8")).toBe("font_b");
      expect(r.css).toContain('--font-display: "font_b"');
    } finally { f.cleanup(); }
  });
  it("refuses no-op class edits, bad tokens, duplicate requests and caps", async () => {
    const f = await fixture('<section><h1 class="text-5xl sc-stage text-bogus">Hello</h1><p>Other</p></section>');
    const op = (add:string[]=[],remove:string[]=[]):SiteWriteOp => ({op:"class",page:"index",stashId:f.id("h1"),add,remove});
    try {
      for (const [add,remove] of [[["text-5xl"],[]],[[],["text-6xl"]],[[],["text-bogus"]]]) await f.refuse([op(add,remove)],"no_effect");
      for (const t of ["url(bad)",'bad"','bad//x','bad\\x',"x".repeat(161),"sc-new"]) await f.refuse([op([t])],"bad_value");
      await f.refuse([op([],["sc-stage"])],"bad_value");
      await f.refuse([op(["p-4","p-4"])],"bad_value");
      await f.refuse([op(["text-5xl"],["text-5xl"])],"bad_value");
      await f.refuse([op(["p-4"]),op(["p-6"])],"collision",1);
      const r = await f.change([{op:"class",page:"index",stashId:f.id("p"),add:["group","group/name","peer/name"]}]);
      expect(r.html).toContain('class="group group/name peer/name"');
    } finally { f.cleanup(); }
    const g = await fixture('<section><h1 class="'+Array.from({length:120},(_,i)=>`w-[${i}px]`).join(" ")+'">Hello</h1></section>');
    try { await g.refuse([{op:"class",page:"index",stashId:g.id("h1"),add:["group"]}],"bad_value"); } finally { g.cleanup(); }
    const h = await fixture('<section>'+Array.from({length:3},(_,p)=>'<p class="'+Array.from({length:90},(_,i)=>`w-[${p*90+i}px]`).join(" ")+'">Hello</p>').join("")+'</section>');
    try { await h.refuse(Array.from({length:3},(_,i)=>({op:"class",page:"index",stashId:h.id("p",i),add:["text-white"]})),"bad_value",2); } finally { h.cleanup(); }
  }, 30_000);
  it("palette slots are probed in the final theme and removed slots in the base theme", async () => {
    for (const reverse of [false,true]) {
      const f = await fixture('<section><h1>Hello</h1></section>',["#123456"]);
      try {
        const ops:SiteWriteOp[] = [{op:"class",page:"index",stashId:f.id("h1"),add:["bg-p2"]},{op:"palette",colors:["#123456","#ABCDEF"]}];
        await f.change(reverse ? ops.reverse() : ops);
      } finally { f.cleanup(); }
    }
    const g = await fixture('<section><h1 class="bg-p2">Hello</h1></section>');
    try {
      await g.refuse([{op:"palette",colors:["#123456"]}],"no_effect");
      const r=await g.change([{op:"palette",colors:["#123456"]},{op:"class",page:"index",stashId:g.id("h1"),remove:["bg-p2"]}]);
      expect(r.html).not.toContain("bg-p2");
      expect(r.css).not.toContain(".bg-p2");
    } finally { g.cleanup(); }
  });
  it("recolor is simultaneous, rejects dropped/non-colour uses and unsafe expressions or duplicate collapse",async()=>{
    const f=await fixture(`<section><h1 class="text-[#123456]">A</h1><p class="text-[#ABCDEF]">B</p><div class="text-[#111111] text-[#222222]">C</div><span class="text-[color:color-mix(in_srgb,#345678,white)]">D</span><div class="before:content-['#876543'] [&>#998877]:text-lg group/#998877"></div><svg><text class="text-[#AAABBB]">X</text></svg></section>`);
    const recolor=(from:string,to:string):SiteWriteOp=>({op:"palette",recolor:[{from,to}]});
    try{
      for(const from of ["#876543","#998877","#AAABBB","#999999"]) await f.refuse([recolor(from,"#000000")],"no_effect");
      await f.refuse([recolor("#345678","#000000")],"bad_value");
      await f.refuse([recolor("#111111","#222222")],"class_conflict");
      await f.refuse([recolor("#123456","#123456")],"no_effect");
      await f.refuse([{op:"palette",recolor:[{from:"#abcdef",to:"#000000"},{from:"#ABCDEF",to:"#111111"}]}],"bad_value");
      const r=await f.change([{op:"palette",recolor:[{from:"#123456",to:"#ABCDEF"},{from:"#ABCDEF",to:"#123456"}]}]);
      expect(r.html).toContain('class="text-[#ABCDEF]">A');
      expect(r.html).toContain('class="text-[#123456]">B');
    }finally{f.cleanup();}
  });
  it("recolors shared aliases and surviving mixed source edits, final insertions and replacements",async()=>{
    const f=await fixture("",undefined,[],[],{
      header:{html:'<nav class="bg-[#123456]"><a href="index">Home</a></nav>'},
      footer:{html:'<footer class="text-[#123456]">Footer</footer>'},
      pages:[{path:"index",title:"Home",sections:[{key:"hero",name:"Hero",html:'<section><h1 class="text-[#123456]">Hello</h1><p class="bg-[#123456]">Remove</p><a class="hover:text-[#123456]" href="#home">Link</a></section>'},{key:"other",name:"Other",html:'<section>Old</section>'}]},{path:"about",title:"About",sections:[{key:"about",name:"About",html:"<section>About</section>"}]}]
    });
    try{
      await f.refuse([{op:"class",page:"index",stashId:f.id("nav"),add:["p-4"]},{op:"class",page:"about",stashId:f.id("nav",0,1),add:["p-6"]}],"collision",1);
      const r=await f.change([
        {op:"class",page:"about",stashId:f.id("nav",0,1),add:["p-4"]},
        {op:"text",page:"index",stashId:f.id("h1"),text:"A new longer heading"},
        {op:"remove_element",page:"index",stashId:f.id("p")},
        {op:"attr",page:"index",stashId:f.id("a",1),name:"href",value:"#changed"},
        {op:"section",key:"other",html:'<section class="bg-[#123456]">Replacement</section>'},
        {op:"insert",page:"index",position:{at:"end"},html:'<section class="text-[#123456]">Insert</section>'},
        {op:"move",key:"other",position:{at:"start"}},
        {op:"palette",recolor:[{from:"#123456",to:"#ABCDEF"}]},
      ]);
      expect(r.html).not.toContain("#123456");
      expect(r.html).not.toContain(">Remove<");
      expect(r.html).toContain('href="#changed"');
      expect(r.html).toContain('>A new longer heading<');
      expect(r.html).toContain('class="bg-[#ABCDEF] p-4"');
      const about=readFileSync(join(f.input.outDir,"about.html"),"utf8");
      expect(about).toContain('class="bg-[#ABCDEF] p-4"');
      expect(about).toContain('class="text-[#ABCDEF]">Footer');
    }finally{f.cleanup();}
  });
  it("refuses unmappable recolor until the section is replaced",async()=>{
    const f=await fixture('<section><p class="bg-[#123456]">Unclosed<p>Second</p></section>');
    try{
      const palette:SiteWriteOp={op:"palette",recolor:[{from:"#123456",to:"#ABCDEF"}]};
      await f.refuse([palette],"ambiguous");
      const r=await f.change([{op:"section",key:"hero",html:'<section><p class="bg-[#123456]">Closed</p><p>Second</p></section>'},palette]);
      expect(r.html).toContain('class="bg-[#ABCDEF]">Closed');
    }finally{f.cleanup();}
  });
  it("rejects a forged kept class or unrelated attribute from the resource preparation seam",async()=>{
    for(const replacement of ['class="p-8"', 'class="p-4" title="unrequested"']){
      const f=await fixture('<section><h1>Heading</h1></section>');
      try{
        f.input.prepareResources=async(spec,bindings)=>{
          spec.pages[0]!.sections[0]!.html=spec.pages[0]!.sections[0]!.html.replace('class="p-4"',replacement);
          return {bindings,fonts:[],resolveMedia:f.input.resolveMedia};
        };
        await f.refuse([{op:"class",page:"index",stashId:f.id("h1"),add:["p-4"]}],"structure",null);
      }finally{f.cleanup();}
    }
  });
  it("a class edited then recolored back to its original set has no effect",async()=>{
    const f=await fixture('<section><h1 class="text-[#123456]">Heading</h1></section>');
    try{
      await f.refuse([{op:"class",page:"index",stashId:f.id("h1"),remove:["text-[#123456]"],add:["text-[#ABCDEF]"]},{op:"palette",recolor:[{from:"#ABCDEF",to:"#123456"}]}],"no_effect",0);
    }finally{f.cleanup();}
  });
  it("invalidation takes priority over a second operation's collision",async()=>{
    const f=await fixture('<section><h1 class="text-5xl">Heading</h1></section>');
    try{
      const c:SiteWriteOp={op:"class",page:"index",stashId:f.id("h1"),add:["p-4"]};
      await f.refuse([c,{op:"section",key:"hero",html:"<section>Replacement</section>"},c],"not_found",2);
    }finally{f.cleanup();}
  });
  // CI has no Chromium: skip there like the other browser tests; the lead runs this gate locally.
  it.skipIf(!resolveChromium())("measures the f6 heading at all three widths, including a stacked breakpoint override",async()=>{
    const html='<section><h1 class="font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl">Hello</h1><h2 class="text-3xl min-[1200px]:max-[1800px]:text-5xl">Stacked</h2></section>';
    const f=await fixture(html), mobile=await fixture(html);
    const executablePath=resolveChromium();
    expect(executablePath,"static computed-style gate requires installed Chromium").toBeTruthy();
    const {chromium}=await import("playwright-core");
    const browser=await chromium.launch({executablePath:executablePath!,headless:true,chromiumSandbox:true,env:chromiumEnv()});
    try{
      const change=await f.change([{op:"class",page:"index",stashId:f.id("h1"),remove:["text-5xl","md:text-7xl"],add:["text-6xl","md:text-8xl"]},{op:"class",page:"index",stashId:f.id("h2"),remove:["text-3xl","min-[1200px]:max-[1800px]:text-5xl"],add:["text-4xl","min-[1200px]:max-[1800px]:text-6xl"]}]);
      expect(change.html).toContain("font-serif leading-[1.05] max-w-3xl");
      await mobile.change([{op:"class",page:"index",stashId:mobile.id("h1"),remove:["text-5xl"],add:["text-6xl"]}]);
      const tab=await browser.newPage();
      const sizes=async(dir:string,tag="h1")=>{
        const out:number[]=[];
        for(const width of [1440,820,390]){
          await tab.setViewportSize({width,height:800});
          await tab.goto("file://"+join(dir,"index.html"));
          out.push(await tab.evaluate(`parseFloat(getComputedStyle(document.querySelector("${tag}")).fontSize)`) as number);
        }
        return out;
      };
      const before=await sizes(join(f.root,"r1")),after=await sizes(f.input.outDir),baseOnly=await sizes(mobile.input.outDir);
      console.log("f6 computed font-size px [1440,820,390]",{before,after,baseOnly});
      expect(after.every((x,i)=>x>before[i]!)).toBe(true);
      const stackedBefore=await sizes(join(f.root,"r1"),"h2"),stackedAfter=await sizes(f.input.outDir,"h2");
      console.log("stacked computed font-size px",{stackedBefore,stackedAfter});
      expect(stackedAfter.every((x,i)=>x>stackedBefore[i]!)).toBe(true);
      expect(baseOnly[0]).toBe(before[0]);expect(baseOnly[1]).toBe(before[1]);expect(baseOnly[2]).toBeGreaterThan(before[2]!);
    }finally{await browser.close();f.cleanup();mobile.cleanup();}
  },20000);
  it("strict font cap includes the default; refuses a lost font slot and accepts the explicit removal",async()=>{
    const f=await fixture('<section><h1 class="font-f2">Heading</h1></section>',undefined,[],["font_a","font_b"]);
    try{
      await f.refuse([{op:"fonts",itemIds:["font_a"]}],"no_effect");
      const r=await f.change([{op:"fonts",itemIds:["font_a"]},{op:"class",page:"index",stashId:f.id("h1"),remove:["font-f2"],add:["font-display"]}]);
      expect(r.html).toContain("font-display");
      expect(r.result.bindings.fonts!.faces.map(f=>f.family)).toEqual(["font_a"]);
    }finally{f.cleanup();}
    const g=await fixture('<section><h1>Heading</h1></section>');
    try{
      const ids=["font_1","font_2","font_3"];
      const sources:SiteFontSource[]=ids.map(id=>({itemId:id,family:id,files:Array.from({length:4},(_,i)=>{
        const file=join(g.root,`${id}-${i}.woff2`);writeFileSync(file,id+i);
        return {file,format:"woff2" as const,style:"normal" as const,variable:false,weight:100+i*100};
      })}));
      const defaultFile=join(g.root,"default.woff2");writeFileSync(defaultFile,"default");
      g.input.defaultFont={file:defaultFile,family:"Default"};
      g.input.fonts=sources;
      await expect(writeSiteChange({...g.input,ops:[{op:"fonts",itemIds:ids}]})).rejects.toThrow(/more than 12 font files/);
      expect(existsSync(g.input.outDir)).toBe(false);
      sources[2]!.files.pop();
      const r=await g.change([{op:"fonts",itemIds:ids}]);
      expect(r.result.bindings.fonts!.faces.length).toBe(12);
      expect(r.html).toBe(g.input.current[0]!.html);
    }finally{g.cleanup();}
  });
  it("does not resolve a media op later discarded with its element",async()=>{
    const f=await fixture('<section><h1>Heading</h1><img src="stash:img_a"></section>',undefined,["img_a"]);
    try{
      f.input.resolveMedia=()=>{throw new Error("discarded ref must never resolve");};
      const img=f.id("img");
      const r=await f.change([{op:"media",page:"index",stashId:img,src:"stash:missing"},{op:"remove_element",page:"index",stashId:img}]);
      expect(r.html).not.toContain("<img");
      expect(r.result.bindings.media).toEqual({});
    }finally{f.cleanup();}
  });
  it("recognizes arbitrary CSS color properties and does not treat var identifiers as colors",async()=>{
    const f=await fixture('<section><h1 class="[color:#ABCDEF]">Heading</h1><p class="bg-[linear-gradient(#123456,var(--token_#999999))]">Gradient</p><div class="[color:color-mix(in_srgb,#654321,white)]">Mixed</div></section>');
    try{
      // Review V2: a mapped hex the rewrite leaves behind refuses as bad_value (was no_effect), even in a var() name.
      await f.refuse([{op:"palette",recolor:[{from:"#999999",to:"#000000"}]}],"bad_value");
      await f.refuse([{op:"palette",recolor:[{from:"#654321",to:"#000000"}]}],"bad_value");
      const r=await f.change([{op:"palette",recolor:[{from:"#ABCDEF",to:"#AABBCC"},{from:"#123456",to:"#334455"}]}]);
      expect(r.html).toContain("[color:#AABBCC]");
      expect(r.html).toContain("linear-gradient(#334455,var(--token_#999999))");
    }finally{f.cleanup();}
  });
  it("refuses a theme change creating a competitor from a previously ineffective slot",async()=>{
    const f=await fixture('<section><h1 class="bg-white bg-p2">Heading</h1></section>',["#123456"]);
    try{await f.refuse([{op:"palette",colors:["#123456","#ABCDEF"]}],"class_conflict");}finally{f.cleanup();}
  });
  it.skipIf(!resolveChromium())("computed heading and body families follow new bound fonts while serif is unchanged",async()=>{
    const f=await fixture('<section><h1>Heading</h1><p class="font-sans">Body</p><span class="font-serif">Serif</span></section>');
    const face=join(import.meta.dirname,"../../../apps/web/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2");
    expect(existsSync(face)).toBe(true);
    f.input.fonts=["Display New","Body New"].map((family,i)=>({itemId:"font_"+i,family,files:[{file:face,format:"woff2",style:"normal",variable:true}]}));
    const executablePath=resolveChromium();
    expect(executablePath).toBeTruthy();
    const {chromium}=await import("playwright-core");
    const browser=await chromium.launch({executablePath:executablePath!,headless:true,chromiumSandbox:true,env:chromiumEnv()});
    try{
      const r=await f.change([{op:"fonts",itemIds:["font_0","font_1"]}]);
      expect(r.html).toBe(f.input.current[0]!.html);
      const tab=await browser.newPage();
      const families=async(dir:string)=>{
        await tab.goto("file://"+join(dir,"index.html"));
        return await tab.evaluate(`(async()=>{await document.fonts.ready;return ["h1","p","span"].map(tag=>getComputedStyle(document.querySelector(tag)).fontFamily)})()`) as string[];
      };
      const before=await families(join(f.root,"r1")),after=await families(f.input.outDir);
      console.log("computed font-family before/after",{before,after});
      expect(after[0]).toContain('"Display New"');expect(after[1]).toContain('"Body New"');
      expect(after[0]).not.toBe(before[0]);expect(after[1]).not.toBe(before[1]);expect(after[2]).toBe(before[2]);
    }finally{await browser.close();f.cleanup();}
  },20000);
  it("a smaller replacement font bundle is not preflighted against the removed byte size",async()=>{
    const f=await fixture('<section><h1>Heading</h1></section>',undefined,[],["font_old"]);
    try{
      const old=f.input.bindings!.fonts!.faces[0]!;
      writeFileSync(join(f.input.mediaDir,old.src.slice(6)),Buffer.alloc(50000));
      const fresh=f.font("font_new");writeFileSync(fresh.files[0]!.file,"new");
      f.input.fonts=[fresh];f.input.maxBytes=12000;
      const r=await f.change([{op:"fonts",itemIds:["font_new"]}]);
      expect(r.result.bytes).toBeLessThan(12000);
    }finally{f.cleanup();}
  });
  it("ambiguous attributes refuse; real byte length, not character count, applies the site cap",async()=>{
    const f=await fixture('<section><h1 class="text-5xl" class="text-9xl">Heading</h1></section>');
    try{await f.refuse([{op:"class",page:"index",stashId:f.id("h1"),add:["p-4"]}],"ambiguous");}finally{f.cleanup();}
    const g=await fixture('<section><h1>Heading</h1><p>'+"é".repeat(6000)+'</p></section>');
    try{
      g.input.maxBytes=10000;
      await expect(writeSiteChange({...g.input,ops:[{op:"class",page:"index",stashId:g.id("h1"),add:["p-4"]}]})).rejects.toThrow(/byte limit/);
      expect(existsSync(g.input.outDir)).toBe(false);
    }finally{g.cleanup();}
  });
  it("font slot additions use the final resolved font bundle in either op order",async()=>{
    for(const reverse of [false,true]){
      const f=await fixture('<section><h1>Heading</h1></section>',undefined,[],["font_a"]);
      try{
        const font=f.font("font_b");writeFileSync(font.files[0]!.file,"new");
        f.input.fonts=[font];
        const ops:SiteWriteOp[]=[{op:"class",page:"index",stashId:f.id("h1"),add:["font-f2"]},{op:"fonts",itemIds:["font_a","font_b"]}];
        const r=await f.change(reverse?ops.reverse():ops);
        expect(r.css).toContain("--font-f2");
      }finally{f.cleanup();}
    }
  });
  it("duplicate theme ops collide at the second index and ambiguous retained font ownership refuses",async()=>{
    const f=await fixture('<section><h1 class="bg-p1">Heading</h1></section>',undefined,[],["font_a","font_b"]);
    try{
      await f.refuse([{op:"palette",colors:["#ABCDEF"]},{op:"palette",colors:["#123456"]}],"collision",1);
      await f.refuse([{op:"fonts",itemIds:["font_b"]},{op:"fonts",itemIds:["font_a"]}],"collision",1);
      f.input.bindings!.fonts!.itemIds.reverse();
      await f.refuse([{op:"fonts",itemIds:["font_b"]}],"needs_rebuild");
    }finally{f.cleanup();}
  });
  it("does not guess a missing retained face when its descriptor overlaps a healthy face",async()=>{
    const f=await fixture('<section><h1>Heading</h1></section>',undefined,[],["font_a"]);
    try{
      const faces=f.input.bindings!.fonts!.faces;
      faces.push({...faces[0]!,src:"media/f-missing.woff2"});
      const fresh=f.font("font_b");writeFileSync(fresh.files[0]!.file,"new");
      f.input.fonts=[f.font("font_a"),fresh];
      await f.refuse([{op:"fonts",itemIds:["font_a","font_b"]}],"needs_rebuild");
    }finally{f.cleanup();}
  });
  const acceptPairs = [
    // W1 and the verify controls: independent channels, independent properties.
    ["-translate-x-1/2", "-translate-y-1/2"],
    ["scale-x-110", "scale-y-110"],
    ["tabular-nums", "slashed-zero"],
    ["touch-pan-x", "touch-pan-y"],
    ["border-spacing-x-2", "border-spacing-y-2"],
    ["ordinal", "tabular-nums"],
    ["touch-pan-x", "touch-pinch-zoom"],
    ["backdrop-blur-sm", "backdrop-grayscale"],
    ["rotate-x-12", "rotate-y-12"],
    ["skew-x-3", "skew-y-3"],
    ["ring-2", "shadow-lg"],
    ["ring-2", "ring-red-500"],
    ["shadow-lg", "inset-shadow-sm"],
    ["ring-2", "inset-ring-2"],
    ["from-red-500", "via-blue-500"],
    ["from-red-500", "to-blue-500"],
    ["blur-sm", "grayscale"],
    ["drop-shadow-lg", "blur-sm"],
    ["divide-x-2", "divide-y-2"],
    ["divide-x-2", "divide-x-reverse"],
    ["space-x-4", "space-y-4"],
    ["mx-4", "my-2"],
    ["rounded-lg", "rounded-t-none"],
    ["text-lg", "text-red-500"],
    // B: reversal factors are intentionally overridden, not competing channels.
    ["space-x-4", "space-x-reverse"],
    ["space-y-4", "space-y-reverse"],
    ["divide-x", "divide-x-reverse"],
    ["divide-y", "divide-y-reverse"],
    // D: style and width are independent.
    ["border-2", "border-dashed"],
    ["outline-2", "outline-dashed"],
    ["ring-2", "ring-inset"],
    ["border-2", "border-solid"],
  ];
  const refusePairs = [
    // A: direct setters override a shared property, even when the other utility is a channel.
    ["normal-nums", "tabular-nums"],
    ["normal-nums", "ordinal"],
    ["translate-none", "translate-x-4"],
    ["[translate:10px]", "translate-x-4"],
    ["scale-none", "scale-x-90"],
    ["scale-110", "scale-z-90"],
    ["touch-auto", "touch-pan-x"],
    ["touch-none", "touch-pan-y"],
    ["touch-manipulation", "touch-pinch-zoom"],
    ["translate-x-4", "translate-none"],
    // C: the same direct-vs-channel conflict.
    ["transform-none", "rotate-x-12"],
    ["transform-none", "skew-x-3"],
    ["blur-sm", "filter-none"],
    ["bg-linear-to-r", "bg-none"],
    // D and W1: real competing values remain conflicts.
    ["border-dashed", "border-dotted"],
    ["border-2", "border-4"],
    ["-translate-x-1/2", "-translate-x-1/3"],
    ["translate-x-1/2", "translate-x-full"],
    ["-translate-x-1/2", "translate-x-1/2"],
    ["translate-x-4", "translate-x-[10px]"],
    ["scale-x-110", "scale-x-125"],
    ["scale-110", "scale-x-90"],
    ["scale-110", "scale-y-125"],
    ["translate-1/2", "translate-y-1/3"],
    ["rotate-3", "rotate-6"],
    ["skew-3", "skew-x-6"],
    ["tabular-nums", "proportional-nums"],
    ["lining-nums", "oldstyle-nums"],
    ["diagonal-fractions", "stacked-fractions"],
    ["touch-pan-x", "touch-pan-left"],
    ["border-spacing-x-2", "border-spacing-x-4"],
    ["border-spacing-2", "border-spacing-x-4"],
    ["border-spacing-2", "border-spacing-y-4"],
    ["ring-2", "ring-4"],
    ["shadow-lg", "shadow-none"],
    ["bg-linear-to-r", "bg-radial"],
    ["from-red-500", "from-blue-500"],
    ["blur-sm", "blur-lg"],
    ["backdrop-blur-sm", "backdrop-blur-lg"],
    ["divide-x-2", "divide-x-4"],
    ["space-x-4", "space-x-8"],
    ["font-bold", "font-semibold"],
    ["translate-x-1", "translate-x-2"],
  ];
  const pairCases: ["accept" | "refuse", string, string][] = [
    ...acceptPairs.flatMap(([a,b]) => ["","md:"].map(prefix => ["accept",prefix+a,prefix+b] as ["accept",string,string])),
    ...refusePairs.flatMap(([a,b]) => ["","md:"].map(prefix => ["refuse",prefix+a,prefix+b] as ["refuse",string,string])),
    ["accept","md:translate-x-1","translate-x-2"],
    ["refuse","hover:scale-110","hover:scale-x-90"],
  ];
  it.each(pairCases)("conflict table: %s %s + %s", async (expected, have, add) => {
    const f = await fixture(`<section><div class="${have}">Target</div></section>`);
    try {
      const op:SiteWriteOp = {op:"class",page:"index",stashId:f.id("div"),add:[add]};
      if (expected === "refuse") await f.refuse([op],"class_conflict");
      else {
        const r=await f.change([op]);
        expect(r.html).toContain(`class="${have} ${add}"`);
      }
    } finally {f.cleanup();}
  });
  it("inserts an href without changing an unquoted title that ends in slash", async () => {
    const f=await fixture('<section><a title=hi/>Top</a></section>');
    try {
      const r=await f.change([{op:"attr",page:"index",stashId:f.id("a"),name:"href",value:"#top"}]);
      expect(r.html).toContain('title="hi/" href="#top">Top</a>');
      expect(r.result.spec.pages[0]!.sections[0]!.html).toContain('<a title=hi/ href="#top">');
    }finally{f.cleanup();}
  });
  it("inserts a class after an unquoted slash value and before a real self-close slash", async () => {
    const f=await fixture('<section><h2 title=hi/>Heading</h2><img src="stash:img_a"/></section>',undefined,["img_a"]);
    try{
      const r=await f.change([
        {op:"class",page:"index",stashId:f.id("h2"),add:["p-4"]},
        {op:"class",page:"index",stashId:f.id("img"),add:["w-full"]},
      ]);
      expect(r.html).toContain('title="hi/" class="p-4">Heading</h2>');
      expect(r.result.spec.pages[0]!.sections[0]!.html).toContain('<img src="stash:img_a" class="w-full"/>');
    }finally{f.cleanup();}
  });
  it.each([
    "data:image/png;base64,AA==",
    "javascript:alert(1)",
    "/etc/passwd",
    "../x.png",
    "//example.com/image.png",
  ])("refuses non-stash media source %s before resolving", async src => {
    const f=await fixture('<section><img src="stash:img_a"></section>',undefined,["img_a"]);
    try {
      const resolver=vi.fn(f.input.resolveMedia);
      f.input.resolveMedia=resolver;
      await f.refuse([{op:"media",page:"index",stashId:f.id("img"),src}],"bad_value");
      expect(resolver).not.toHaveBeenCalled();
    }finally{f.cleanup();}
  });
  // Review B3: a matched colour inside a shadow fallback refuses the whole recolor at its index, never a partial rewrite.
  it("refuses a recolor whose colour also sits in a shadow fallback on a matched element",async()=>{
    const f=await fixture('<section><p class="bg-[#ABCDEF] shadow-[0_8px_30px_#ABCDEF]">Hi</p></section>');
    try{await f.refuse([{op:"text",page:"index",stashId:f.id("p"),text:"Hey"},{op:"palette",recolor:[{from:"#ABCDEF",to:"#112233"}]}],"bad_value",1);}finally{f.cleanup();}
  });
  it("refuses a shadow-only recolor as bad_value, not no_effect",async()=>{
    const f=await fixture('<section><p class="shadow-[0_8px_30px_#ABCDEF]">Hi</p></section>');
    try{await f.refuse([{op:"palette",recolor:[{from:"#ABCDEF",to:"#112233"}]}],"bad_value");}finally{f.cleanup();}
  });
  // Review V2: one generic guard. A mapped colour any token still holds as a hex literal after the rewrite refuses the call.
  it.each([
    ["bg-[#ABCDEF] drop-shadow-[0_8px_30px_#ABCDEF]", "#ABCDEF"],
    ["text-shadow-[0_8px_30px_#ABCDEF]", "#ABCDEF"],
    ["[box-shadow:0_8px_30px_#ABCDEF]", "#ABCDEF"],
    ["[text-shadow:0_8px_30px_#ABCDEF]", "#ABCDEF"],
    ["drop-shadow-[#ABCDEF]", "#ABCDEF"],
    ["text-shadow-[#ABCDEF]", "#ABCDEF"],
    // 3-, 4-, 6- and 8-digit forms of the same colour, any case.
    ["bg-[#AABBCC] drop-shadow-[0_8px_30px_#abc]", "#AABBCC"],
    ["bg-[#AABBCC] [text-shadow:0_1px_#abcf]", "#AABBCC"],
    ["bg-[#abc] [text-shadow:0_1px_#aabbccff]", "#AABBCC"],
    ["bg-[#ABCDEF] drop-shadow-[0_8px_30px_#AbCdEf80]", "#ABCDEF"],
  ])("V2: refuses a recolor whose colour stays in %s, before anything is written",async(cls,from)=>{
    const f=await fixture(`<section><p class="${cls}">Hi</p></section>`);
    try{await f.refuse([{op:"text",page:"index",stashId:f.id("p"),text:"Hey"},{op:"palette",recolor:[{from,to:"#445566"}]}],"bad_value",1);}finally{f.cleanup();}
  });
  it("V2: a swap and a mixed gradient mapping only its safe colour still succeed",async()=>{
    const f=await fixture('<section><h1 class="text-[#123456] bg-[#ABCDEF]">A</h1><p class="bg-[linear-gradient(#AABBCC,color-mix(in_srgb,#DDEEFF,white))]">B</p></section>');
    try{
      const r=await f.change([{op:"palette",recolor:[{from:"#123456",to:"#ABCDEF"},{from:"#ABCDEF",to:"#123456"},{from:"#AABBCC",to:"#100000"}]}]);
      expect(r.html).toContain('class="text-[#ABCDEF] bg-[#123456]">A');
      expect(r.html).toContain("linear-gradient(#100000,color-mix(in_srgb,#DDEEFF,white))");
    }finally{f.cleanup();}
  });
  // Review W2-W4: each claim the agent text makes, pinned to the engine.
  it("text claims: max-sm: beside the base size is accepted; an unchanged palette with an effective recolor is accepted, alone it is no_effect",async()=>{
    const f=await fixture('<section><h1 class="text-5xl md:text-7xl text-[#ABCDEF] bg-p1">Hello</h1></section>',["#111111"]);
    try{
      await f.refuse([{op:"palette",colors:["#111111"]}],"no_effect");
      const r=await f.change([{op:"class",page:"index",stashId:f.id("h1"),add:["max-sm:text-4xl"]},{op:"palette",colors:["#111111"],recolor:[{from:"#ABCDEF",to:"#112233"}]}]);
      expect(r.html).toContain('class="text-5xl md:text-7xl text-[#112233] bg-p1 max-sm:text-4xl"');
    }finally{f.cleanup();}
  });
  it("text claims: a recolor that would collapse two classes is accepted when a class op fixes that element in the same call",async()=>{
    const f=await fixture('<section><div class="text-[#111111] text-[#222222]">C</div></section>');
    try{
      await f.refuse([{op:"palette",recolor:[{from:"#111111",to:"#222222"}]}],"class_conflict");
      const r=await f.change([{op:"class",page:"index",stashId:f.id("div"),remove:["text-[#222222]"]},{op:"palette",recolor:[{from:"#111111",to:"#222222"}]}]);
      expect(r.html).toContain('class="text-[#222222]">C');
    }finally{f.cleanup();}
  });
});
