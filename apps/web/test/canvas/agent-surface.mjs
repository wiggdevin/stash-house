// From the repo root in the isolated surface environment, web and sync already running.
// Only the chat stream is synthetic. Estimates, generation, sync and key status use the real app.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
if (process.env.STASH_GEN_PROVIDER !== "mock" || process.env.STASH_WEB_PORT !== "5570" || process.env.STASH_SYNC_PORT !== "5571")
  throw Error("Run only in the isolated mock surface lab.");
const dir = resolve(".tmp/surface-shots");
mkdirSync(dir, {recursive:true});
const browser = (...args) => execFileSync("agent-browser", ["--session","lab-surface-m", ...args], {encoding:"utf8"}).trim();
const run = source => browser("eval", source);
const wait = condition => browser("wait", "--fn", condition);
const pass = label => console.log("PASS",label);
const check = (source,label) => {
  try {
    if (run(source) !== "true") throw Error(label);
  } catch (e) {
    console.error("FAIL",label,e.message);
    process.exitCode = 1;
    return;
  }
  pass(label);
};
const shots = stage => {
  for (const width of [390,1440]) {
    browser("set","viewport",String(width),width===390?"844":"900");
    browser("wait","700");
    browser("screenshot",resolve(dir,stage+"-"+width+".png"));
  }
};
try {
  browser("open","http://127.0.0.1:5570/");
  browser("wait","1000");
  console.log("W81 generic grid actions",run(`["Add to favourites","Place on canvas","Save"].map(label=>[label,document.querySelectorAll('button[aria-label="'+label+'"]').length])`));
  browser("open","http://127.0.0.1:5570/canvas");
  browser("set","viewport","1440","900");
  browser("wait","800");
  browser("fill",'[aria-label="Canvas title"]',"Surface check");
  shots("create");
  browser("click","button[type=submit]");
  wait('window.stash?.canvas && location.pathname === "/canvas/"+stash.canvas.canvasId() && document.querySelector("[data-testid=canvas-host]").dataset.status==="synced"');
  pass("Create canvas opens the new canvas");
  shots("chat");
  check(`["help","report",...Object.keys(stash.canvas).map(k=>"canvas."+k)].every(k=>stash.help()[k]?.signature.startsWith(k+"(")&&stash.help()[k].use)`,"help lists every method with a signature");
  check(`(async()=>{
    const rows=(await (await fetch("/api/items?limit=2")).json()).items;
    for(const [index,row] of rows.entries()) await stash.canvas.place(row.id,{x:index*350-175,y:0});
    return rows.length===2 && stash.canvas.nodes().length===2;
  })()`,"place loads items unseen by the tray");
  check(`(()=>{try{stash.canvas.move("x",{dx:1})}catch(e){return e.message.includes("move(ids[], dx, dy)")}return false})()`,"invalid move gives its signature");
  check(`(()=>{
    const c=window.handle=stash.canvas, id=c.nodes()[0].id;
    const result=c.move([id,"missing"],5,7);
    c.move([id],-5,-7);
    return result?.changed[0]===id && result.missing[0]==="missing" && !c.remove(["missing"]).changed.length;
  })()`,"3 writes report changed and missing ids");
  check(`(()=>{try{stash.canvas.setReference("x",{referenceRole:"bad"})}catch(e){return e.message.includes("layout")}return false})()`,"bad role lists acceptable values");
  browser("click","[data-testid=canvas-rail-assets]");
  browser("wait","400");
  browser("click","[data-testid=canvas-rail-assets]");
  browser("wait","400");
  check('handle.nodes().length===2 && handle===stash.canvas',"5 handle survives Assets");
  run(`(async()=>{
    const video=(await (await fetch("/api/items?kind=video&limit=1")).json()).items[0];
    window.v=await stash.canvas.place(video.id,undefined,{display:"sheet"});
  })()`);
  check('stash.canvas.nodes().find(n=>n.id===v).width>=480',"7 direct sheet is at least 480px");
  check(`(()=>{
    const c=stash.canvas;
    try{c.setView(v,{viewLoop:"false"});return false}catch(e){if(!e.message.includes("boolean"))return false}
    c.setView(v,{viewLoop:false});
    return c.nodes().find(n=>n.id===v).view.viewLoop===false;
  })()`,"4 view values validated and readable");
  run('stash.canvas.remove([v])');
  check(`(async()=>{
    const c=stash.canvas;
    window.kit=await c.place("rebrand-shots-brand-alleima");
    const parts=await c.explode(kit);
    return parts.length>0 && parts.every(id=>c.nodes().find(n=>n.id===id)?.part);
  })()`,"6 await place then explode returns identifiable parts");
  run('if(window.kit)stash.canvas.remove([kit])');
  browser("wait","500");
  run('document.querySelector("[data-testid=canvas-host]").focus()');
  browser("press","Meta+a");
  browser("wait","250");
  check(`stash.canvas.nodes().every(n=>document.querySelector('[data-testid="canvas-node-'+n.id+'"]')?.dataset.selected==="true")`,"Cmd+A selects every node");
  shots("selection");
  browser("press","Escape");
  browser("click","[data-testid=canvas-tool-new-frame]");
  check(`(()=>{
    const rows=[...document.querySelectorAll('[data-testid^="maker-new-frame-"][role=menuitem]')];
    return rows.length>10 && rows.every(r=>r.ariaLabel?.includes(r.closest('[role=group]').ariaLabel)) && new Set(rows.map(r=>r.ariaLabel)).size===rows.length;
  })()`,"8 Add menu names include maker and preset");
  browser("click","[data-testid=maker-new-frame-ad-wide]");
  wait('stash.canvas.nodes({frames:true}).some(n=>n.kind==="frame")');
  browser("wait","800");
  shots("frame");
  run(`(()=>{
    const c=stash.canvas, id=c.nodes({frames:true}).find(n=>n.kind==="frame").id;

    window.frameEl=document.querySelector('[data-testid="maker-frame-'+id+'"]');
    // Just below the viewport, inside the 200px mount margin.
    c.move([id],0,(innerHeight+30-frameEl.getBoundingClientRect().top)/c.viewport().zoom);
  })()`);
  browser("wait","300");
  check("frameEl.isConnected && frameEl.getBoundingClientRect().top>innerHeight","off-screen frame can take focus");
  browser("press","Tab");
  run("frameEl.focus({preventScroll:true})");
  browser("wait","450");
  check(`(()=>{const r=frameEl.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&getComputedStyle(frameEl).outlineStyle==="solid"})()`,"11 keyboard focus reveals and outlines frame");
  for(const width of [390,1440]){
    browser("set","viewport",String(width),width===390?"844":"900");
    browser("wait","400");
    run("frameEl.blur();frameEl.focus({preventScroll:true})");
    browser("wait","450");
    check(`(()=>{const r=frameEl.getBoundingClientRect();return Math.abs(parseFloat(getComputedStyle(frameEl).outlineWidth)*stash.canvas.viewport().zoom-2)<0.51 && document.activeElement===frameEl && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight && getComputedStyle(frameEl).outlineStyle==="solid"})()`,"focused frame at "+width);
    browser("screenshot",resolve(dir,"focus-"+width+".png"));
  }
  run(String.raw`(async()=>{
    const frame=stash.canvas.nodes({frames:true}).find(n=>n.kind==="frame");
    window.req={mode:"generate",prompt:"A calm blue field",sources:[],canvas:{canvasId:stash.canvas.canvasId(),frameId:frame.id}};
    window.quote=await (await fetch("/api/generate/estimate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(req)})).json();
    if(quote.estimate?.provider!=="mock")throw Error("Expected mock estimate");
    const conversationId="c_"+"1".repeat(32);
    const events=[
      {type:"start",conversationId,runId:"r_fixture",model:"claude-sonnet-5-5"},
      {type:"estimate",callId:"card",estimate:quote.estimate,frameRequest:req},
      {type:"done",conversationId,answer:"Ready."}
    ];
    const original=window.fetch.bind(window);
    window.fetch=(url,options)=>String(url).endsWith("/api/agent/chat")
      ? new Promise(resolve=>{window.accept=()=>resolve(new Response(new ReadableStream({start(controller){
          const push=e=>controller.enqueue(new TextEncoder().encode(JSON.stringify(e)+"\n"));
          push(events[0]);
          window.finish=()=>{events.slice(1).forEach(push);controller.close()};
        }}),{headers:{"Content-Type":"application/x-ndjson"}}))})
      : original(url,options);
  })()`);
  run('stash.canvas.openChat("Make a placeholder")');
  wait('document.activeElement.dataset.testid==="agent-composer"');
  wait('!!document.querySelector("[data-testid=agent-send]:enabled")');
  const state = value => wait('document.querySelector("[data-testid=agent-composer]")?.dataset.state==="'+value+'"');
  state("idle");
  check('document.querySelector("[data-testid=agent-context]").matches("button") && document.querySelector("[data-testid=agent-context]").ariaLabel.includes("Frame")',"8 selected frame has an interactive context name");
  browser("click","[data-testid=agent-send]");
  state("sending");
  run("accept()");
  state("running");
  run("finish()");
  state("idle");
  pass("9 composer idle → sending → running → idle");
  wait('document.querySelector("[data-testid=agent-estimate-run]")?.ariaLabel?.includes("16:9")');
  browser("select","[data-testid=agent-model]","gpt-6.3-astra");
  shots("unused");
  // Consume the approval outside the mounted card, as a second browser would.
  run(`(async()=>{
    const {provider,model,resolution,quality,aspect,sourceCount,credits,approvalKey:key}=quote.estimate;
    if(provider!=="mock")throw Error("mock only");
    const body={...req,provider,model,resolution,maxCredits:credits,
      approved:{provider,model,resolution,quality,aspect,sourceCount,credits,key}};
    const res=await fetch("/api/generate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    if(!res.ok)throw Error(await res.text());
    window.dispatchEvent(new Event("focus"));
  })()`);
  wait('stash.canvas.nodes({frames:true}).some(n=>n.kind==="layer"&&n.mediaKind==="image"&&n.parentId===req.canvas.frameId)');
  pass("nodes({frames:true}) returns the frame and its generated image layer");
  wait('document.querySelector("[data-testid=agent-estimate-card]")?.innerText.includes("Placed in the frame")');
  check('!document.querySelector("[data-testid=agent-estimate-card] [data-testid=agent-estimate-run]:enabled")',"finished estimate has no enabled Run");
  shots("finished");
  check(`(async()=>{const {models}=await (await fetch("/api/agent/models")).json();return models.some(m=>m.id==="gpt-6.3-astra"&&m.runner==="codex-cli")&&!models.some(m=>m.id.startsWith("gpt-6.2"))})()`,"models include Astra and exclude Sol");
} finally {
  browser("close");
}
