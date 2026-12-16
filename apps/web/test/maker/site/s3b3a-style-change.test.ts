// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { SiteChangeRequestSchema, targetedChangesSinceBuild, type SiteSpec, type SiteWriteOp } from "@stash/schema";

const lib=vi.hoisted(()=>({images:{} as Record<string,string>,fonts:{} as Record<string,string>,mediaReads:[] as {id:string;part:string|null;strict:boolean}[],fontReads:[] as string[][]}));
vi.mock("@/maker/site/resolve",async orig=>({
  ...await orig<object>(),
  resolveSiteMedia:(ref:{itemId:string;part:string|null},_find:unknown,_store:unknown,_slot:string,strict=false)=>{
    lib.mediaReads.push({id:ref.itemId,part:ref.part,strict});
    const file=lib.images[ref.itemId];
    return file ? {file,bytes:readFileSync(file).length} : null;
  },
  resolveSiteFonts:(ids:readonly string[])=>{
    lib.fontReads.push([...ids]);
    return {fonts:ids.flatMap(id=>lib.fonts[id]?[{itemId:id,family:id,files:[{file:lib.fonts[id],format:"woff2",style:"normal",variable:true}]}]:[]),warnings:[]};
  },
}));
const dir=tempStore("s3b3a-change");
mkdirSync(join(dir,"library"));
writeFileSync(join(dir,"library/library.json"),JSON.stringify({version:1,generated:"2026-12-09",boards:[],items:[]}));
process.env.STASH_DATA_HOME=join(dir,"library");
for(let i=1;i<=61;i++){
  const id="img_"+i,file=join(dir,id+".png");
  lib.images[id]=file;writeFileSync(file,"image "+i);
}
for(const id of ["font_a","font_b","font_c"]){
  const file=join(dir,id+".woff2");
  lib.fonts[id]=file;writeFileSync(file,id);
}
const {getStore,MakeStore,makePath,commitMakeVersion}=await import("@stash/data");
const {buildSiteRev,changeSiteRev,restoreSiteRev,siteState}=await import("@/maker/site/service");
const {buildSite,findByStashId}=await import("@stash/maker/site");
const {siteTailwindDir}=await import("@/maker/site/paths");
const {agentGlobals}=await import("@/agent-server/state");
const route=await import("@/app/api/makes/[makeId]/site/change/route");

