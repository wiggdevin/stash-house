import { fixtureScope } from "../../fixture-store";
/**
 * Browser-proof seed for the site maker (Maker-D), run by hand against a TEMP data dir only:
 *   STASH_DB=$T/stash.db STASH_STORE_MEDIA=$T/store STASH_SYNC_URL=ws://127.0.0.1:5347 \
 *     ../../sync/node_modules/.bin/tsx test/maker/site/qa-seed.ts <canvasId>   (cwd apps/web)
 * Creates a site make and two site frames on the canvas (library images by id; copy written here, not library text).
 * Prints the make id. Not a test (no .test.ts suffix).
 */
import { addLayer, addText, createFrame, setFrameMake } from "@stash/doc";
import { getStore, MakeStore } from "@stash/data";
import { withCanvasPeer,openCanvasPeerGrant } from "../../../src/agent-server/canvas-peer";

const canvasId = process.argv[2] ?? "siteqa";
if (!process.env.STASH_DB || !process.env.STASH_CANVAS_DB || !process.env.STASH_STORE_MEDIA) throw new Error("set STASH_DB and STASH_STORE_MEDIA to a temp dir");
const lib = (path: string) => ({ root: "library" as const, path });
const O = "local-user" as const;

fixtureScope(canvasId);
const grant=openCanvasPeerGrant(canvasId);
const ids = await withCanvasPeer(grant.documentName, (doc) => {
  const hero = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Hero", background: "#151515", x: 720, y: 450 }, O);
  addLayer(doc, { frameId: hero, x: 720, y: 0, width: 720, height: 900, name: "Collage", itemId: "savee-CA6Y3Tw", itemKind: "image", media: lib("media/savee/CA6Y3Tw.jpg"), mediaKind: "image", fit: "cover" }, O);
  addText(doc, { frameId: hero, x: 72, y: 96, width: 560, height: 40, text: "REFERENCE ROOM", style: { fontSize: 14, fontWeight: 600, letterSpacing: 0.2, color: "#a3a3a3" } }, O);
  addText(doc, { frameId: hero, x: 72, y: 300, width: 600, height: 260, text: "Collected images, set in order.", style: { fontSize: 72, fontWeight: 600, lineHeight: 1.05, color: "#fdfdfd", fontItemId: "fonts-instrument-sans", fontFamily: "Instrument Sans" } }, O);
  addText(doc, { frameId: hero, x: 72, y: 620, width: 520, height: 120, text: "A small site built from two canvas frames. Every element keeps its place and scales with the window.", style: { fontSize: 20, fontWeight: 400, lineHeight: 1.45, color: "#cfcfcf" } }, O);
  const notes = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Notes", background: "#f4f1ea", x: 720, y: 1500 }, O);
  addLayer(doc, { frameId: notes, x: 0, y: 0, width: 640, height: 900, name: "Car in the dark", itemId: "savee-raZXeZn", itemKind: "image", media: lib("media/savee/raZXeZn.jpg"), mediaKind: "image", fit: "cover" }, O);
  addText(doc, { frameId: notes, x: 760, y: 220, width: 560, height: 120, text: "Light from one side.", style: { fontSize: 48, fontWeight: 600, lineHeight: 1.1, color: "#151515", fontItemId: "fonts-instrument-sans", fontFamily: "Instrument Sans" } }, O);
  addText(doc, { frameId: notes, x: 760, y: 380, width: 520, height: 200, text: "Select any text in the preview to change it. Each change is a new version; step back at any time.", style: { fontSize: 20, fontWeight: 400, lineHeight: 1.5, color: "#3a3a3a" } }, O);
  return { hero, notes };
},{token:grant.token});

const make = new MakeStore(getStore(fixtureScope())).ensure({ canvasId, frameId: ids.hero, makeType: "site", title: "Reference Room" });
await withCanvasPeer(grant.documentName, (doc) => {
  setFrameMake(doc, ids.hero, make.id, O);
  setFrameMake(doc, ids.notes, make.id, O);
},{token:grant.token});
console.log(make.id);
