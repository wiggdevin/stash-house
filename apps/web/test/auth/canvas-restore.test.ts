// @vitest-environment node
// Who may list and restore deleted canvases with Google sign-in: whoever may delete one, in that workspace only.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => page.headers }));

import { checkSyncGrant, getIdentityStore, getStore } from "@stash/data";
import CanvasListPage from "@/app/(library)/(browse)/canvas/page";
import * as grants from "@/app/api/canvases/[canvasId]/sync-grant/route";
import * as restores from "@/app/api/canvases/[canvasId]/restore/route";
import * as one from "@/app/api/canvases/[canvasId]/route";
import * as canvases from "@/app/api/canvases/route";
import * as deleted from "@/app/api/deleted-canvases/route";
import { googleReq as req, setupGoogleWorkspace } from "./harness";

let owner: string, ownerId: string, member: string;
beforeEach(() => { ({ owner, ownerId, member } = setupGoogleWorkspace("data-canvas-restore")); });
afterEach(() => vi.unstubAllEnvs());

const ctx = (canvasId: string) => ({ params: Promise.resolve({ canvasId }) });
const create = (id: string, title: string, ws = "personal") => canvases.POST(req("/api/canvases", owner, "POST", { id, title }, ws));
const remove = (id: string, who: string | undefined, ws = "personal") => one.DELETE(req(`/api/canvases/${id}`, who, "DELETE", undefined, ws), ctx(id));
const list = (who: string | undefined, ws = "personal") => deleted.GET(req("/api/deleted-canvases", who, "GET", undefined, ws));
const restore = (id: string, who: string | undefined, ws = "personal") => restores.POST(req(`/api/canvases/${id}/restore`, who, "POST", undefined, ws), ctx(id));
const grant = async (id: string) => { const res = await grants.POST(req(`/api/canvases/${id}/sync-grant`, owner, "POST"), ctx(id)); return { status: res.status, token: ((await res.json()) as { token?: string }).token ?? "" }; };
const ids = async (res: Response) => ((await res.json()) as { canvases: { id: string }[] }).canvases.map((c) => c.id);
const valid = (token: string) => checkSyncGrant(getIdentityStore(), token, "google") !== null;

it("lists a deleted canvas in a fresh GET and restores the same one, with a new sync grant in place of the revoked one", async () => {
  expect((await create("plan", "Spring plan")).status).toBe(201);
  const store = getStore({ workspaceId: "personal", userId: ownerId }), before = store.listCanvasSummaries();
  const old = await grant("plan");
  expect([old.status, valid(old.token)]).toEqual([200, true]);
  expect((await remove("plan", owner)).status).toBe(200);
  expect([valid(old.token), (await grant("plan")).status]).toEqual([false, 404]);

  const listed = (await (await list(owner)).json()) as { canvases: Record<string, unknown>[] };
  expect(listed.canvases).toEqual([{ ...before[0], deletedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }]);

  const back = await restore("plan", owner);
  expect([back.status, await back.json()]).toEqual([200, { canvas: before[0] }]);
  expect([store.listCanvasSummaries(), await ids(await list(owner))]).toEqual([before, []]);
  const fresh = await grant("plan");
  expect([fresh.status, valid(fresh.token), valid(old.token)]).toEqual([200, true, false]);
  // Live already (a second press, another tab): the same answer, nothing more to do.
  const again = await restore("plan", owner);
  expect([again.status, await again.json()]).toEqual([200, { canvas: before[0] }]);
});

it("refuses everyone who may not delete, and another workspace sees and restores nothing", async () => {
  await create("plan", "Spring plan");
  // The rule is the delete's own: the same people get the same refusals.
  expect([(await remove("plan", undefined)).status, (await remove("plan", member)).status, (await remove("plan", owner, "other")).status]).toEqual([401, 403, 404]);
  expect((await remove("plan", owner)).status).toBe(200);
  expect([(await list(undefined)).status, (await list(member)).status, (await list(member, "other")).status]).toEqual([401, 403, 403]);
  expect([(await restore("plan", undefined)).status, (await restore("plan", member)).status, (await restore("plan", member, "other")).status]).toEqual([401, 403, 403]);

  expect([await ids(await list(owner, "other")), (await restore("plan", owner, "other")).status]).toEqual([[], 404]);
  // A canvas of the other workspace with the same id is its own: restoring it there leaves this one deleted.
  await create("plan", "Their plan", "other");
  await remove("plan", owner, "other");
  expect((await restore("plan", owner, "other")).status).toBe(200);
  expect([await ids(await list(owner)), await ids(await list(owner, "other"))]).toEqual([["plan"], []]);
  expect([(await restore("no-such", owner)).status, (await restore("bad id!", owner)).status]).toEqual([404, 404]);
});

it("offers the list on the canvas page to the owner only", async () => {
  const offered = async (who: string) => { page.headers = req("/canvas", who).headers; return (await CanvasListPage()).props.canRestore; };
  expect([await offered(owner), await offered(member)]).toEqual([true, false]);
});
