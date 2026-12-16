// Wave 3 audit fixes (2026-12-15), the panel side: the real panel.ts on the fake DOM of test/panel-harness.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { panel, settle } from "./panel-harness.ts";

const ok = (data: unknown) => ({ ok: true, data });

test("neon-extension-r1-8: a poll that comes back after Cancel shows no 'denied or timed out' error", async () => {
  let pairing = true;
  let answer!: (v: unknown) => void;
  const p = await panel({
    worker: (m) => {
      if (m.type === "status") return ok({ paired: false, server: "http://127.0.0.1:5356", defaultBoardId: null, pairing: pairing ? { userCode: "ABCD-EF23", expiresAt: "2027-01-01T00:00:00Z" } : null, hover: false });
      if (m.type === "pollPair") return new Promise((r) => (answer = r)); // the server is slow: this poll is still out
      if (m.type === "cancelPair") return (pairing = false), ok({});
      return ok({});
    },
  });
  assert.match(p.text(), /Waiting for approval/);
  const ticking = p.tickPoll(); // a poll goes out and waits
  await settle();
  (p.$("#cancel-pair")!.onclick as () => unknown)(); // the person cancels while it is out
  await settle();
  answer(ok({ state: "closed" })); // the queued poll ends as closed because of that Cancel
  await ticking;
  await settle();
  assert.doesNotMatch(p.text(), /denied or timed out/, p.text());
});
