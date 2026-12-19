// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import type { SetupPlan, SetupReplies } from "@/contracts/workspace-setup";
import { BASE, post } from "../server/helpers";

const lib = mkdtempSync(join(dirname(process.env.STASH_DB!), "setup-library-"));
const kit = { id: "kit-14", title: "Sample kit", packetType: "brand", source: "fixture", sourceUrl: "", tags: [] };
const packet = join(lib, "packets", kit.id);
mkdirSync(packet, { recursive: true });
const writeKit = (palette: string[]) => writeFileSync(join(packet, "packet.json"), JSON.stringify({ ...kit, board: "", cover: "cover.png", summary: "Sample", assets: [], rights: FIXTURES.palette.rights, palette: palette.map((hex) => ({ hex })) }));
writeKit(["#223344"]);
writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [{ ...kit, packet: "packets/" + kit.id, boards: [], kind: "image", file: "cover.png", remote: null, poster: null, width: 100, height: 100 }] }));
vi.stubEnv("STASH_DATA_HOME", lib); vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open");

const { buildUserItem, ensurePersonalOwner, getIdentityStore, getStore } = await import("@stash/data");
const { CreateItemInputSchema } = await import("@stash/schema");
const { CREATE_INPUTS } = await import("@stash/schema/fixtures");
const { GET, POST } = await import("@/app/api/agent/connect/route");
const { POST: mcp } = await import("@/app/api/agent/connect/mcp/route");
const scope = ensurePersonalOwner(getIdentityStore());
let store = getStore(scope);
const endpoint = "/api/agent/connect";
afterAll(() => { store.close(); vi.unstubAllEnvs(); });

function scenario() {
  const cookie = GET(new Request(BASE + endpoint)).headers.get("set-cookie")!.split(";")[0]!;
  const request = (body: object) => POST(post(endpoint, body, { cookie }));
  const send = async <K extends keyof SetupReplies>(action: K, fields: object = {}): Promise<SetupReplies[K]> => {
    const res = await request({ action, ...fields });
    expect(res.status, action).toBe(200); expect(res.headers.get("cache-control")).toBe("no-store");
    return res.json();
  };
  const items = Array.from({ length: 5 }, (_, i) => store.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.palette, title: "Palette " + i }))));
  const source = store.createBoard({ title: "Original references" }), sourceSaves = store.addSaves(source.id, items.map((x) => x.id));
  const [part] = store.addSaves(source.id, [items[0]!.id], "swatches");
  sourceSaves.splice(1, 0, part!);
  const plan: SetupPlan = { agentName: "Fixture", client: "codex", boardTitle: "Spring references", canvasTitle: "Spring layout", picks: sourceSaves.map(({ id, itemId, part: pt }) => ({ sourceSaveId: id, itemId, part: pt })) };
  async function approve(expectedTitles = ["Palette 0", "Palette 0", "Palette 1", "Palette 2", "Palette 3", "Palette 4"]) {
    const { preview } = await send("setupPreview", { plan });
    expect(preview.plan).toEqual(plan); expect(preview.titles).toEqual(expectedTitles);
    const { setup, token } = await send("setupApprove", { requestId: preview.requestId });
    let id = 0;
    const run = () => mcp(post(endpoint + "/mcp", { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "setup_workspace", arguments: {} } }, { authorization: "Bearer " + token, accept: "application/json, text/event-stream" }));
    return { requestId: setup.requestId, run };
  }
  return { approve, send, request, source, plan, part: part! };
}
const rows = () => ({ boards: store.listBoards().map((b) => [b.id, store.listSaves(b.id)]), canvases: store.listCanvases() });

