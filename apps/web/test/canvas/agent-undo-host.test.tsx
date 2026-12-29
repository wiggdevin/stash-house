import { createCanvasDoc, ops } from "@stash/doc";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AGENT_RUN_EVENT, type AgentRunNotice } from "@/canvas/agent-undo";
import { flush, pickNode, placeCard, redoKey, renderHost, stubFetch, undoKey } from "./helpers";

// Cmd-Z on the canvas takes the agent's run when that is the newest change, and the person's own change otherwise.

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Cmd-Z and the agent's run", () => {
  it("undoes the run's receipt once, then the person's own move", async () => {
    const posted: unknown[] = [];
    stubFetch({}, (url, init) => {
      if (!url.includes("/api/agent/undo")) return undefined;
      posted.push(JSON.parse(String(init?.body)));
      // the server's revert arrives over the socket
      const server = new Y.Doc(); server.getMap("meta").set("reverted", true);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
      return Response.json({ ok: true, undone: true, summary: "Undid 1 change" });
    });
    const doc = createCanvasDoc(), a = placeCard(doc, 0, 0, { width: 200, height: 200 });
    const { host } = renderHost(doc);
    pickNode(`canvas-node-${a}`); fireEvent.keyDown(host, { key: "ArrowRight" });
    const left = () => ops.listItemNodes(doc)[0]!.left;
    const notice = (n: object) => act(() => { window.dispatchEvent(new CustomEvent<AgentRunNotice>(AGENT_RUN_EVENT, { detail: { canvasId: "test", run: 1, ...n } as AgentRunNotice })); });
    notice({ phase: "start" }); notice({ phase: "receipt", receiptId: "rec_1", canvas: "test" }); notice({ phase: "end" });

    undoKey(host); await flush();
    expect([posted, left()]).toEqual([[{ receiptId: "rec_1" }], 10]);
    redoKey(host);
    expect(left()).toBe(10);
    undoKey(host); await flush();
    expect([posted.length, left()]).toEqual([1, 0]);
  });
});
