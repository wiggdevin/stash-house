import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import type { GenJob, StoreScope } from "@stash/schema";
import * as data from "../src/index";
import { IDENTITY_SCHEMA } from "../src/auth-schema";
import { TENANT_TABLES, WORKSPACE_SCHEMA, TABLES_PHASE_VERSION, STORE_PHASE_VERSION, MEDIA_SCHEMA } from "../src/workspace-schema";

const A = { workspaceId: "a", userId: "owner" } satisfies StoreScope;
const B = { workspaceId: "b", userId: "owner" } satisfies StoreScope;
const C = { workspaceId: "a", userId: "member" } satisfies StoreScope;
let db: DatabaseSync, a: data.Store, b: data.Store, c: data.Store;
const now = "2026-12-08T00:00:00.000Z";
const covered = new Set<string>();
const cover = (...tables: string[]) => { for (const t of tables) covered.add(t); };
const item = (id: string, title: string) => ({ ...FIXTURES.recipe, id, title });
const key = (prefix: string, ch: string) => `${prefix}_${ch.repeat(32)}`;
const job = (id: string, prompt: string): GenJob => ({
  id, status: "initiated", mode: "generate", provider: "mock", model: "fixture", prompt, sources: [], credits: 1,
  itemId: key("u","e"), canvasId: null, nodeId: null, requestedBy: "user", errorCode: null, createdAt: now, updatedAt: now,
});

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(IDENTITY_SCHEMA);
  db.exec(data.withMakeCanvasForeignKey(WORKSPACE_SCHEMA)+MEDIA_SCHEMA+data.SYNC_GRANT_SCHEMA);
  for(const marker of [TABLES_PHASE_VERSION,STORE_PHASE_VERSION,data.CANVAS_PHASE_VERSION]) db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(marker,now,"fixture","owner@example.test");
  db.exec("INSERT INTO users(id,created_at) VALUES ('owner',0),('member',0); INSERT INTO workspaces VALUES ('a','A',0),('b','B',0); INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('a','owner','owner',0,0),('b','owner','owner',0,0),('a','member','member',0,0)");
  a = new data.Store(A, db); b = new data.Store(B, db); c = new data.Store(C, db);
});
afterEach(() => { db.close(); });

