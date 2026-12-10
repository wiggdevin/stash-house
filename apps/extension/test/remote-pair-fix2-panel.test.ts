// Saver remote pair, fix batch 2, the panel side (items 5 and 7): the real panel.ts on a small fake DOM
// (test/panel-harness.ts). The worker is a test function; its replies have the shape sw.ts sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gate } from "./remote-harness.ts";
import { panel, settle } from "./panel-harness.ts";

const REMOTE = "https://stash.example.test:5690";
const NO_ACCESS = "Saver has no access to stash.example.test:5690 in Chrome. Allow it again, or Cancel.";
const ok = (data: unknown) => ({ ok: true, data });
const pendingStatus = (noAccess: boolean) => ({ paired: false, server: REMOTE, defaultBoardId: null, pairing: { userCode: "ABCD-EF23", expiresAt: "2027-01-01T00:00:00Z" }, hover: false, ...(noAccess ? { noAccess: true, note: NO_ACCESS } : {}) });

// --- Item 5: access lost while the panel is open ------------------------------------------------------------------------

test("item 5: a poll that fails for lack of Chrome access refreshes the status: the Allow row appears without reopening", async () => {
  let lost = false;
  const p = await panel({
    worker: (m) => {
      if (m.type === "status") return ok(pendingStatus(lost));
      if (m.type === "pollPair") return { ok: false, error: NO_ACCESS, status: 0, noServerAccess: true };
      return ok({});
    },
  });
  assert.equal(p.$(".access"), null, "access is there at first");
  assert.match(p.text(), /Waiting for approval/);
  lost = true; // the person removed the site access in Chrome while the panel is open
  await p.tickPoll();
  assert.ok(p.$(".access"), p.text());
  assert.match(p.text(), /Allow Saver to reach stash\.example\.test:5690/);
  assert.equal(p.sent.filter((m) => m.type === "status").length, 2);
});

test("item 5: a data read that fails for lack of Chrome access refreshes the status: the Allow row replaces the boards", async () => {
  let lost = false;
  const p = await panel({
    worker: (m) => {
      if (m.type === "status") return ok({ paired: true, server: REMOTE, defaultBoardId: null, pairing: null, hover: false, ...(lost ? { noAccess: true, note: "Saver has no access to stash.example.test:5690 in Chrome. Allow it to go on." } : {}) });
      if (m.type === "boards") return ok([{ id: "b1", title: "Board", count: 1 }]);
      if (m.type === "recent") return ok([]);
      if (m.type === "createBoard") return { ok: false, error: "Saver has no access to stash.example.test:5690 in Chrome. Allow it to go on.", status: 0, noServerAccess: true };
      return ok({});
    },
  });
  assert.equal(p.$(".access"), null);
  lost = true;
  const title = p.app.querySelectorAll("input").find((i) => (i as unknown as { ariaLabel?: string }).ariaLabel === "New board title")!;
  title.value = "New";
  const add = p.app.querySelectorAll("button").find((b) => b.textContent === "Add")!;
  await add.onclick!();
  await settle();
  assert.ok(p.$(".access"), p.text());
});

test("item 5 control: a failure that is not about server access does not refresh in a loop", async () => {
  let statusReads = 0;
  const p = await panel({
    worker: (m) => {
      if (m.type === "status") return (statusReads++, ok(pendingStatus(false)));
      if (m.type === "pollPair") return { ok: false, error: "Stash House did not answer", status: 0 };
      return ok({});
    },
  });
  await p.tickPoll();
  assert.equal(statusReads, 1);
  assert.match(p.text(), /Stash House did not answer/);
});

// --- Item 7: the typed address stays through Chrome's dialog, a denial and a failure ----------------------------------

const unpaired = () => ok({ paired: false, server: "http://127.0.0.1:5340", defaultBoardId: null, pairing: null, hover: false });
const type = (p: Awaited<ReturnType<typeof panel>>, v: string) => {
  const input = p.$("#server")!;
  input.value = v;
  input.oninput?.();
};

test("item 7: the typed address stays in the field while Chrome's dialog is open and after Deny", async () => {
  const dialog = gate<boolean>();
  const p = await panel({ worker: (m) => (m.type === "status" ? unpaired() : ok({})), request: () => dialog.wait });
  type(p, "https://new.example.test");
  await p.$("#pair")!.onclick!();
  await settle();
  assert.equal(p.$("#server")!.value, "https://new.example.test", "while the request is busy");
  dialog.open(false);
  await settle();
  assert.match(p.text(), /Chrome did not allow Saver to reach new\.example\.test/);
  assert.equal(p.$("#server")!.value, "https://new.example.test", "after Deny");
});

test("item 7: the typed address stays after the worker refuses the pairing", async () => {
  const p = await panel({ worker: (m) => (m.type === "status" ? unpaired() : m.type === "pair" ? { ok: false, error: "Stash House did not answer", status: 0 } : ok({})) });
  type(p, "https://new.example.test");
  await p.$("#pair")!.onclick!();
  await settle();
  assert.match(p.text(), /Stash House did not answer/);
  assert.equal(p.$("#server")!.value, "https://new.example.test");
});

test("item 7 control: with nothing typed, the field shows the stored server", async () => {
  const p = await panel({ worker: (m) => (m.type === "status" ? unpaired() : ok({})) });
  assert.equal(p.$("#server")!.value, "http://127.0.0.1:5340");
});
