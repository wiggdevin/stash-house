import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import * as data from "../src/index";
import { IDENTITY_SCHEMA } from "../src/auth-schema";
import { MEDIA_SCHEMA, STORE_PHASE_VERSION, TABLES_PHASE_VERSION, TENANT_TABLES, WORKSPACE_SCHEMA } from "../src/workspace-schema";
import { hex32, makeJob } from "./fixture-store";

let db: DatabaseSync, a: data.Store, b: data.Store, c: data.Store;
const now = "2026-12-08T00:00:00.000Z", covered = new Set<string>();
const cover = (...tables: string[]) => tables.forEach((t) => covered.add(t));
const item = (id: string, title: string) => ({ ...FIXTURES.recipe, id, title });

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(IDENTITY_SCHEMA + data.withMakeCanvasForeignKey(WORKSPACE_SCHEMA) + MEDIA_SCHEMA + data.SYNC_GRANT_SCHEMA);
  for (const m of [TABLES_PHASE_VERSION, STORE_PHASE_VERSION, data.CANVAS_PHASE_VERSION]) db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(m, now, "fixture", "owner@example.test");
  db.exec("INSERT INTO users(id,created_at) VALUES ('owner',0),('member',0); INSERT INTO workspaces VALUES ('a','A',0),('b','B',0); INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('a','owner','owner',0,0),('b','owner','owner',0,0),('a','member','member',0,0)");
  a = new data.Store({ workspaceId: "a", userId: "owner" }, db);
  b = new data.Store({ workspaceId: "b", userId: "owner" }, db);
  c = new data.Store({ workspaceId: "a", userId: "member" }, db);
});
afterEach(() => db.close());

