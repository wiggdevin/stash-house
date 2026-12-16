// @vitest-environment node
/** Real Connect routes, MCP transport and SQLite on synthetic data. No external client or sync server. */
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
function writeKit(palette: string[]) {
  writeFileSync(join(packet, "packet.json"), JSON.stringify({
    ...kit, board: "", cover: "cover.png", summary: "Sample", assets: [], rights: FIXTURES.palette.rights,
    palette: palette.map(hex => ({ hex })),
  }));
}
writeKit(["#223344"]);
writeFileSync(join(lib, "library.json"), JSON.stringify({
  version: 1, generated: "2026-12-12", boards: [],
  items: [{ ...kit, packet: "packets/" + kit.id, boards: [], kind: "image", file: "cover.png", remote: null, poster: null, width: 100, height: 100 }],
}));
vi.stubEnv("STASH_DATA_HOME", lib);
vi.stubEnv("STASH_ENABLE_BYOA", "1");
vi.stubEnv("STASH_AUTH_MODE", "open");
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
    expect(res.status, action).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return res.json();
  };
  const items = Array.from({ length: 5 }, (_, i) => store.putItem(buildUserItem(
    CreateItemInputSchema.parse({ ...CREATE_INPUTS.palette, title: "Palette " + i }),
  )));
  const source = store.createBoard({ title: "Original references" });
  const sourceSaves = store.addSaves(source.id, items.map(item => item.id));
  const [part] = store.addSaves(source.id, [items[0]!.id], "swatches");
  sourceSaves.splice(1, 0, part!);
  const plan: SetupPlan = {
    agentName: "Fixture", client: "codex", boardTitle: "Spring references", canvasTitle: "Spring layout",
    picks: sourceSaves.map(({ id, itemId, part }) => ({ sourceSaveId: id, itemId, part })),
  };
  async function approve(expectedTitles = ["Palette 0", "Palette 0", "Palette 1", "Palette 2", "Palette 3", "Palette 4"]) {
    const { preview } = await send("setupPreview", { plan });
    expect(preview.plan).toEqual(plan);
    expect(preview.titles).toEqual(expectedTitles);
    const { setup, token } = await send("setupApprove", { requestId: preview.requestId });
    expect(setup.status).toBe("waiting");
    let id = 0;
    const run = () => mcp(post(endpoint + "/mcp", {
      jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "setup_workspace", arguments: {} },
    }, { authorization: "Bearer " + token, accept: "application/json, text/event-stream" }));
    return { requestId: setup.requestId, run };
  }
  return { approve, send, request, source, plan, part: part! };
}

const rows = () => ({
  boards: store.listBoards().map(b => [b.id, store.listSaves(b.id)]),
  canvases: store.listCanvases(),
});

it("replays one six-pick approval after a lost reply, preserves the source and leaves the canvas blank", async () => {
  const { approve, send, plan, source } = scenario();
  const original = store.listSaves(source.id);
  const before = rows();
  const { run, requestId } = await approve();
  expect(rows()).toEqual(before);
  const lost = await run();
  expect(lost.status).toBe(200);
  await lost.body?.cancel(); // The client never receives this result.
  const after = rows();
  expect(after.boards).toHaveLength(before.boards.length + 1);
  expect(after.canvases).toHaveLength(before.canvases.length + 1);
  const { setups } = await send("setupList");
  const result = setups.find(s => s.requestId === requestId)?.result;
  expect(result).toBeTruthy();
  const { board, canvas } = result!;
  expect(result).toEqual({
    requestId, board: { id: board.id, href: "/b/" + board.id },
    canvas: { id: canvas.id, href: "/canvas/" + canvas.id }, added: 6, existing: 0,
  });
  expect(store.getBoard(board.id)).toMatchObject({ title: plan.boardTitle });
  expect(store.listCanvases()).toContainEqual({ id: canvas.id, title: plan.canvasTitle });
  expect(store.listSaves(board.id).map(s => [s.itemId, s.part])).toEqual(plan.picks.map(p => [p.itemId, p.part]));
  expect(store.listSaves(source.id)).toEqual(original);
  const replay = await run();
  expect(replay.status).toBe(200);
  const body = await replay.json();
  expect(body.result?.isError).toBeFalsy();
  expect(body.result?.structuredContent ?? JSON.parse(body.result.content[0].text)).toEqual(result);
  expect(rows()).toEqual(after);
  // The Store creates an empty sync schema at startup. Only the canvas registration should exist.
  const sync = new DatabaseSync(process.env.STASH_CANVAS_DB!, { readOnly: true });
  try {
    expect(sync.prepare("SELECT count(*) AS n FROM doc_updates").get()?.n).toBe(0);
  } finally { sync.close(); }
});

it("rolls back both new objects and all saves if SQLite refuses the fourth save", async () => {
  const { approve } = scenario();
  const before = rows();
  const { run } = await approve();
  let reachedFourthSave = false;
  getIdentityStore().db.function("record_fourth_save", () => { reachedFourthSave = true; return 1; });
  getIdentityStore().db.exec(`
    CREATE TEMP TRIGGER fail_fourth_save BEFORE INSERT ON saves
    WHEN (SELECT count(*) FROM saves WHERE board_id = NEW.board_id) = 3
    BEGIN
      SELECT record_fourth_save();
      SELECT RAISE(ABORT,'Synthetic fourth save failure');
    END;
  `);
  try {
    const res = await run();
    expect(reachedFourthSave).toBe(true);
    if (res.ok) expect((await res.json()).result?.isError).toBe(true);
    expect(rows()).toEqual(before);
  } finally {
    getIdentityStore().db.exec("DROP TRIGGER fail_fourth_save");
  }
});

it("refuses a removed part even when the item and its whole-item save still exist", async () => {
  const { approve, part } = scenario();
  const { run } = await approve();
  expect(store.removeSaves([part.id])).toBe(1);
  const before = rows();
  const res = await run();
  if (res.ok) expect((await res.json()).result?.isError).toBe(true);
  expect(rows()).toEqual(before);
});

it("invalidates both unused and completed approvals if the store reopens and its temporary receipts disappear", async () => {
  const waiting = scenario();
  const { run: unused } = await waiting.approve();
  const { run: completed } = await scenario().approve();
  const first = await completed();
  expect(first.status).toBe(200);
  expect((await first.json()).result?.isError).toBeFalsy();
  const before = rows();
  store.close();
  store = getStore(scope);
  expect(rows()).toEqual(before);
  expect((await waiting.send("setupList")).setups[0]?.status).toBe("stale");
  for (const redeem of [unused, completed]) {
    const result = await redeem();
    if (result.ok) expect((await result.json()).result?.isError).toBe(true);
    else expect([401, 403, 404, 409, 410]).toContain(result.status);
    expect(rows()).toEqual(before);
  }
});

it.each(["approval", "commit"])("refuses a cached library part that changed on disk before %s", async phase => {
  const { plan, send, request, approve } = scenario();
  plan.picks = [{ itemId: kit.id, part: "palette" }];
  const original = rows();
  try {
    if (phase === "approval") {
      const { preview } = await send("setupPreview", { plan });
      writeKit(["#CC4455"]); // Same IDs, different palette.
      expect((await request({ action: "setupApprove", requestId: preview.requestId })).status).toBe(409);
    } else {
      const { run } = await approve(["Sample kit"]);
      writeKit([]); // The approved part no longer exists.
      const res = await run();
      expect((await res.json()).result?.isError).toBe(true);
      expect((await send("setupList")).setups[0]?.status).toBe("stale");
    }
    expect(rows()).toEqual(original);
  } finally {
    writeKit(["#223344"]);
  }
});
