import { fixtureStore } from "./fixture-store";
import { describe, expect, it } from "vitest";
import * as auth from "../src/auth";
import { Store } from "../src/store";

describe("personal owner bootstrap", () => {
  it("creates one open-mode owner, then permanently binds Google to that same user", () => {
    const store = fixtureStore(":memory:");
    try {
      const open = auth.ensurePersonalOwner(store);
      expect(auth.ensurePersonalOwner(store)).toEqual(open);
      expect(open.workspaceId).toBe("personal");
      expect(auth.signInGoogle(store, "not-owner", "other@example.test", "owner@example.test", null)).toBeNull();
      const token = auth.signInGoogle(store, "fixture-owner", "owner@example.test", "owner@example.test", null);
      expect(token).not.toBeNull();
      const session = auth.readAuthSession(store, token);
      expect(session?.userId).toBe(open.userId);
      expect(auth.signInGoogle(store, "different-subject", "owner@example.test", "owner@example.test", null)).toBeNull();
      expect(store.db.prepare("SELECT count(*) AS n FROM users").get()!.n).toBe(1);
      expect(store.db.prepare("SELECT count(*) AS n FROM workspace_members WHERE role='owner'").get()!.n).toBe(1);
    } finally { store.close(); }
  });
});

it("reuses an existing owner while a different SQLite handle holds the write lock", async()=>{
  const {mkdtempSync,mkdirSync,rmSync}=await import("node:fs");
  const {join,dirname}=await import("node:path");
  const {openIdentityStore}=await import("../src/store");
  const root=dirname(process.env.STASH_DB!); mkdirSync(root,{recursive:true});
  const dir=mkdtempSync(join(root,"owner-lock-")), path=join(dir,"stash.db");
  const media=process.env.STASH_STORE_MEDIA;
  process.env.STASH_STORE_MEDIA=join(dir,"store");
  const first=openIdentityStore(path), second=openIdentityStore(path);
  try {
    const owner=auth.ensurePersonalOwner(first);
    second.db.exec("PRAGMA busy_timeout=0");
    first.db.exec("BEGIN IMMEDIATE");
    try { expect(auth.ensurePersonalOwner(second)).toEqual(owner); }
    finally { first.db.exec("ROLLBACK"); }
  } finally {first.db.close();second.db.close();rmSync(dir,{recursive:true,force:true});if(media===undefined) delete process.env.STASH_STORE_MEDIA; else process.env.STASH_STORE_MEDIA=media;}
});