const scope=fixtureScope("c_style"),store=getStore(scope);
let n=0;
const SPEC:SiteSpec={title:"Studio",lang:"en",mode:"static",palette:["#111111","#222222"],fontItemIds:[],pages:[{path:"index",title:"Home",sections:[
  {key:"hero",name:"Hero",html:'<section class="bg-p1"><h1 class="text-5xl md:text-7xl text-[#123456]">Heading</h1><p>Copy</p><img src="stash:img_1" alt="Original alt"></section>'},
  {key:"other",name:"Other",html:'<section><p>Keep me</p><img src="stash:img_3" alt="Other alt"><blockquote>Remove quote</blockquote></section>'},
]}]};
const noDefault={defaultFontFile:null};
async function built(spec=SPEC,withDefault=false){
  const id=new MakeStore(store).ensure({canvasId:"c_style",frameId:"f_style_"+ ++n,makeType:"site",title:"Studio"}).id;
  await buildSiteRev(scope,id,spec,{expectRev:0,deps:{...(withDefault?{}:noDefault),authorized:[...spec.fontItemIds,...Object.keys(lib.images),"missing"]}});
  lib.mediaReads.length=0;lib.fontReads.length=0;
  return id;
}
const site=(id:string)=>makePath(id,"site").abs;
const file=(id:string,rev:number,name:string)=>readFileSync(join(site(id),"r"+rev,name),"utf8");
const prov=(id:string,rev:number)=>JSON.parse(file(id,rev,"provenance.json"));
const stashId=(id:string,rev:number,tag:string,nth=0)=>[...file(id,rev,"index.html").matchAll(new RegExp(`<${tag}[^>]*data-stash-id="([^"]+)"`,"g"))][nth]![1]!;
function snapshot(id:string){
  const walk=(d:string):unknown=>readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).map(e=>[e.name,e.isDirectory()?walk(join(d,e.name)):readFileSync(join(d,e.name)).toString("base64")]);
  const make=new MakeStore(store).get(id)!;
  expect(make.spec).toEqual(prov(id,make.rev).spec);
  return {make,versions:siteState(id,store).versions,files:walk(site(id))};
}
async function fullRender(id:string,rev:number){
  const p=prov(id,rev);
  expect(new MakeStore(store).get(id)!.spec).toEqual(p.spec);
  const out=mkdtempSync(join(tmpdir(),"s3b3a-full-"));
  try{
    await buildSite({spec:p.spec,bindings:p.bindings,mediaDir:join(site(id),"media"),outDir:out,fonts:[],resolveMedia:()=>{throw new Error("unexpected unbound media");},defaultFont:null,tailwindDir:siteTailwindDir()});
    const norm=(x:string)=>{
      const ids=new Map<string,string>();
      return x.replace(/data-stash-id="([^"]+)"/g,(_m,v:string)=>`data-stash-id="${ids.get(v) ?? (ids.set(v,`n${ids.size}`),ids.get(v))}"`);
    };
    const pages = readdirSync(join(site(id),"r"+rev)).filter(f=>f.endsWith(".html")).sort();
    expect(readdirSync(out).filter(f=>f.endsWith(".html")).sort()).toEqual(pages);
    for (const page of pages) expect(norm(readFileSync(join(out,page),"utf8"))).toBe(norm(file(id,rev,page)));
    expect(readFileSync(join(out,"styles.css"),"utf8")).toBe(file(id,rev,"styles.css"));
  }finally{rmSync(out,{recursive:true,force:true});}
}
const origin="http://127.0.0.1:5712";
async function post(id:string,raw:unknown,run?:string){
  const res=await route.POST(new Request(origin+"/api/makes/"+id+"/site/change",{method:"POST",headers:{host:"127.0.0.1:5712","content-type":"application/json",...(run?{"x-stash-agent-run":run}:{})},body:JSON.stringify(raw)}),{params:Promise.resolve({makeId:id})});
  return {status:res.status,body:await res.json()};
}
const run="r_"+"e8".repeat(16);
const live=(sources:string[])=>agentGlobals().runs.set(run,{runId:run,scope:"canvas:c_style",agentName:"a",conversationId:"c",storeScope:scope,allowGeneration:false,maxGenerations:0,generations:0,sourceItemIds:new Set(sources),push:()=>undefined});
async function rejectRoute(id:string,raw:unknown,status:number,extra:Record<string,unknown>,runId?:string){
  const before=snapshot(id);
  const res=await post(id,raw,runId);
  expect(res.status).toBe(status);
  expect(res.body).toMatchObject(extra);
  expect(snapshot(id)).toEqual(before);
}
const cls=(id:string,add:string[],remove?:string[],rev=1):SiteWriteOp=>({op:"class",page:"index",stashId:stashId(id,rev,"h1"),add,remove});
const img=(id:string,src:string,nth=0,rev=1):SiteWriteOp=>({op:"media",page:"index",stashId:stashId(id,rev,"img",nth),src});

