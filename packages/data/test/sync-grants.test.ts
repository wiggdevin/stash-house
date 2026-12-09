import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ensurePersonalOwner, mintSyncGrant, checkSyncGrant, openIdentityStore, Store } from "../src";

it("mints only for a registered live canvas and stores a digest, never the token", () => {
  const identity = openIdentityStore(":memory:");
  try {
    const scope = ensurePersonalOwner(identity);
    const actor = { ...scope, sessionId: null, canvasId: "one", purpose: "browser" as const, jobId: null };
    expect(mintSyncGrant(identity, actor, "open")).toBeNull();
    new Store(scope, identity.db).registerCanvas("one", "One");
    const grant = mintSyncGrant(identity, actor, "open", 1000)!;
    expect(grant.expiresAt).toBe(301000);
    expect(identity.db.prepare("SELECT token_hash FROM sync_grants").get()?.token_hash)
      .toBe(createHash("sha256").update(grant.token).digest("hex"));
    expect(checkSyncGrant(identity, grant.token, "open", true, 1001)).toMatchObject(actor);
    expect(checkSyncGrant(identity, grant.token, "open", true, 301000)).toBeNull();
    expect(checkSyncGrant(identity, grant.token, "open", false, 301000)).toMatchObject(actor);
    identity.db.prepare("UPDATE sync_grants SET revoked_at = 1002").run();
    expect(checkSyncGrant(identity, grant.token, "open", false, 1003)).toBeNull();
  } finally { identity.db.close(); }
});

it("a member cannot revive an earlier grant by rejoining; job grants follow persisted job identity and status",()=>{
  const identity=openIdentityStore(":memory:"),db=identity.db,now=Date.now();
  try{
    const owner=ensurePersonalOwner(identity);
    new Store(owner,db).registerCanvas("one","One");
    new Store(owner,db).registerCanvas("two","Two");
    db.prepare("INSERT INTO users(id,created_at) VALUES ('member',?)").run(now);
    db.prepare("INSERT INTO workspace_members VALUES ('personal','member','member','active',?,?)").run(now,now);
    db.prepare("INSERT INTO sessions VALUES ('session','member','member@example.test','synthetic-hash',?,?,?,NULL)").run(now,now,now+300000);
    const actor={workspaceId:"personal",userId:"member",sessionId:"session",canvasId:"one",purpose:"browser" as const,jobId:null};
    const browser=mintSyncGrant(identity,actor,"google")!;
    expect(checkSyncGrant(identity,browser.token,"google")).not.toBeNull();
    db.prepare("UPDATE workspace_members SET status='left',updated_at=? WHERE user_id='member'").run(now);
    db.prepare("UPDATE workspace_members SET status='active' WHERE user_id='member'").run();
    expect(checkSyncGrant(identity,browser.token,"google",false)).toBeNull();
    const job={...actor,sessionId:null,purpose:"job" as const,jobId:"job"};
    expect(mintSyncGrant(identity,job,"google")).toBeNull();
    db.prepare("INSERT INTO generation_jobs VALUES ('personal','member','job','in_progress','item','one','{}','now','now')").run();
    expect(mintSyncGrant(identity,{...job,canvasId:"two"},"google")).toBeNull();
    expect(mintSyncGrant(identity,{...job,userId:owner.userId},"google")).toBeNull();
    const g=mintSyncGrant(identity,job,"google")!;
    expect(checkSyncGrant(identity,g.token,"google")).not.toBeNull();
    db.prepare("UPDATE generation_jobs SET status='success' WHERE id='job'").run();
    expect(checkSyncGrant(identity,g.token,"google",false)).toBeNull();
  }finally{db.close();}
});