describe("scoped repositories", () => {
  it("isolates colliding board and item ids, reads, saves, count, join and mutation", () => {
    cover("boards","items","saves","memberships");
    const first = a.createBoard({title:"A board"}), second=b.createBoard({title:"B board"});
    // Give two workspaces the same logical board id and slug.
    db.prepare("UPDATE boards SET id=?,slug=? WHERE workspace_id='b' AND id=?").run(first.id,first.slug,second.id);
    const id = key("u","a"), foreign = key("u","b");
    a.putItem(item(id,"A item")); b.putItem(item(id,"B item")); b.putItem(item(foreign,"B only"));
    a.addSaves(first.id,[id]); b.addSaves(first.id,[id,foreign]);
    expect(a.listItems().map(i=>i.title)).toEqual(["A item"]);
    expect(b.getItem(id)?.title).toBe("B item");
    expect(a.getItem(foreign)).toBeNull();
    expect(a.getBoard(first.id)?.itemCount).toBe(1);
    expect(b.getBoard(first.id)?.itemCount).toBe(2);
    expect(a.listBoards().map(x=>x.title)).toEqual(["A board"]);
    expect(a.savedBoardsOf([foreign,id])).toEqual([{itemId:id,boardIds:[first.id]}]);
    expect(a.listSaves(first.id).map(s=>s.itemId)).toEqual([id]);
    const foreignBoard=b.createBoard({title:"foreign"});
    expect(()=>a.addSaves(foreignBoard.id,[id])).toThrow();
    expect(()=>a.createBoard({title:"foreign parent",parentId:foreignBoard.id})).toThrow();
    expect(()=>a.addSaves(first.id,[foreign])).toThrow();
    expect(()=>a.addMembership({kitId:id,itemId:foreign,part:null,role:"x"})).toThrow();
    expect(()=>a.addMembership({kitId:foreign,itemId:id,part:null,role:"x"})).toThrow();
    a.addMembership({kitId:id,itemId:id,part:null,role:"A"});
    b.addMembership({kitId:id,itemId:id,part:null,role:"B"});
    expect(a.listMemberships(id).map(m=>m.role)).toEqual(["A"]);
    expect(b.listMemberships(id).map(m=>m.role)).toEqual(["B"]);
    expect(a.getSave(b.listSaves(first.id)[0]!.id)).toBeNull();
    expect(()=>a.updateBoard(first.id,{cover:foreign})).toThrow();
    expect(()=>data.mergeBoards(a,first.id,{sourceIds:[foreignBoard.id],deleteSources:false},{preview:false})).toThrow();
    expect(()=>data.duplicateBoard(a,foreignBoard.id,{}, {preview:true})).toThrow();
    expect(()=>data.setBoardPrefs(a,foreignBoard.id,{sort:"random",seed:1})).toThrow();
    const nested = {...item(key("u","c"),"bad reference"),provenance:{...FIXTURES.recipe.provenance,derivedFrom:{itemId:foreign,part:null}}};
    expect(()=>a.putItem(nested)).toThrow();
    expect(a.deleteItem(foreign)).toBeNull();
    expect(a.deleteItem(id)?.removedSaves).toBe(1);
    expect(b.getItem(id)?.title).toBe("B item");
    expect(b.listSaves(first.id)).toHaveLength(2);
  });

  it("keeps unresolved legacy kit ids as workspace-local placeholders",()=>{
    const kit="missing-legacy-kit", itemId="missing-legacy-item";
    a.addMembership({kitId:kit,itemId,part:null,role:"legacy"});
    expect(a.listMemberships(kit).map(m=>m.itemId)).toEqual([itemId]);
    expect(b.listMemberships(kit)).toEqual([]);
    expect(c.listMemberships(kit).map(m=>m.itemId)).toEqual([itemId]);
  });
  it("keeps personal rows private in a workspace and across workspaces", () => {
    cover("favorites","pills","recent_searches","board_prefs");
    const id = key("u","a");
    a.putItem(item(id,"shared in A")); b.putItem(item(id,"B"));
    data.setFavorite(a,id,true); data.setFavorite(b,id,true);
    expect(data.listFavoriteIds(c)).toEqual([]);
    expect(data.isFavorite(a,id)).toBe(true);
    data.setFavorite(a,id,false);
    expect(data.isFavorite(b,id)).toBe(true);
    const ap=data.createPill(a,{label:"Private A",filter:{}});
    const bp=data.createPill(b,{label:"Private A",filter:{}});
    expect(bp.slug).toBe(ap.slug);
    expect(data.getPill(c,ap.id)).toBeNull();
    expect(data.listPills(c).some(p=>p.label==="Private A")).toBe(false);
    expect(data.pillBySlug(b,ap.slug)?.id).toBe(bp.id);
    expect(data.deletePill(c,ap.id)).toBe(false);
    data.addRecentSearch(a,"A search"); data.addRecentSearch(b,"B search"); data.addRecentSearch(c,"C search");
    expect(data.listRecentSearches(a).map(x=>x.q)).toEqual(["A search"]);
    expect(data.listRecentSearches(b).map(x=>x.q)).toEqual(["B search"]);
    data.clearRecentSearches(c);
    expect(data.listRecentSearches(a)).toHaveLength(1);
    data.setBoardPrefs(a,"made",{sort:"random",seed:1});
    data.setBoardPrefs(b,"made",{sort:"oldest",seed:2});
    expect(data.getBoardPrefs(c,"made").sort).toBe("custom");
    expect(data.getBoardPrefs(a,"made").seed).toBe(1);
    expect(data.getBoardPrefs(b,"made").seed).toBe(2);
  });

  it("isolates conversation history, resume, jobs and workspace spend", () => {
    cover("agent_conversations","agent_messages","generation_jobs","generation_spend");
    const aa=new data.AgentStore(a), bb=new data.AgentStore(b), cc=new data.AgentStore(c);
    const chat=aa.createConversation("library","A chat"), other=bb.createConversation("library","B chat");
    aa.appendMessage({conversationId:chat.id,role:"user",text:"A secret"});
    bb.appendMessage({conversationId:other.id,role:"user",text:"B secret"});
    expect(cc.getConversation(chat.id)).toBeNull();
    expect(bb.getConversation(chat.id)).toBeNull();
    expect(cc.listMessages(chat.id)).toEqual([]);
    expect(()=>cc.appendMessage({conversationId:chat.id,role:"user",text:"not allowed"})).toThrow();
    expect(aa.listConversations("library").map(x=>x.title)).toEqual(["A chat"]);
    expect(bb.listConversations("library").map(x=>x.title)).toEqual(["B chat"]);
    expect(aa.listMessages(chat.id).map(x=>x.text)).toEqual(["A secret"]);
    const sid="00000000-0000-4000-8000-000000000001";
    aa.setClaudeSession(chat.id,sid); expect(cc.claudeSession(chat.id)).toBeNull();
    const id=key("g","a");
    aa.putJob(job(id,"A job")); bb.putJob(job(id,"B job"));
    expect(cc.getJob(id)).toBeNull();
    expect(aa.getJob(id)?.prompt).toBe("A job");
    expect(bb.listOpenJobs().map(x=>x.prompt)).toEqual(["B job"]);
    expect(cc.listOpenJobs()).toEqual([]);
    aa.recordSpend(id,"mock",3,"2026-12-08"); bb.recordSpend(id,"mock",7,"2026-12-08");
    expect(()=>cc.putJob(job(id,"wrong actor"))).toThrow();
    expect(aa.spentOn("2026-12-08")).toBe(3);
    expect(aa.spentOn("2026-12-08","mock")).toBe(3);
    // The operator hard cap intentionally spans workspaces, unlike the exposed scoped aggregate.
    expect(bb.reserveSpend(key("g","b"),"mock",1,"2026-12-08",10)).toBe(false);
    expect(bb.spentOn("2026-12-08")).toBe(7);
    cc.refundSpend(id);
    expect(aa.spentOn("2026-12-08")).toBe(3);
  });

  it("isolates make, frame, versions, saved counts and render-job detail",()=>{
    cover("makes","make_versions","render_jobs");
    const aa=new data.MakeStore(a), bb=new data.MakeStore(b);
    a.registerCanvas("same","Fixture"); b.registerCanvas("same","Fixture");
    const create={canvasId:"same",frameId:"same",makeType:"site" as const,title:"A"};
    const ma=aa.ensure(create), mb=bb.ensure({...create,title:"B"});
    expect(ma.id).not.toBe(mb.id);
    expect(aa.byFrame("same","same")?.title).toBe("A");
    expect(aa.get(mb.id)).toBeNull();
    expect(aa.list().map(x=>x.title)).toEqual(["A"]);
    const aid=key("u","a"), bid=key("u","b");
    a.putItem(item(aid,"A made")); b.putItem(item(bid,"B made"));
    aa.update(ma.id,{status:"saved",itemId:aid}); bb.update(mb.id,{status:"saved",itemId:bid});
    expect(aa.madeItemIds()).toEqual([aid]);
    data.addMakeVersion(a,ma.id,1,"fixture",{a:1});
    expect(data.listMakeVersions(b,ma.id)).toEqual([]);
    expect(data.getMakeVersion(b,ma.id,1)).toBeNull();
    expect(data.getMakeVersion(a,ma.id,1)?.json).toEqual({a:1});
    expect(()=>aa.update(ma.id,{itemId:bid})).toThrow();
    expect(()=>data.addMakeVersion(b,ma.id,1,"fixture",{})).toThrow();
    const ra=data.createRenderJob(a,ma.id);
    expect(data.getRenderJob(b,ra.id)).toBeNull();
    expect(data.getRenderJob(c,ra.id)).toBeNull();
    expect(data.latestRenderJob(b,ma.id)).toBeNull();
    expect(data.activeRenderJob(b)).toBeNull();
    data.setRenderProgress(c,ra.id,.7);
    expect(data.getRenderJob(a,ra.id)?.progress).toBe(0);
    expect(data.finishRenderJob(b,ra.id)).toBeNull();
    expect(data.getRenderJob(a,ra.id)?.status).toBe("queued");
    db.prepare("INSERT INTO canvases VALUES ('b','foreign','Foreign','owner',?,NULL)").run(now);
    expect(()=>aa.ensure({...create,canvasId:"foreign"})).toThrow();
  });

  it("scopes credential management, lookup and usage to actor and workspace",()=>{
    cover("credentials","credential_usage");
    const x=data.createCredential(a,{kind:"extension",name:"A",scopes:["capture:write"]});
    const y=data.createCredential(b,{kind:"extension",name:"B",scopes:["capture:write"]});
    expect(data.listCredentials(a,"extension").map(t=>t.name)).toEqual(["A"]);
    expect(data.listCredentials(c,"extension")).toEqual([]);
    expect(data.verifyCredential(b,x.token,"extension")).toBeNull();
    expect(data.verifyCredential(a,x.token,"extension")?.id).toBe(x.credential.id);
    expect(data.revokeCredential(c,x.credential.id)).toBe(false);
    data.reserveCredentialBytes(a,x.credential.id,5,100);
    data.reserveCredentialBytes(b,y.credential.id,9,100);
    expect(data.credentialBytesToday(b,x.credential.id)).toBe(0);
    expect(data.credentialBytesToday(a,x.credential.id)).toBe(5);
    expect(data.credentialBytesToday(c,x.credential.id)).toBe(0);
    data.releaseCredentialBytes(c,x.credential.id,5);
    expect(data.credentialBytesToday(a,x.credential.id)).toBe(5);
    expect(data.touchCredential(b,x.credential.id)).toBeNull();
  });
});
it("covers every ledger tenant table in repository isolation tests",()=>{
  const ledger = ["boards","saves","items","memberships","favorites","agent_conversations","agent_messages","generation_jobs","generation_spend","makes","make_versions","render_jobs","pills","recent_searches","board_prefs","credentials","credential_usage"];
  expect([...covered].sort()).toEqual(ledger.sort());
  expect(Object.keys(TENANT_TABLES).sort()).toEqual(ledger);

});

function scopeIsRequiredAtCompileTime() {
  // @ts-expect-error a Store cannot be constructed without a scope
  new data.Store();
  // @ts-expect-error the shared repository requires an explicit scope
  data.getStore();
}
