import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";
import { Store, MakeStore, setFavorite, createPill } from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import { facets, listItems, allBoards, boardsForItem, findItem, findSummary, findBoard, findSave, childBoards, madeBoard, boardSaves, itemExists } from "@/library/server/catalog";
import { IDENTITY_SCHEMA } from "../../../../packages/data/src/auth-schema";
import { WORKSPACE_SCHEMA, MEDIA_SCHEMA, STORE_PHASE_VERSION, TABLES_PHASE_VERSION } from "../../../../packages/data/src/workspace-schema";

describe("catalog scope",()=>{
  it("scopes searches, facets, counts and saved board joins while retaining the shared library",()=>{
    const db=new DatabaseSync(":memory:");
    try {
      db.exec(IDENTITY_SCHEMA); db.exec(WORKSPACE_SCHEMA+MEDIA_SCHEMA);
      for(const marker of [TABLES_PHASE_VERSION,STORE_PHASE_VERSION]) db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(marker,"fixture","fixture","owner@example.test");
      db.exec("INSERT INTO users(id,created_at) VALUES ('owner',0); INSERT INTO workspaces VALUES ('a','A',0),('b','B',0); INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('a','owner','owner',0,0),('b','owner','owner',0,0)");
      const a=new Store({workspaceId:"a",userId:"owner"},db), b=new Store({workspaceId:"b",userId:"owner"},db);
      const id="u_"+"a".repeat(32);
      const ai={...FIXTURES.recipe,id,title:"private alpha sentinel"};
      const bi={...FIXTURES.recipe,id,title:"private bravo sentinel"};
      a.putItem(ai);b.putItem(bi);
      const ab=a.createBoard({title:"alpha board"}),bb=b.createBoard({title:"bravo board"});
      const as=a.addSaves(ab.id,[id])[0]!;
      const bs=b.addSaves(bb.id,[id])[0]!;
      a.createBoard({title:"Alpha child",parentId:ab.id});
      b.createBoard({title:"Bravo child",parentId:bb.id});
      expect(findItem(id,a)?.title).toBe(ai.title);
      expect(findSummary(id,b)?.title).toBe(bi.title);
      expect(findBoard(bb.id,a)).toBeNull();
      expect(childBoards(bb.id,a)).toEqual([]);
      expect(childBoards(ab.id,a)).toHaveLength(1);
      expect(findSave(bs.id,a)).toBeNull();
      expect(findSave(as.id,a)?.boardId).toBe(ab.id);
      expect(boardSaves(ab.id,undefined,a)).toHaveLength(1);
      expect(itemExists(id,a)).toBe(true);
      setFavorite(b,id,true);
      expect(listItems({favorite:"1",q:"private alpha sentinel"},a).total).toBe(0);
      expect(listItems({favorite:"1",q:"private bravo sentinel"},b).total).toBe(1);
      const pill=createPill(a,{label:"Alpha only",filter:{boardIds:[ab.id]}});
      expect(listItems({tab:pill.slug,q:"private alpha sentinel"},a).total).toBe(1);
      expect(facets({q:"private alpha sentinel"},a).boards).toEqual([{boardId:ab.id,title:ab.title,count:1}]);
      const am=new MakeStore(a), bm=new MakeStore(b);
      const maker={canvasId:"main",frameId:"frame",makeType:"ad" as const,title:"Fixture made"};
      const m=am.ensure(maker); bm.ensure(maker);
      am.update(m.id,{status:"saved",itemId:id});
      expect(madeBoard(a).itemCount).toBe(1);
      expect(madeBoard(b).itemCount).toBe(0);
      expect(listItems({board:"made"},b).total).toBe(0);
      expect(listItems({q:"private alpha sentinel"},a).total).toBe(1);
      expect(listItems({q:"private bravo sentinel"},a).total).toBe(0);
      expect(listItems({q:"private bravo sentinel"},b).total).toBe(1);
      expect(facets({q:"private alpha sentinel"},a).total).toBe(1);
      expect(facets({q:"private bravo sentinel"},a).total).toBe(0);
      expect(allBoards(a).some(x=>x.id===bb.id)).toBe(false);
      expect(boardsForItem(ai,a).map(x=>x.id)).toContain(ab.id);
      expect(boardsForItem(ai,a).map(x=>x.id)).not.toContain(bb.id);
      expect(listItems({limit:1},a).total).toBeGreaterThan(1);
    } finally { db.close(); }
  });
});
