// @vitest-environment node
// Who may read "Closest to your saves" when people sign in with Google: the collection's owner. A teammate does not
// see the collection, and an agent's run may read none of the inspiration routes (its list is lib/auth/run-context.ts).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getIdentityStore, startAgentRun } from "@stash/data";
import { addInspiration } from "@/inspiration/server/service";
import { proxy } from "@/proxy";
import * as boards from "@/app/api/boards/route";
import * as one from "@/app/api/inspiration/[id]/route";
import * as taste from "@/app/api/inspiration/[id]/taste/route";
import { googleReq, setupGoogleWorkspace } from "../auth/harness";

let home: ReturnType<typeof setupGoogleWorkspace>, id: string, token: string;
const runId = "r_" + "c".repeat(32), at = () => ({ params: Promise.resolve({ id }) });
beforeEach(async () => {
  home = setupGoogleWorkspace("taste-auth-test", { withOther: false });
  const scope = { workspaceId: "personal", userId: home.ownerId };
  id = (await addInspiration(scope, { brief: "x", results: [{ source: "Gallery", title: "Find", pageUrl: "https://finds.test/1", imageUrl: "https://finds.test/1.png", tags: [] }] })).collection.id;
  token = startAgentRun(getIdentityStore(), { runId, ...scope, sessionId: home.sessionId, canvasId: null, tools: ["list_boards", "get_board", "search_library", "get_item"] }, 300_000).token;
});
afterEach(() => vi.unstubAllEnvs());
const run = (path: string) => new NextRequest(`http://127.0.0.1:5540${path}`, { headers: { host: "127.0.0.1:5540", "x-stash-agent-run": runId, "x-stash-agent-credential": token } });

it("answers the owner, not a teammate or someone signed out", async () => {
  const path = `/api/inspiration/${id}/taste`, get = async (who?: string) => (await taste.GET(googleReq(path, who), at())).status;
  expect([await get(home.owner), await get(home.member), await get()]).toEqual([200, 404, 401]);
});
it("refuses an agent's run with a valid credential, as the collection itself does", async () => {
  expect([proxy(run("/api/boards")).status, (await boards.GET(run("/api/boards"))).status]).toEqual([200, 200]); // the credential is good
  for (const [path, route] of [[`/api/inspiration/${id}/taste`, taste], [`/api/inspiration/${id}`, one]] as const)
    expect([proxy(run(path)).status, (await route.GET(run(path), at())).status], path).toEqual([403, 403]);
});
