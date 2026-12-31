import { createHash } from "node:crypto";

export const SELECTION_SCRIPT = `(()=>{const P=window.parent;if(!P||P===window)return;let sel=null,hov=null,box=null,drag=null,justDragged=false;
const mark=(el,on,c)=>{if(!el)return;el.style.outline=on?"1.5px "+(c||"solid")+" #fdfdfd":"";el.style.outlineOffset=on?"2px":"";el.style.boxShadow=on&&c!=="dashed"?"0 0 0 3.5px rgba(14,14,14,.6)":"0 0 0 1px rgba(14,14,14,.45)";if(!on)el.style.boxShadow=""};
const dropBox=()=>{if(box&&box.parentNode)box.parentNode.removeChild(box);box=null};
const showBox=(x,y,w,h)=>{if(!box){box=document.createElement("div");box.setAttribute("data-stash-region","1");box.style.cssText="position:absolute;pointer-events:none;z-index:2147483647;box-sizing:border-box;border:2px solid #fdfdfd;border-radius:10px;background:rgba(62,70,255,.16);box-shadow:0 0 0 1px rgba(9,9,10,.72),0 8px 24px rgba(9,9,10,.35)";(document.documentElement||document.body).appendChild(box)}box.style.left=x+"px";box.style.top=y+"px";box.style.width=w+"px";box.style.height=h+"px"};
const secOf=(el)=>{const k=el&&el.closest?el.closest("main [data-stash-section]"):null;return k?k.getAttribute("data-stash-section"):null};
const shOf=(el)=>el&&el.closest?(el.closest("body>header")?"header":el.closest("body>footer")?"footer":null):null;
const pick=(t)=>t&&t.closest?(t.closest("[data-stash-id]")||(t.closest("main [data-stash-section]")?t.closest("main [data-stash-section]").querySelector("[data-stash-id]"):null)):null;
const sendPick=(el)=>{if(sel&&sel!==el)mark(sel,false);sel=el;mark(el,true);const r=el.getBoundingClientRect();const only=el.children.length===0;const tag=el.tagName.toLowerCase();
P.postMessage({type:"stash-site-select",stashId:el.getAttribute("data-stash-id"),rect:{x:r.x,y:r.y,width:r.width,height:r.height},text:only?(el.textContent||"").slice(0,5000):null,tag:tag,editable:only&&(el.textContent||"").length<=5000&&!/^(img|video|source|br|hr|picture)$/.test(tag),href:tag==="a"?el.getAttribute("href"):null,alt:tag==="img"?el.getAttribute("alt"):null,section:secOf(el),shared:shOf(el)},"*")};
const hit=(r,x1,y1,x2,y2)=>r.width>0&&r.height>0&&r.right>x1&&r.left<x2&&r.bottom>y1&&r.top<y2;
const sendRegion=(x,y,w,h,vx1,vy1,vx2,vy2)=>{const sections=[],shared=[];for(const s of document.querySelectorAll("main [data-stash-section]")){const k=s.getAttribute("data-stash-section");if(k&&!sections.includes(k)&&hit(s.getBoundingClientRect(),vx1,vy1,vx2,vy2)){sections.push(k);if(sections.length>=20)break}}
const hd=document.querySelector("body>header"),ft=document.querySelector("body>footer");if(hd&&hit(hd.getBoundingClientRect(),vx1,vy1,vx2,vy2))shared.push("header");if(ft&&hit(ft.getBoundingClientRect(),vx1,vy1,vx2,vy2))shared.push("footer");
const hits=[];for(const el of document.querySelectorAll("[data-stash-id]")){const r=el.getBoundingClientRect();if(!hit(r,vx1,vy1,vx2,vy2))continue;const tag=el.tagName.toLowerCase();const raw=el.children.length===0?(el.textContent||"").trim():(tag==="img"?(el.getAttribute("alt")||"").trim():"");hits.push({area:r.width*r.height,leaf:el.children.length===0||tag==="img"||tag==="video",stashId:el.getAttribute("data-stash-id"),tag:tag,text:raw?raw.slice(0,120):null,section:secOf(el),shared:shOf(el)})}
hits.sort((a,b)=>(b.leaf-a.leaf)||(a.area-b.area));const elements=hits.slice(0,16).map(({stashId,tag,text,section,shared:sh})=>({stashId,tag,text,section,shared:sh}));
const msg={type:"stash-site-region",rect:{x:Math.round(x),y:Math.round(y),width:Math.max(1,Math.round(w)),height:Math.max(1,Math.round(h))},viewport:{width:Math.max(1,Math.round(window.innerWidth||document.documentElement.clientWidth||1)),height:Math.max(1,Math.round(window.innerHeight||document.documentElement.clientHeight||1)),scrollY:Math.max(0,Math.round(window.scrollY||0))},sections,elements};if(shared.length)msg.shared=shared;P.postMessage(msg,"*")};
document.addEventListener("pointerdown",(e)=>{if(e.button!==0)return;const cw=document.documentElement.clientWidth,ch=document.documentElement.clientHeight;if((cw&&e.clientX>=cw)||(ch&&e.clientY>=ch))return;const sx=window.scrollX||0,sy=window.scrollY||0;drag={id:e.pointerId,cx:e.clientX,cy:e.clientY,px:e.clientX+sx,py:e.clientY+sy,active:false}},true);
document.addEventListener("pointermove",(e)=>{if(!drag||e.pointerId!==drag.id)return;const sx=window.scrollX||0,sy=window.scrollY||0;const nx=Math.max(0,Math.min(window.innerWidth||e.clientX,e.clientX))+sx,ny=Math.max(0,Math.min(window.innerHeight||e.clientY,e.clientY))+sy;
if(!drag.active){if(Math.hypot(e.clientX-drag.cx,e.clientY-drag.cy)<6)return;drag.active=true;if(sel){mark(sel,false);sel=null}if(hov){mark(hov,false);hov=null}document.documentElement.style.userSelect="none";try{window.getSelection&&window.getSelection().removeAllRanges()}catch{}try{document.documentElement.setPointerCapture&&document.documentElement.setPointerCapture(e.pointerId)}catch{}}
showBox(Math.min(drag.px,nx),Math.min(drag.py,ny),Math.max(2,Math.abs(nx-drag.px)),Math.max(2,Math.abs(ny-drag.py)))},true);
const endDrag=(e)=>{if(!drag||e.pointerId!==drag.id)return;const d=drag;drag=null;document.documentElement.style.userSelect="";try{document.documentElement.releasePointerCapture&&document.documentElement.releasePointerCapture(e.pointerId)}catch{}
if(!d.active)return;if(e.type!=="pointerup"){dropBox();return}justDragged=true;setTimeout(()=>{justDragged=false},0);
const sx=window.scrollX||0,sy=window.scrollY||0;const vw=window.innerWidth||document.documentElement.clientWidth||1,vh=window.innerHeight||document.documentElement.clientHeight||1;
const nx=Math.max(0,Math.min(vw,e.clientX))+sx,ny=Math.max(0,Math.min(vh,e.clientY))+sy;
const x=Math.min(d.px,nx),y=Math.min(d.py,ny),w=Math.max(2,Math.abs(nx-d.px)),h=Math.max(2,Math.abs(ny-d.py));showBox(x,y,w,h);
sendRegion(x,y,w,h,x-sx,y-sy,x-sx+w,y-sy+h)};
document.addEventListener("pointerup",endDrag,true);document.addEventListener("pointercancel",endDrag,true);
document.addEventListener("click",(e)=>{e.preventDefault();e.stopPropagation();if(justDragged)return;dropBox();const el=pick(e.target);if(el)return sendPick(el);
const sx=window.scrollX||0,sy=window.scrollY||0,x=Math.max(0,e.clientX+sx-24),y=Math.max(0,e.clientY+sy-24);showBox(x,y,48,48);sendRegion(x,y,48,48,e.clientX-24,e.clientY-24,e.clientX+24,e.clientY+24)},true);
document.addEventListener("submit",(e)=>e.preventDefault(),true);
document.addEventListener("keydown",(e)=>{if(e.key==="Escape"){P.postMessage({type:"stash-site-key",key:"Escape"},"*")}else if((e.metaKey||e.ctrlKey)&&!e.shiftKey&&(e.key==="z"||e.key==="Z")){e.preventDefault();P.postMessage({type:"stash-site-key",key:"undo"},"*")}},true);
const slides=(e)=>{for(let n=e.target;n&&n.nodeType===1;n=n.parentElement){const m=n.scrollWidth-n.clientWidth;if(m>0&&(e.deltaX>0?n.scrollLeft<m-.5:n.scrollLeft>0)&&(n===document.scrollingElement||/auto|scroll/.test(getComputedStyle(n).overflowX)))return true}return false};
window.addEventListener("wheel",(e)=>{if(Math.abs(e.deltaX)>Math.abs(e.deltaY)&&!e.ctrlKey&&!e.metaKey&&!slides(e))e.preventDefault();if(e.ctrlKey||e.metaKey){e.preventDefault();P.postMessage({type:"stash-site-key",key:"zoom-exit"},"*")}},{passive:false,capture:true});
document.addEventListener("mouseover",(e)=>{if(drag&&drag.active)return;const el=pick(e.target);if(el===hov)return;if(hov&&hov!==sel)mark(hov,false);hov=el;if(el&&el!==sel)mark(el,true,"dashed")},true);
document.documentElement.addEventListener("mouseleave",()=>{if(hov&&hov!==sel)mark(hov,false);hov=null});
window.addEventListener("message",(e)=>{if(e.source!==P)return;const d=e.data;if(!d||d.type!=="stash-site-highlight")return;dropBox();if(sel)mark(sel,false);sel=null;
if(typeof d.stashId!=="string"||!/^s[0-9a-z]{1,15}$/.test(d.stashId))return;const el=document.querySelector('[data-stash-id="'+d.stashId+'"]');if(!el)return;sel=el;mark(el,true);el.scrollIntoView({block:"nearest"})});})();`;

export const SELECTION_SCRIPT_HASH = `sha256-${createHash("sha256").update(SELECTION_SCRIPT, "utf8").digest("base64")}`;

export const SITE_PREVIEW_CSP = [
  "default-src 'none'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'", "media-src 'self'",
  `script-src '${SELECTION_SCRIPT_HASH}'`, "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox allow-scripts",
].join("; ");

export function injectPreviewScript(html: string): string {
  const tag = `<script>${SELECTION_SCRIPT}</script>`, at = html.lastIndexOf("</body>");
  return at === -1 ? html + tag : html.slice(0, at) + tag + html.slice(at);
}
