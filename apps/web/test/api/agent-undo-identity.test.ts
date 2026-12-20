// @vitest-environment node
// #11's row identities (1825ed0) as evidence in a pending put-back: the undo route replays a put-back only when every
// kit member and pick it names, and every kit member, pick and favorite it lists as a known dependent, carries one.
import { describe, expect, it } from "vitest";
import type { StoreAgentChange } from "@stash/schema";
import { carriesRowIdentities } from "@/app/api/agent/undo/put-back-identity";

const ID = "0123456789abcdef0123456789abcdef", OTHER = "fedcba9876543210fedcba9876543210";
const member = (identity?: string) => ({ kitId: "kit1", itemId: "item1", part: null, role: "member", order: "a0", createdBy: "u1", ...(identity === undefined ? {} : { identity }) });
const pick = (identity?: string) => ({ canvasId: "cv1", itemId: "item2", part: null, role: null, ord: 0, createdAt: "2026-12-20T00:00:00.000Z", ...(identity === undefined ? {} : { identity }) });
/** The parts of a put-back the check reads; the rest of a stored change does not bear on it. */
function putBack(rows: { memberships?: unknown[]; picks?: unknown[] }, dependents?: string[]): StoreAgentChange {
  return {
    rows: { boards: [], items: [], saves: [], chromes: [], memberships: rows.memberships ?? [], picks: rows.picks ?? [] },
    ...(dependents ? { knownDependents: [{ entity: "item", id: "item1", dependents }] } : {}),
  } as unknown as StoreAgentChange;
}

describe("carriesRowIdentities", () => {
  it("takes a put-back from 1825ed0 on: each kit member and pick, written back or left by the undo, and each such dependent has one", () => {
    expect(carriesRowIdentities(putBack({
      memberships: [{ before: member(ID), after: null }, { before: null, after: member(OTHER) }, { before: member(ID), after: member(ID) }],
      picks: [{ before: pick(OTHER), after: null }, { before: null, after: pick(ID) }],
    }, [`member:kit1\u0000item1\u0000#${ID}`, `pick:cv1\u0000item1\u0000#${OTHER}`, `favorite:u1#${ID}`, "save:s1", "item:i2", "cover:b1"]))).toBe(true);
  });

  it("takes a put-back with no kit member, pick or such dependent: nothing there to tell apart", () => {
    expect(carriesRowIdentities(putBack({}))).toBe(true);
    expect(carriesRowIdentities(putBack({}, ["save:s1", "item:i2", "cover:b1"]))).toBe(true);
  });

  it("refuses an earlier put-back: a kit member or pick without an identity, before or after", () => {
    for (const rows of [
      { memberships: [{ before: member(), after: null }] },
      { memberships: [{ before: member(ID), after: member() }] },
      { picks: [{ before: null, after: pick() }] },
      { picks: [{ before: pick(), after: pick(ID) }] },
      { memberships: [{ before: member(ID), after: null }], picks: [{ before: pick(), after: null }] },
    ]) expect(carriesRowIdentities(putBack(rows))).toBe(false);
  });

  it("refuses an identity that is not one (row-identity.ts makes 32 lowercase hex characters)", () => {
    for (const bad of ["", ID.toUpperCase(), ID.slice(1), `${ID}0`, "-"]) expect(carriesRowIdentities(putBack({ picks: [{ before: pick(bad), after: null }] }))).toBe(false);
  });

  it("refuses an earlier put-back's dependents: tagged with an arrival number, `-` or nothing", () => {
    for (const tag of ["favorite:u1#-", "favorite:u1#7", "favorite:u1", `member:kit1\u0000item1\u0000#3`, `pick:cv1\u0000item1\u0000`, `pick:cv1\u0000item1\u0000#${ID.toUpperCase()}`]) {
      expect(carriesRowIdentities(putBack({}, [`favorite:u2#${ID}`, tag]))).toBe(false);
    }
  });
});
