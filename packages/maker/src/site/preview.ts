import { createHash } from "node:crypto";

export const SELECTION_SCRIPT = `(()=>{const P=window.parent;if(!P||P===window)return;let sel=null,hov=null;
const mark=(el,on,c)=>{if(!el)return;el.style.outline=on?"1.5px "+(c||"solid")+" #fdfdfd":"";el.style.outlineOffset=on?"2px":"";el.style.boxShadow=on&&c!=="dashed"?"0 0 0 3.5px rgba(14,14,14,.55)":""};
const pick=(t)=>t&&t.closest?t.closest("[data-stash-id]"):null;
document.addEventListener("click",(e)=>{e.preventDefault();e.stopPropagation();const el=pick(e.target);if(!el)return;if(sel&&sel!==el)mark(sel,false);sel=el;mark(el,true);
const r=el.getBoundingClientRect();const only=el.children.length===0;const tag=el.tagName.toLowerCase();
P.postMessage({type:"stash-site-select",stashId:el.getAttribute("data-stash-id"),rect:{x:r.x,y:r.y,width:r.width,height:r.height},text:only?(el.textContent||"").slice(0,5000):null,tag:tag,editable:only&&(el.textContent||"").length<=5000&&!/^(img|video|source|br|hr|picture)$/.test(tag),href:tag==="a"?el.getAttribute("href"):null,alt:tag==="img"?el.getAttribute("alt"):null,section:(()=>{const k=el.closest("main [data-stash-section]");return k?k.getAttribute("data-stash-section"):null})(),shared:el.closest("body>header")?"header":el.closest("body>footer")?"footer":null},"*")},true);
document.addEventListener("submit",(e)=>e.preventDefault(),true);
document.addEventListener("keydown",(e)=>{if(e.key==="Escape"){P.postMessage({type:"stash-site-key",key:"Escape"},"*")}else if((e.metaKey||e.ctrlKey)&&!e.shiftKey&&(e.key==="z"||e.key==="Z")){e.preventDefault();P.postMessage({type:"stash-site-key",key:"undo"},"*")}},true);
const slides=(e)=>{for(let n=e.target;n&&n.nodeType===1;n=n.parentElement){const m=n.scrollWidth-n.clientWidth;if(m>0&&(e.deltaX>0?n.scrollLeft<m-.5:n.scrollLeft>0)&&(n===document.scrollingElement||/auto|scroll/.test(getComputedStyle(n).overflowX)))return true}return false};
window.addEventListener("wheel",(e)=>{if(Math.abs(e.deltaX)>Math.abs(e.deltaY)&&!e.ctrlKey&&!e.metaKey&&!slides(e))e.preventDefault();if(e.ctrlKey||e.metaKey){e.preventDefault();P.postMessage({type:"stash-site-key",key:"zoom-exit"},"*")}},{passive:false,capture:true});
document.addEventListener("mouseover",(e)=>{const el=pick(e.target);if(el===hov)return;if(hov&&hov!==sel)mark(hov,false);hov=el;if(el&&el!==sel)mark(el,true,"dashed")},true);
document.documentElement.addEventListener("mouseleave",()=>{if(hov&&hov!==sel)mark(hov,false);hov=null});
window.addEventListener("message",(e)=>{if(e.source!==P)return;const d=e.data;if(!d||d.type!=="stash-site-highlight")return;if(sel)mark(sel,false);sel=null;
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
