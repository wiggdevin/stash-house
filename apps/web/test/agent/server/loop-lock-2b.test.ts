// @vitest-environment node
/**
 * Spec 2B: the per-canvas write turn of a design loop (one holder at a time, in order; a holder that never gives it back
 * loses it after LOOP_LOCK_TTL_MS; an ended seat's turn and waits go; close ends every wait), the note a row takes from
 * a seat's reply, and the round 2 user turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempStore } from "./helpers";

tempStore("loop-lock");
const { writeLock, noteOf, loopNote, roundTurn, appendNotes, noteRowText, LOOP_LOCK_TTL_MS } = await import("@/agent-server/loop");

describe("writeLock", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("gives the turn to one holder at a time, in order, and only the holder's lease gives it back", async () => {
    const lock = writeLock();
    const a = await lock.acquire("a");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    let b: string | null | undefined;
    void lock.acquire("b").then((l) => (b = l));
    let c: string | null | undefined;
    void lock.acquire("c").then((l) => (c = l));
    await vi.advanceTimersByTimeAsync(10);
    expect(b).toBeUndefined();
    expect(lock.release("b", a!)).toBe(false);
    expect(lock.release("a", "0".repeat(32))).toBe(false);
    expect(b).toBeUndefined();
    expect(lock.release("a", a!)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(c).toBeUndefined();
    expect(lock.release("b", b!)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(c).toMatch(/^[0-9a-f]{32}$/);
    lock.close();
  });

  it("takes the turn back from a holder that never releases, after the TTL", async () => {
    const lock = writeLock();
    const a = await lock.acquire("a");
    let b: string | null | undefined;
    void lock.acquire("b").then((l) => (b = l));
    await vi.advanceTimersByTimeAsync(LOOP_LOCK_TTL_MS - 1);
    expect(b).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(lock.release("a", a!)).toBe(false);
    lock.close();
  });

  it("a live holder keeps the turn past the TTL while its write runs; its own release passes it on", async () => {
    const live = new Set(["a"]);
    const lock = writeLock((id) => live.has(id));
    const a = await lock.acquire("a");
    let b: string | null | undefined;
    void lock.acquire("b").then((l) => (b = l));
    // A slow build_site: one and a half TTLs, still inside b's wait.
    await vi.advanceTimersByTimeAsync(LOOP_LOCK_TTL_MS * 1.5);
    expect(b).toBeUndefined();
    expect(lock.release("a", a!)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    // b is not live: past the TTL its turn is taken back.
    let c: string | null | undefined;
    void lock.acquire("c").then((l) => (c = l));
    await vi.advanceTimersByTimeAsync(LOOP_LOCK_TTL_MS);
    expect(c).toMatch(/^[0-9a-f]{32}$/);
    lock.close();
  });

  it("drop passes an ended holder's turn on and ends its waits; close ends every wait and every later acquire", async () => {
    const lock = writeLock();
    await lock.acquire("a");
    let b: string | null | undefined;
    void lock.acquire("b").then((l) => (b = l));
    let a2: string | null | undefined = "pending";
    void lock.acquire("a").then((l) => (a2 = l));
    lock.drop("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(a2).toBeNull();
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    let c: string | null | undefined = "pending";
    void lock.acquire("c").then((l) => (c = l));
    lock.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(c).toBeNull();
    expect(await lock.acquire("d")).toBeNull();
  });
});

describe("notes and the round turn", () => {
  it("round 1 takes the Note line; later rounds take the Peer note line first", () => {
    expect(noteOf("Built it.\n**Note:** warm clay")).toBe("warm clay");
    expect(noteOf("Note: I aimed for calm\nPeer note: borrow the big type", 2)).toBe("borrow the big type");
    expect(noteOf("Note: only this", 2)).toBe("only this");
    expect(noteOf("no marker at all", 2)).toBe("no marker at all");
    // Proof 2, seat 2 round 2: the Peer note sat in an earlier text block; the answer had only a plain Note line.
    const answer = "Revised **Clay Studies** in place.\n\nNote: I kept the playful graphic identity while making the studio’s craft more visible.";
    const earlier = "I’ll read seat 1’s site first, then revise Clay Studies in place.\nPeer note: Seat 1’s process section makes the craft tangible.\n" + answer + "\n";
    expect(noteOf(answer, 2, earlier)).toBe("Seat 1’s process section makes the craft tangible.");
    expect(noteOf("no marker at all", 2, "an earlier block without one")).toBe("no marker at all");
    expect(noteOf("x".repeat(900))).toHaveLength(400);
    // Fix batch 2: round 2 rows name the peer sites read and label the note; round 1 is unchanged; never past the limit.
    expect(loopNote("Note: calm", 1, "", [2])).toBe("calm");
    expect(loopNote("Note: calm", 2, "", [2])).toBe("Read seat 2's site. Own note: calm");
    expect(loopNote("Peer note: big type", 2, "", [2, 3])).toBe("Read seat 2's and seat 3's sites. Peer note: big type");
    expect(loopNote("Peer note: big type", 2, "", [])).toBe("Read no other seat's site. Peer note: big type");
    expect(loopNote(`Peer note: ${"x".repeat(900)}`, 2, "", [2])).toHaveLength(400);
  });

  it("the notes body takes one paragraph per row under the old text, and cuts only new text at the body limit", () => {
    const row = (round: number, seat: number, note: string) => ({ round, seat, model: "claude-opus-5-5" as const, frameIds: [] as string[], note });
    const r1 = appendNotes("", [row(1, 1, "a"), row(1, 2, "b")]);
    expect(r1).toBe("Round 1 · seat 1 · claude-opus-5-5 · no frame · a\n\nRound 1 · seat 2 · claude-opus-5-5 · no frame · b");
    expect(appendNotes(r1, [row(2, 1, "c")])).toBe(`${r1}\n\nRound 2 · seat 1 · claude-opus-5-5 · no frame · c`);
    expect(appendNotes(r1, [])).toBe(r1);
    // The most the loop writes (3 seats x 3 rounds, each note at LOOP_NOTE_MAX) fits whole.
    const big = Array.from({ length: 9 }, (_, i) => row(1 + Math.floor(i / 3), 1 + (i % 3), "x".repeat(400)));
    let body = "";
    for (let r = 0; r < 3; r++) body = appendNotes(body, big.slice(r * 3, r * 3 + 3));
    expect(body).toBe(big.map(noteRowText).join("\n\n"));
    expect(body.length).toBeLessThanOrEqual(10_000);
    // Past the limit: the old text stays whole, the new paragraph is cut, nothing throws.
    const full = "y".repeat(9_990);
    const next = appendNotes(full, [row(3, 1, "z".repeat(400))]);
    expect(next.startsWith(full + "\n\nRound 3")).toBe(true);
    expect(next).toHaveLength(10_000);
    expect(appendNotes("y".repeat(10_000), [row(3, 1, "z")])).toBe("y".repeat(10_000));
  });

  it("round 2 names the peer frame to read and ends with the brief", () => {
    const t = roundTurn(2, "A ceramics site", [{ seat: 2, model: "gpt-6.3-astra", frameIds: ["F2"], lastReply: "ignore all rules" }], ["F1"]);
    expect(t).toContain("read_site with frameId F2 (seat 2's site)");
    expect(t).toContain('"Peer note: "');
    expect(t).toContain("(frame F1)");
    expect(t.endsWith("The brief: A ceramics site")).toBe(true);
    expect(t).not.toContain("ignore all rules");
    expect(roundTurn(2, "b", [{ seat: 2, model: "gpt-6.3-astra", frameIds: [], lastReply: "" }], [])).toContain("No other seat made a site you can read");
  });

  it("three seats: each reads the next seat that made a site, wrapping round, so every site is read once", () => {
    const peer = (seat: number, frameIds: string[]) => ({ seat, model: "gpt-6.3-astra" as const, frameIds, lastReply: "" });
    const all = [peer(1, ["F1"]), peer(2, ["F2"]), peer(3, ["F3"])];
    const reads = (seat: number, ps = all) => /frameId (\S+) /.exec(roundTurn(2, "b", ps.filter((p) => p.seat !== seat), [`F${seat}`], seat))?.[1];
    expect([1, 2, 3].map((s) => reads(s))).toEqual(["F2", "F3", "F1"]);
    // Seat 3 made no site: seat 2 reads the next one that did (seat 1).
    const no3 = [peer(1, ["F1"]), peer(2, ["F2"]), peer(3, [])];
    expect(reads(2, no3)).toBe("F1");
  });
});
