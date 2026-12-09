import { fixtureScope } from "../../fixture-store";
/**
 * Browser-proof seed for scroll site mode (slice 2D), run by hand against the slice's TEMP data dir and its own
 * running web server only (cwd apps/web, the 2d env exported):
 *   ../sync/node_modules/.bin/tsx test/maker/site/scroll-qa-seed.ts <web origin> <canvasId>
 * Makes a local test clip with ffmpeg, uploads it and a still through the web API, creates a 4-frame site stack
 * (Hero, Drive with a full-frame video, Words, Outro) and a site make, and prints `{ makeId }`. Not a test.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addLayer, addText, createFrame, setFrameMake } from "@stash/doc";
import { getStore, MakeStore } from "@stash/data";
import { withCanvasPeer,openCanvasPeerGrant } from "../../../src/agent-server/canvas-peer";

const origin = process.argv[2] ?? "http://127.0.0.1:5454";
const canvasId = process.argv[3] ?? "scrollqa";
const media = process.env.STASH_STORE_MEDIA;
if (!process.env.STASH_DB || !process.env.STASH_CANVAS_DB || !media || !media.includes(".tmp/data-")) throw new Error("set STASH_DB and STASH_STORE_MEDIA to a slice temp dir");
const O = "local-user" as const;

const work = join(media, "..", "seed");
mkdirSync(work, { recursive: true });
const clip = join(work, "drive.mp4");
const still = join(work, "outro.jpg");
// 4 s, 30 fps, a moving test pattern with a frame counter, so every scrub position shows a different picture.
execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip]);
execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "smptehdbars=size=800x600", "-frames:v", "1", still]);

async function upload(file: string, type: string) {
  const form = new FormData();
  form.set("file", new Blob([readFileSync(file)], { type }), "f");
  const r = await fetch(`${origin}/api/uploads`, { method: "POST", body: form });
  if (r.status !== 201) throw new Error(`upload ${r.status}: ${await r.text()}`);
  return (await r.json()) as { media: { root: "store"; path: string } };
}
async function item(body: unknown) {
  const r = await fetch(`${origin}/api/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`item ${r.status}: ${await r.text()}`);
  const j = (await r.json()) as { item?: { id: string }; id?: string };
  return j.item?.id ?? j.id!;
}

const v = await upload(clip, "video/mp4");
const s = await upload(still, "image/jpeg");
const videoId = await item({ kind: "video", title: "Drive test clip", owned: true, payload: { media: v.media, width: 1280, height: 720, durationS: 4 } });
const imageId = await item({ kind: "image", title: "Outro bars", owned: true, payload: { media: s.media, width: 800, height: 600 } });

const head = (fontSize: number, color: string) => ({ fontSize, fontWeight: 600, lineHeight: 1.05, color });
const body = (color: string) => ({ fontSize: 20, fontWeight: 400, lineHeight: 1.45, color });
fixtureScope(canvasId);
const grant=openCanvasPeerGrant(canvasId);
const ids = await withCanvasPeer(grant.documentName, (doc) => {
  const hero = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Hero", background: "#151515", x: 0, y: 0 }, O);
  addText(doc, { frameId: hero, x: 96, y: 300, width: 900, height: 200, text: "A drive, one frame at a time.", style: head(80, "#fdfdfd") }, O);
  addText(doc, { frameId: hero, x: 96, y: 560, width: 600, height: 90, text: "Scroll to move the clip. The words arrive as you go.", style: body("#cfcfcf") }, O);
  const drive = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Drive", background: "#000000", x: 0, y: 1100 }, O);
  addLayer(doc, { frameId: drive, x: 0, y: 0, width: 1440, height: 900, name: "Drive clip", itemId: videoId, itemKind: "video", media: v.media, mediaKind: "video", fit: "cover" }, O);
  addText(doc, { frameId: drive, x: 96, y: 120, width: 800, height: 120, text: "Leave the city.", style: head(64, "#ffffff") }, O);
  addText(doc, { frameId: drive, x: 96, y: 640, width: 800, height: 120, text: "Keep the light on your left.", style: head(48, "#ffffff") }, O);
  const words = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Words", background: "#f4f1ea", x: 0, y: 2200 }, O);
  addText(doc, { frameId: words, x: 160, y: 300, width: 1100, height: 300, text: "Slow roads make the best pictures.", style: head(88, "#151515") }, O);
  const outro = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Outro", background: "#151515", x: 0, y: 3300 }, O);
  addText(doc, { frameId: outro, x: 96, y: 320, width: 560, height: 120, text: "Pull over here.", style: head(56, "#fdfdfd") }, O);
  addLayer(doc, { frameId: outro, x: 800, y: 200, width: 480, height: 360, name: "Bars", itemId: imageId, itemKind: "image", media: s.media, mediaKind: "image", fit: "cover" }, O);
  return { hero, drive, words, outro };
},{token:grant.token});

const make = new MakeStore(getStore(fixtureScope())).ensure({ canvasId, frameId: ids.hero, makeType: "site", title: "Night Drive" });
await withCanvasPeer(grant.documentName, (doc) => {
  for (const f of Object.values(ids)) setFrameMake(doc, f, make.id, O);
},{token:grant.token});
console.log(JSON.stringify({ makeId: make.id, canvasId }));