it("replays a 6-pick approval after a lost reply, preserves source saves, leaves canvas blank, and rolls back on SQLite error", async () => {
  const { approve, send, plan, source } = scenario(), original = store.listSaves(source.id), before = rows();
  const { run, requestId } = await approve(); expect(rows()).toEqual(before);
  const lost = await run(); expect(lost.status).toBe(200); await lost.body?.cancel();
  const after = rows();
  expect(after.boards).toHaveLength(before.boards.length + 1); expect(after.canvases).toHaveLength(before.canvases.length + 1);
  const result = (await send("setupList")).setups.find((s) => s.requestId === requestId)!.result!;
  expect(result).toEqual({ requestId, board: { id: result.board.id, href: "/b/" + result.board.id }, canvas: { id: result.canvas.id, href: "/canvas/" + result.canvas.id }, added: 6, existing: 0 });
  expect(store.listSaves(result.board.id).map((s) => [s.itemId, s.part])).toEqual(plan.picks.map((p) => [p.itemId, p.part]));
  expect(store.listSaves(source.id)).toEqual(original);
  const replay = await (await run()).json();
  expect(replay.result?.structuredContent ?? JSON.parse(replay.result.content[0].text)).toEqual(result); expect(rows()).toEqual(after);
  const syncDb = new DatabaseSync(process.env.STASH_CANVAS_DB!, { readOnly: true });
  try { expect(syncDb.prepare("SELECT count(*) AS n FROM doc_updates").get()?.n).toBe(0); } finally { syncDb.close(); }

  // SQLite trigger failure on 4th save rolls back board, canvas & all saves.
  const s2 = scenario(), b2 = rows(), { run: run2 } = await s2.approve();
  let hit = false; getIdentityStore().db.function("record_fourth_save", () => { hit = true; return 1; });
  getIdentityStore().db.exec(`CREATE TEMP TRIGGER fail_fourth_save BEFORE INSERT ON saves WHEN (SELECT count(*) FROM saves WHERE board_id = NEW.board_id) = 3 BEGIN SELECT record_fourth_save(); SELECT RAISE(ABORT,'Synthetic failure'); END;`);
  try { const r = await run2(); expect(hit).toBe(true); if (r.ok) expect((await r.json()).result?.isError).toBe(true); expect(rows()).toEqual(b2); }
  finally { getIdentityStore().db.exec("DROP TRIGGER fail_fourth_save"); }
});

it("refuses removed part saves, store reopen, and library packet changes before approval or commit", async () => {
  const s1 = scenario(), { run: r1 } = await s1.approve();
  expect(store.removeSaves([s1.part.id])).toBe(1);
  const b1 = rows(), res1 = await r1(); if (res1.ok) expect((await res1.json()).result?.isError).toBe(true); expect(rows()).toEqual(b1);

  for (const phase of ["approval", "commit"] as const) {
    const s = scenario(); s.plan.picks = [{ itemId: kit.id, part: "palette" }]; const orig = rows();
    try {
      if (phase === "approval") {
        const { preview } = await s.send("setupPreview", { plan: s.plan }); writeKit(["#CC4455"]);
        expect((await s.request({ action: "setupApprove", requestId: preview.requestId })).status).toBe(409);
      } else {
        const { run } = await s.approve(["Sample kit"]); writeKit([]);
        expect((await (await run()).json()).result?.isError).toBe(true);
        expect((await s.send("setupList")).setups[0]?.status).toBe("stale");
      }
      expect(rows()).toEqual(orig);
    } finally { writeKit(["#223344"]); }
  }

  // Reopening the store invalidates both waiting and completed grants.
  const waiting = scenario(), { run: unused } = await waiting.approve(), { run: completed } = await scenario().approve();
  expect((await (await completed()).json()).result?.isError).toBeFalsy();
  const before = rows(); store.close(); store = getStore(scope);
  expect((await waiting.send("setupList")).setups[0]?.status).toBe("stale");
  for (const redeem of [unused, completed]) {
    const r = await redeem(); if (r.ok) expect((await r.json()).result?.isError).toBe(true); else expect([401, 403, 404, 409, 410]).toContain(r.status);
    expect(rows()).toEqual(before);
  }
});