describe("S3b-3a service and route",()=>{
  it("one mixed batch makes one edit rev with exact bindings, full render and earlier unrelated edits",async()=>{
    const id=await built();
    const other=stashId(id,1,"p",1),otherImg=stashId(id,1,"img",1);
    const earlier=await changeSiteRev(scope,id,{expectRev:1,ops:[
      {op:"text",page:"index",stashId:other,text:"Earlier edit"},
      {op:"attr",page:"index",stashId:otherImg,name:"alt",value:"Earlier alt"},
      {op:"remove_element",page:"index",stashId:stashId(id,1,"blockquote")},
    ]},noDefault);
    expect(earlier.version.rev).toBe(2);
    await fullRender(id,2);
    const ops:SiteWriteOp[]=[{op:"text",page:"index",stashId:stashId(id,2,"p"),text:"Changed copy"},cls(id,["text-6xl","md:text-8xl"],["text-5xl","md:text-7xl"],2),{op:"palette",colors:["#ABCDEF"],recolor:[{from:"#123456",to:"#654321"}]},img(id,"stash:img_2#assets[0]",0,2)];
    live(["img_2"]);
    try{
      await rejectRoute(id,{expectRev:2,ops:[...ops.slice(0,3),img(id,"stash:missing",0,2)]},403,{code:"source_not_found",opIndex:null},run);
      expect(lib.mediaReads).toEqual([]);
      // A late resolver refusal (authorized but missing) and late class conflict both leave every file and row unchanged.
      live(["missing","img_2"]);
      await rejectRoute(id,{expectRev:2,ops:[...ops.slice(0,3),img(id,"stash:missing",0,2)]},400,{code:"bad_value",opIndex:3},run);
      await rejectRoute(id,{expectRev:2,ops:[ops[3],cls(id,["text-6xl"],undefined,2)]},422,{code:"class_conflict",opIndex:1},run);
      await rejectRoute(id,{expectRev:2,ops:[ops[3],{op:"palette",recolor:[{from:"#CCCCCC",to:"#FFFFFF"}]}]},422,{code:"no_effect",opIndex:1},run);
      const before=prov(id,2);
      const r=await post(id,{expectRev:2,ops},run);
      expect(r.status).toBe(200);
      expect(r.body.version).toMatchObject({rev:3,kind:"edit",note:"Changed text, class, palette, media"});
      expect(targetedChangesSinceBuild(siteState(id,store).versions,3)).toBe(2);
      await fullRender(id,3);
      expect(file(id,3,"index.html")).toContain(">Earlier edit<");
      expect(file(id,3,"index.html")).not.toContain("Remove quote");
      expect(file(id,3,"index.html")).toContain('alt="Earlier alt"');
      expect(file(id,3,"index.html")).toContain('alt="Original alt"');
      const p=prov(id,3);
      const newName=p.bindings.media["img_2#assets[0]@image"];
      expect(p.bindings.media["img_1#@image"]).toBeUndefined();
      expect(p.bindings.media["img_3#@image"]).toBe(before.bindings.media["img_3#@image"]);
      expect(readFileSync(join(site(id),"media",newName),"utf8")).toBe("image 2");
      expect(p.madeFrom).toContainEqual({itemId:"img_2",part:"assets[0]",role:"media"});
      expect(lib.mediaReads).toContainEqual({id:"img_2",part:"assets[0]",strict:true});
      const changedImg=findByStashId(file(id,3,"index.html"),stashId(id,2,"img"))!;
      expect(changedImg.attrs.find(a=>a.name==="src")?.value).toBe("media/"+newName);
      // Build again (and then restore): pinned resources must not be re-resolved.
      lib.mediaReads.length=0;
      await buildSiteRev(scope,id,p.spec,{expectRev:3,deps:noDefault});
      await fullRender(id,4);
      expect(file(id,4,"styles.css")).toBe(file(id,3,"styles.css"));
      expect(lib.mediaReads).toEqual([]);
      await restoreSiteRev(scope,id,{rev:4,restoreRev:2},noDefault);
      await fullRender(id,5);
      expect(prov(id,5).bindings).toEqual(before.bindings);
    }finally{agentGlobals().runs.delete(run);}
  });
  it("font-only and reordering writes keep pinned faces, and authorize only fresh sources",async()=>{
    const id=await built({...SPEC,fontItemIds:["font_a","font_b"]},true);
    const before=prov(id,1),beforePage=file(id,1,"index.html");
    await rejectRoute(id,{expectRev:1,ops:[{op:"fonts",itemIds:["font_a","font_b"]}]},422,{code:"no_effect",opIndex:0});
    live([]);
    try{
      await rejectRoute(id,{expectRev:1,ops:[{op:"fonts",itemIds:["font_b","font_c"]}]},403,{code:"source_not_found",opIndex:null},run);
      const snap=snapshot(id);
      await expect(changeSiteRev(scope,id,{expectRev:1,ops:[{op:"fonts",itemIds:["font_b","font_c"]}]},{...noDefault,authorized:[]})).rejects.toMatchObject({status:403,extra:{code:"needs_authorization"}});
      expect(snapshot(id)).toEqual(snap);
      expect(lib.fontReads).toEqual([]);
      const reorder=await post(id,{expectRev:1,ops:[{op:"fonts",itemIds:["font_b","font_a"]}]},run);
      expect(reorder.status).toBe(200);
      expect(lib.fontReads).toEqual([]);
      await fullRender(id,2);
      expect(file(id,2,"index.html")).toBe(beforePage);
      live(["font_c","img_2"]);
      await rejectRoute(id,{expectRev:2,ops:[{op:"fonts",itemIds:["img_2"]}]},400,{code:"bad_value",opIndex:0},run);
      lib.fontReads.length=0;
      writeFileSync(lib.fonts.font_b!,"changed source");
      const r=await post(id,{expectRev:2,ops:[{op:"fonts",itemIds:["font_b","font_c"]}]},run);
      expect(r.status).toBe(200);expect(lib.fontReads).toEqual([["font_c"]]);
      await fullRender(id,3);
      expect(file(id,3,"index.html")).toBe(beforePage);
      const p=prov(id,3);
      expect(p.bindings.fonts.faces).toContainEqual(before.bindings.fonts.faces.find((f:{family:string})=>f.family==="font_b"));
      expect(p.bindings.fonts.itemIds).toEqual(["font_b","font_c"]);
      const defaultFace=before.bindings.fonts.faces.find((f:{family:string})=>f.family===before.bindings.fonts.defaultFamily);
      expect(defaultFace).toBeTruthy();
      expect(p.bindings.fonts.faces).toContainEqual(defaultFace);
      expect(p.madeFrom).toContainEqual({itemId:"font_c",part:null,role:"font"});
      await buildSiteRev(scope,id,p.spec,{expectRev:3,deps:noDefault});
      expect(file(id,4,"styles.css")).toBe(file(id,3,"styles.css"));
      await fullRender(id,4);
      await restoreSiteRev(scope,id,{rev:4,restoreRev:1},noDefault);
      expect(file(id,5,"styles.css")).toBe(file(id,1,"styles.css"));
      await fullRender(id,5);
    }finally{agentGlobals().runs.delete(run);}
  });
  it("stale, invalid schemas and an ended run leave all bytes and bindings unchanged",async()=>{
    const id=await built();
    const ops:SiteWriteOp[]=[cls(id,["text-red-500"]),{op:"palette",colors:["#ABCDEF"]},{op:"fonts",itemIds:["font_a"]},img(id,"stash:img_2")];
    const r=await post(id,{expectRev:1,ops:[{op:"palette",colors:["#ABCDEF"]}]});
    expect(r.status).toBe(200);await fullRender(id,2);
    expect(file(id,1,"index.html")).toBe(file(id,2,"index.html"));
    for(const op of ops){
      await rejectRoute(id,{expectRev:1,ops:[op]},409,{rev:2,opIndex:null});
      await rejectRoute(id,{expectRev:2,ops:[op]},403,{opIndex:null},run);
    }
    for(const op of [
      {...ops[0],add:Array(17).fill("p-4")},
      {op:"palette",colors:Array(13).fill("#111111")},
      {op:"palette",recolor:Array(25).fill({from:"#111111",to:"#222222"})},
      {op:"palette",colors:["#12345678"]},
      {op:"fonts",itemIds:["a","b","c","d"]},
      {...ops[3],extra:true},
    ]) await rejectRoute(id,{expectRev:2,ops:[op]},400,{opIndex:0});
    await rejectRoute(id,{expectRev:2,ops:Array(51).fill(ops[0])},400,{opIndex:null});
    // All 50 individual inserts fit the 40k-character limit but together exceed 1 MiB in UTF-8.
    await rejectRoute(id,{expectRev:2,ops:Array(50).fill({op:"insert",page:"index",position:{at:"end"},html:"<p>"+"é".repeat(11000)+"</p>"})},400,{opIndex:null});
    expect(SiteChangeRequestSchema.safeParse({expectRev:2,ops:[{op:"class",page:"index",stashId:"s1"}]}).success).toBe(false);
  });
  it("60 exact final image uses: a replacement of a repeated use refuses, last-use replacement succeeds",async()=>{
    const html='<section>'+Array.from({length:60},(_,i)=>`<img src="stash:img_${i+1}">`).join("")+'<img src="stash:img_1"></section>';
    const id=await built({...SPEC,pages:[{path:"index",title:"Home",sections:[{key:"hero",name:"Hero",html}]}]});
    await rejectRoute(id,{expectRev:1,ops:[img(id,"stash:img_61")]},422,{opIndex:null});
    const r=await post(id,{expectRev:1,ops:[img(id,"stash:img_61",59)]});
    expect(r.status).toBe(200);await fullRender(id,2);
    expect(Object.keys(prov(id,2).bindings.media)).toHaveLength(60);
    expect(prov(id,2).bindings.media["img_60#@image"]).toBeUndefined();
    expect(prov(id,2).bindings.media["img_1#@image"]).toBe(prov(id,1).bindings.media["img_1#@image"]);
  });
  it("oversized candidate class source refuses before rev or resolver",async()=>{
    const html='<section><h1>Heading</h1><p>'+"x".repeat(39940)+'</p></section>';
    const id=await built({...SPEC,pages:[{path:"index",title:"Home",sections:[{key:"hero",name:"Hero",html}]}]});
    await rejectRoute(id,{expectRev:1,ops:[cls(id,["text-[1234567890123456789012345678901234567890123456789012345678px]"])]},422,{code:"invalid_spec",opIndex:null});
    expect(lib.mediaReads).toEqual([]);
  });
  it("media pins exact image slots, rejects pinned null, stage posters and direct unauthorized fresh reads",async()=>{
    const html='<section><h1>Heading</h1><img src="stash:img_1"><img src="stash:img_2"><img src="stash:missing"><img src="stash:img_3" class="sc-stage__poster"></section>';
    const id=await built({...SPEC,pages:[{path:"index",title:"Home",sections:[{key:"hero",name:"Hero",html}]}]});
    const base=prov(id,1);
    expect(base.bindings.media["missing#@image"]).toBeNull();
    // The build resolves missing once; seed explicitly allowed source for the fixture.
    await rejectRoute(id,{expectRev:1,ops:[img(id,"stash:missing")]},400,{code:"bad_value",opIndex:0});
    await rejectRoute(id,{expectRev:1,ops:[img(id,"stash:img_2",2)]},400,{code:"bad_value",opIndex:0});
    await rejectRoute(id,{expectRev:1,ops:[img(id,"stash:img_4"),img(id,"stash:img_5")]},422,{code:"collision",opIndex:1});
    const snap=snapshot(id);
    await expect(changeSiteRev(scope,id,{expectRev:1,ops:[img(id,"stash:img_4")]},{...noDefault,authorized:[]})).rejects.toMatchObject({status:403,extra:{code:"needs_authorization"}});
    expect(snapshot(id)).toEqual(snap);expect(lib.mediaReads).toEqual([]);
    const r=await post(id,{expectRev:1,ops:[img(id,"stash:img_2")]});
    expect(r.status).toBe(200);expect(lib.mediaReads).toEqual([]);await fullRender(id,2);
    expect(prov(id,2).bindings.media["img_2#@image"]).toBe(base.bindings.media["img_2#@image"]);
    expect(prov(id,2).bindings.media["img_1#@image"]).toBeUndefined();
  });

  it("a keyed liftable older rev keeps hand edits, while an unkeyed or unverifiable legacy rev refuses",async()=>{
    async function legacy(name:string){
      const root=join(import.meta.dirname,"fixtures/s3b1-legacy",name);
      const fixture=JSON.parse(readFileSync(join(root,"make.json"),"utf8"));
      const versions=JSON.parse(readFileSync(join(root,"versions.json"),"utf8")) as {rev:number;kind:string;json:unknown}[];
      const id=new MakeStore(store).ensure({canvasId:"c_style",frameId:"f_style_"+ ++n,makeType:"site",title:"Legacy"}).id;
      versions.forEach((v,i)=>commitMakeVersion(store,{makeId:id,expectRev:v.rev-1,kind:v.kind,json:()=>v.json,patch:{spec:i===versions.length-1?fixture.spec:(fixture.specs[i]??fixture.spec),madeFrom:fixture.madeFrom}}));
      cpSync(join(root,"site"),site(id),{recursive:true});
      return {id,rev:fixture.rev as number};
    }
    const a=await legacy("old-edit");
    const r=await changeSiteRev(scope,a.id,{expectRev:a.rev,ops:[cls(a.id,["text-6xl"],["text-5xl"],a.rev)]},noDefault);
    expect(r.version.rev).toBe(a.rev+1);
    expect(file(a.id,r.version.rev,"index.html")).toContain('class="text-6xl">Hello edited');
    await fullRender(a.id,r.version.rev);
    for(const name of ["old-canvas","old-restore-no-spec"]){
      const b=await legacy(name);
      const before=new MakeStore(store).get(b.id);
      const old=await post(b.id,{expectRev:b.rev,ops:[{op:"palette",colors:["#ABCDEF"]}]});
      expect(old.status).toBe(409);expect(old.body.code).toBe("needs_rebuild");
      expect(new MakeStore(store).get(b.id)).toEqual(before);
      expect(existsSync(join(site(b.id),"r"+(b.rev+1)))).toBe(false);
    }
  });
  it("class-only write keeps exact fonts, media, attribution and unrelated fragment bytes without fresh reads",async()=>{
    const id=await built({...SPEC,fontItemIds:["font_a","font_b"]},true);
    const before=prov(id,1),other=stashId(id,1,"img",1);
    const otherTag=file(id,1,"index.html").match(new RegExp(`<img[^>]*data-stash-id="${other}"[^>]*>`))![0];
    const r=await post(id,{expectRev:1,ops:[cls(id,["text-6xl","md:text-8xl"],["text-5xl","md:text-7xl"])]});
    expect(r.status).toBe(200);await fullRender(id,2);
    expect(prov(id,2).bindings).toEqual(before.bindings);
    expect(prov(id,2).madeFrom).toEqual(before.madeFrom);
    expect(file(id,2,"index.html")).toContain(otherTag);
    expect(lib.fontReads).toEqual([]);expect(lib.mediaReads).toEqual([]);
    expect(file(id,1,"styles.css")).not.toBe(file(id,2,"styles.css"));
  });
  it("a recolor expansion beyond the section character limit refuses atomically",async()=>{
    const left='<section><h1 class="bg-[#fff]">Heading</h1><p>',right='</p></section>';
    const html=left+"x".repeat(39998-left.length-right.length)+right;
    const id=await built({...SPEC,pages:[{path:"index",title:"Home",sections:[{key:"hero",name:"Hero",html}]}]});
    await rejectRoute(id,{expectRev:1,ops:[{op:"palette",recolor:[{from:"#FFFFFF",to:"#AABBCC"}]}]},422,{code:"invalid_spec",opIndex:null});
  });
});