describe("scoped repositories", () => {
  it("isolates boards, items, saves, memberships and legacy placeholders across workspaces", () => {
    cover("boards", "items", "saves", "memberships");
    const first = a.createBoard({ title: "A board" }), second = b.createBoard({ title: "B board" });
    db.prepare("UPDATE boards SET id=?,slug=? WHERE workspace_id='b' AND id=?").run(first.id, first.slug, second.id);
    const id = `u_${hex32("a")}`, foreign = `u_${hex32("b")}`;
    a.putItem(item(id, "A item")); b.putItem(item(id, "B item")); b.putItem(item(foreign, "B only"));
    a.addSaves(first.id, [id]); b.addSaves(first.id, [id, foreign]);
    expect([a.listItems().map((i) => i.title), b.getItem(id)?.title, a.getItem(foreign), a.getBoard(first.id)?.itemCount, b.getBoard(first.id)?.itemCount, a.listBoards().map((x) => x.title)]).toEqual([["A item"], "B item", null, 1, 2, ["A board"]]);
    expect([a.savedBoardsOf([foreign, id]), a.listSaves(first.id).map((s) => s.itemId), a.getSave(b.listSaves(first.id)[0]!.id)]).toEqual([[{ itemId: id, boardIds: [first.id] }], [id], null]);

    const foreignBoard = b.createBoard({ title: "foreign" });
    const nested = { ...item(`u_${hex32("c")}`, "bad ref"), provenance: { ...FIXTURES.recipe.provenance, derivedFrom: { itemId: foreign, part: null } } };
    for (const fn of [
      () => a.addSaves(foreignBoard.id, [id]), () => a.createBoard({ title: "p", parentId: foreignBoard.id }), () => a.addSaves(first.id, [foreign]),
      () => a.addMembership({ kitId: id, itemId: foreign, part: null, role: "x" }), () => a.addMembership({ kitId: foreign, itemId: id, part: null, role: "x" }),
      () => a.updateBoard(first.id, { cover: foreign }), () => data.mergeBoards(a, first.id, { sourceIds: [foreignBoard.id], deleteSources: false }, { preview: false }),
      () => data.duplicateBoard(a, foreignBoard.id, {}, { preview: true }), () => data.setBoardPrefs(a, foreignBoard.id, { sort: "random", seed: 1 }), () => a.putItem(nested),
    ]) expect(fn).toThrow();

    a.addMembership({ kitId: id, itemId: id, part: null, role: "A" }); b.addMembership({ kitId: id, itemId: id, part: null, role: "B" });
    expect([a.listMemberships(id).map((m) => m.role), b.listMemberships(id).map((m) => m.role)]).toEqual([["A"], ["B"]]);
    expect([a.deleteItem(foreign), a.deleteItem(id)?.removedSaves, b.getItem(id)?.title, b.listSaves(first.id).length]).toEqual([null, 1, "B item", 2]);

    a.addMembership({ kitId: "missing-kit", itemId: "missing-item", part: null, role: "legacy" });
    expect([a.listMemberships("missing-kit").map((m) => m.itemId), b.listMemberships("missing-kit"), c.listMemberships("missing-kit").map((m) => m.itemId)]).toEqual([["missing-item"], [], ["missing-item"]]);
  });

  it("isolates personal rows, agent history/jobs/spend, makes/versions/renders, and credentials", () => {
    cover("favorites", "pills", "recent_searches", "board_prefs", "agent_conversations", "agent_messages", "generation_jobs", "generation_spend", "makes", "make_versions", "render_jobs", "credentials", "credential_usage");
    const id = `u_${hex32("a")}`, bid = `u_${hex32("b")}`, jid = `g_${hex32("a")}`;
    a.putItem(item(id, "A")); b.putItem(item(id, "B")); b.putItem(item(bid, "B2"));
    data.setFavorite(a, id, true); data.setFavorite(b, id, true);
    expect([data.listFavoriteIds(c), data.isFavorite(a, id)]).toEqual([[], true]);
    data.setFavorite(a, id, false);
    expect(data.isFavorite(b, id)).toBe(true);

    const ap = data.createPill(a, { label: "Private A", filter: {} }), bp = data.createPill(b, { label: "Private A", filter: {} });
    expect([bp.slug, data.getPill(c, ap.id), data.listPills(c).some((p) => p.label === "Private A"), data.pillBySlug(b, ap.slug)?.id, data.deletePill(c, ap.id)]).toEqual([ap.slug, null, false, bp.id, false]);
    data.addRecentSearch(a, "A"); data.addRecentSearch(b, "B"); data.addRecentSearch(c, "C"); data.clearRecentSearches(c);
    expect([data.listRecentSearches(a).map((x) => x.q), data.listRecentSearches(b).map((x) => x.q)]).toEqual([["A"], ["B"]]);
    data.setBoardPrefs(a, "made", { sort: "random", seed: 1 }); data.setBoardPrefs(b, "made", { sort: "oldest", seed: 2 });
    expect([data.getBoardPrefs(c, "made").sort, data.getBoardPrefs(a, "made").seed, data.getBoardPrefs(b, "made").seed]).toEqual(["custom", 1, 2]);

    const aa = new data.AgentStore(a), bb = new data.AgentStore(b), cc = new data.AgentStore(c);
    const chat = aa.createConversation("library", "A chat"), other = bb.createConversation("library", "B chat");
    aa.appendMessage({ conversationId: chat.id, role: "user", text: "A secret" }); bb.appendMessage({ conversationId: other.id, role: "user", text: "B secret" });
    expect([cc.getConversation(chat.id), bb.getConversation(chat.id), cc.listMessages(chat.id), aa.listConversations("library").map((x) => x.title), bb.listConversations("library").map((x) => x.title)]).toEqual([null, null, [], ["A chat"], ["B chat"]]);
    expect(() => cc.appendMessage({ conversationId: chat.id, role: "user", text: "no" })).toThrow();
    aa.setClaudeSession(chat.id, "00000000-0000-4000-8000-000000000001");
    expect(cc.claudeSession(chat.id)).toBeNull();
    aa.putJob(makeJob({ id: jid, prompt: "A job", itemId: `u_${hex32("e")}` })); bb.putJob(makeJob({ id: jid, prompt: "B job", itemId: `u_${hex32("e")}` }));
    expect([cc.getJob(jid), aa.getJob(jid)?.prompt, bb.listOpenJobs().map((x) => x.prompt), cc.listOpenJobs()]).toEqual([null, "A job", ["B job"], []]);
    aa.recordSpend(jid, "mock", 3, "2026-12-08"); bb.recordSpend(jid, "mock", 7, "2026-12-08");
    expect(() => cc.putJob(makeJob({ id: jid, prompt: "wrong", itemId: `u_${hex32("e")}` }))).toThrow();
    expect([aa.spentOn("2026-12-08"), aa.spentOn("2026-12-08", "mock"), bb.reserveSpend(`g_${hex32("b")}`, "mock", 1, "2026-12-08", 10), bb.spentOn("2026-12-08")]).toEqual([3, 3, false, 7]);
    cc.refundSpend(jid);
    expect(aa.spentOn("2026-12-08")).toBe(3);

    const maS = new data.MakeStore(a), mbS = new data.MakeStore(b);
    a.registerCanvas("same", "Fixture"); b.registerCanvas("same", "Fixture");
    const ma = maS.ensure({ canvasId: "same", frameId: "same", makeType: "site", title: "A" }), mb = mbS.ensure({ canvasId: "same", frameId: "same", makeType: "site", title: "B" });
    expect([ma.id === mb.id, maS.byFrame("same", "same")?.title, maS.get(mb.id), maS.list().map((x) => x.title)]).toEqual([false, "A", null, ["A"]]);
    maS.update(ma.id, { status: "saved", itemId: id }); mbS.update(mb.id, { status: "saved", itemId: bid });
    expect(maS.madeItemIds()).toEqual([id]);
    data.addMakeVersion(a, ma.id, 1, "fixture", { a: 1 });
    expect([data.listMakeVersions(b, ma.id), data.getMakeVersion(b, ma.id, 1), data.getMakeVersion(a, ma.id, 1)?.json]).toEqual([[], null, { a: 1 }]);
    expect(() => maS.update(ma.id, { itemId: bid })).toThrow();
    expect(() => data.addMakeVersion(b, ma.id, 1, "fixture", {})).toThrow();
    const ra = data.createRenderJob(a, ma.id);
    expect([data.getRenderJob(b, ra.id), data.getRenderJob(c, ra.id), data.latestRenderJob(b, ma.id), data.activeRenderJob(b)]).toEqual([null, null, null, null]);
    data.setRenderProgress(c, ra.id, 0.7);
    expect([data.getRenderJob(a, ra.id)?.progress, data.finishRenderJob(b, ra.id), data.getRenderJob(a, ra.id)?.status]).toEqual([0, null, "queued"]);
    db.prepare("INSERT INTO canvases VALUES ('b','foreign','Foreign','owner',?,NULL)").run(now);
    expect(() => maS.ensure({ canvasId: "foreign", frameId: "same", makeType: "site", title: "A" })).toThrow();

    const x = data.createCredential(a, { kind: "extension", name: "A", scopes: ["capture:write"] }), y = data.createCredential(b, { kind: "extension", name: "B", scopes: ["capture:write"] });
    expect([data.listCredentials(a, "extension").map((t) => t.name), data.listCredentials(c, "extension"), data.verifyCredential(b, x.token, "extension"), data.verifyCredential(a, x.token, "extension")?.id, data.revokeCredential(c, x.credential.id)]).toEqual([["A"], [], null, x.credential.id, false]);
    data.reserveCredentialBytes(a, x.credential.id, 5, 100); data.reserveCredentialBytes(b, y.credential.id, 9, 100);
    data.releaseCredentialBytes(c, x.credential.id, 5);
    expect([data.credentialBytesToday(b, x.credential.id), data.credentialBytesToday(a, x.credential.id), data.credentialBytesToday(c, x.credential.id), data.touchCredential(b, x.credential.id)]).toEqual([0, 5, 0, null]);
  });

  it("covers every ledger tenant table", () => {
    const ledger = ["boards", "saves", "items", "memberships", "favorites", "agent_conversations", "agent_messages", "generation_jobs", "generation_spend", "makes", "make_versions", "render_jobs", "pills", "recent_searches", "board_prefs", "credentials", "credential_usage"].sort();
    expect([...covered].sort()).toEqual(ledger);
    expect(Object.keys(TENANT_TABLES).sort()).toEqual(ledger);
  });
});

function scopeIsRequiredAtCompileTime() {
  // @ts-expect-error a Store cannot be constructed without a scope
  new data.Store();
  // @ts-expect-error the shared repository requires an explicit scope
  data.getStore();
}
