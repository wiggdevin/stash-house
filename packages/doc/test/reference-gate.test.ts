import * as Y from "yjs";
import { expect, it } from "vitest";
import { createCanvasDoc, ops, updateProblem } from "../src";

it("checks added item ids without invalidating unchanged historical ids", () => {
  const live=createCanvasDoc(), peer=createCanvasDoc();
  const id=ops.placeItem(live,{itemId:"historical",itemKind:"image",x:0,y:0},"local-user");
  Y.applyUpdate(peer,Y.encodeStateAsUpdate(live));
  const vector=Y.encodeStateVector(live);
  const opts={resolveItem:(id:string)=>id==="known"?{id,kind:"image" as const}:null};
  ops.moveNodes(peer,[id],5,6,"local-user");
  expect(updateProblem(live,Y.encodeStateAsUpdate(peer,vector),opts)).toBeNull();
  ops.placeItem(peer,{itemId:"known",itemKind:"image",x:50,y:50},"local-user");
  expect(updateProblem(live,Y.encodeStateAsUpdate(peer,vector),opts)).toBeNull();
  ops.placeItem(peer,{itemId:"foreign",itemKind:"image",x:60,y:60},"local-user");
  expect(updateProblem(live,Y.encodeStateAsUpdate(peer,vector),opts)).toMatch(/item.*not found/);
  peer.destroy(); live.destroy();
});
