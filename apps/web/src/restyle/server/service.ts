import { randomBytes } from "node:crypto";
import { getStore, keepItem, type Store } from "@stash/data";
import {
  GenProviderSchema, isFinalGenStatus, PAID_RUN_OFF_MESSAGE, RESTYLE_ID, RestyleQuoteItemSchema, RestyleRowSchema, RestyleSetSchema,
  type CreateRestyleInput, type GenErrorCode, type GenJob, type GenSource, type RestyleQuote, type RestyleRow, type RestyleSet, type RestyleSummary, type RetryRestyleInput, type StartRestyleInput, type StoreScope,
} from "@stash/schema";
import { z } from "zod";
import { agentServerConfig, paidRunAllowed } from "@/agent-server/config";
import { localDay } from "@/agent-server/costs";
import { AgentHttpError } from "@/agent-server/errors";
import { jobForApprovalKey, MAX_OPEN_JOBS, nameFromPrompt, recoverOpenJobs, startJob } from "@/agent-server/jobs";
import { resolveSource, snapshotSources } from "@/agent-server/sources";
import { agentGlobals, agentStore } from "@/agent-server/state";
import { JUDGE_SHARING, judgeEnabled } from "./judge";
import { priceRows, requestFor, settingsFor, type StoredQuote } from "./quote";
import { scoreRestyle } from "./score";

/**
 * Restyle sets. Each row is an ordinary remix job with its own approval key; this module only prices rows, waits for
 * the person to approve the total, and then hands the rows to startJob one at a time as places free up.
 *
 * A set changes only through `change`, one synchronous read and write, so nothing here holds a set across an await.
 * Work for a set is listed in `live`; a set with unfinished rows and no live work was cut off by a restart (`settle`).
 */
const LIST_MAX = 200, SLOT_WAIT_MS = 2_000, EPS = 1e-6;
const KeyedItem = RestyleQuoteItemSchema.extend({ key: z.string().nullable(), digests: z.tuple([z.string(), z.string()]).nullable().default(null) });
const StoredSchema = RestyleSetSchema.omit({ quote: true, approval: true, active: true }).extend({
  provider: GenProviderSchema, rows: z.array(RestyleRowSchema),
  quoteGen: z.number().int().nonnegative().default(0),
  quote: z.object({ id: z.string(), createdAt: z.string(), expiresAt: z.string(), notes: z.string().nullable(), judge: z.boolean(), total: z.number(), items: z.array(KeyedItem) }).nullable(),
  /** `used`: credits of rows already sent: their price while they run, then what the provider charged. */
  approval: z.object({ quoteId: z.string(), total: z.number(), approvedAt: z.string(), notes: z.string().nullable(), judge: z.boolean(), items: z.array(KeyedItem.extend({ used: z.number() })) }).nullable(),
});
type Stored = z.infer<typeof StoredSchema>;
type ApprovedItem = NonNullable<Stored["approval"]>["items"][number];

const LIVE = Symbol.for("stash.restyle");
const live = (): Map<string, Set<Promise<void>>> => ((globalThis as { [LIVE]?: Map<string, Set<Promise<void>>> })[LIVE] ??= new Map());
const keyOf = (scope: StoreScope, id: string) => JSON.stringify([scope.workspaceId, scope.userId, id]);
function work(scope: StoreScope, id: string, fn: () => Promise<void>): void {
  const key = keyOf(scope, id), all = live().get(key) ?? new Set<Promise<void>>();
  live().set(key, all);
  const p: Promise<void> = Promise.resolve().then(fn).catch((e: unknown) => console.warn("[restyle] background work stopped:", e instanceof Error ? e.name : "error"))
    .then(() => { all.delete(p); if (!all.size && live().get(key) === all) live().delete(key); });
  all.add(p);
}
/** For tests: resolves when no set has work left. */
export async function settleRestyles(): Promise<void> { while (live().size) await Promise.all([...live().values()].flatMap((s) => [...s])); }

function sets(scope: StoreScope): Store {
  const store = getStore(scope);
  if (!store.hasRestyle()) throw new AgentHttpError(503, "Restyle needs a database migration. Stop Stash House, then run: node tools/workspaces/migrate.mjs --phase restyle --data <folder that holds stash.db> --apply", "internal");
  return store;
}
function parse(body: string | null): Stored | null {
  try { const p = StoredSchema.safeParse(JSON.parse(body ?? "null")); return p.success ? p.data : null; } catch { return null; }
}
const load = (scope: StoreScope, id: string): Stored | null => (RESTYLE_ID.test(id) ? parse(sets(scope).readRestyleSet(id)) : null);
function need(scope: StoreScope, id: string): Stored {
  const s = load(scope, id);
  if (!s) throw new AgentHttpError(404, "unknown restyle set");
  return s;
}
function save(scope: StoreScope, s: Stored): Stored {
  const v = StoredSchema.parse({ ...s, updatedAt: new Date().toISOString() });
  sets(scope).writeRestyleSet({ id: v.id, createdAt: v.createdAt, updatedAt: v.updatedAt, body: JSON.stringify(v) });
  return v;
}
/** Reads, changes and writes a set in one SQLite transaction. null when deleted. */
function change(scope: StoreScope, id: string, fn: (s: Stored) => void): Stored | null {
  if (!RESTYLE_ID.test(id)) return null;
  let result: Stored | null = null;
  const written = sets(scope).updateRestyleSet(id, (body) => {
    const s = parse(body);
    if (!s) throw new AgentHttpError(404, "unknown restyle set");
    fn(s);
    const v = StoredSchema.parse({ ...s, updatedAt: new Date().toISOString() });
    result = v;
    return { updatedAt: v.updatedAt, body: JSON.stringify(v) };
  });
  return written ? result : null;
}
const rowOf = (s: Stored, index: number) => s.rows.find((r) => r.index === index);
const setRow = (s: Stored, index: number, fields: Partial<RestyleRow>) => { const r = rowOf(s, index); if (r) Object.assign(r, fields); };
const pauseQueued = (s: Stored, reason: string) => { for (const r of s.rows) if (r.state === "queued") Object.assign(r, { state: "paused", reason }); };
const refOf = (r: { itemId: string; part: string | null }): GenSource => ({ itemId: r.itemId, part: r.part });
const used = (s: Stored) => (s.approval?.items ?? []).reduce((n, i) => n + i.used, 0);
const usedLive = (scope: StoreScope, s: Stored) => {
  const store = agentStore(scope);
  return (s.approval?.items ?? []).reduce((n, i) => {
    const r = rowOf(s, i.index);
    const live = r?.state === "running" && r.jobId ? store.spendOf(r.jobId) : 0;
    return n + Math.max(i.used, live);
  }, 0);
};
const WORKING: ReadonlySet<string> = new Set(["queued", "running", "scoring"]);
const active = (s: Stored) => s.rows.some((r) => WORKING.has(r.state));

/** Why a price cannot be started now, with the status a start answers with. */
function hold(scope: StoreScope, s: Stored, q: StoredQuote): { status: number; reason: string; code: GenErrorCode | null } | null {
  const cfg = agentServerConfig(), store = agentStore(scope), day = localDay(), spent = store.spentOn(day);
  if (Date.parse(q.expiresAt) <= Date.now()) return { status: 409, reason: "This price has expired. Get a new one.", code: "estimate_changed" };
  if (cfg.provider !== s.provider) return { status: 409, reason: `The image provider changed to ${cfg.provider} since this set was made. Make a new set.`, code: "estimate_changed" };
  if (!paidRunAllowed(cfg)) return { status: 403, reason: PAID_RUN_OFF_MESSAGE, code: "paid_run_off" };
  if (!fits(scope, q.total)) return { status: 402, reason: `This needs ${q.total} credits. ${spent} of today's ${cfg.dailyCap} are used.`, code: "cap_exceeded" };
  return null;
}
function fits(scope: StoreScope, total: number): boolean {
  const cap = agentServerConfig().dailyCap, store = agentStore(scope), day = localDay();
  return total === 0 || (store.spentOn(day) + total <= cap + EPS && store.store.instanceCapAllows(day, total, cap + EPS));
}

function publicQuote(scope: StoreScope, s: Stored, q: StoredQuote): RestyleQuote {
  const cfg = agentServerConfig();
  return {
    id: q.id, createdAt: q.createdAt, expiresAt: q.expiresAt, notes: q.notes, total: q.total, items: q.items.map(({ key: _key, digests: _digests, ...i }) => i),
    spentToday: agentStore(scope).spentOn(localDay()), dailyCap: cfg.dailyCap, fits: fits(scope, q.total), paidRuns: paidRunAllowed(cfg), blocked: hold(scope, s, q)?.reason ?? null,
    sharing: { provider: s.provider === "mock" ? "Nothing is sent to an image provider: this is the built-in stand-in." : `Each layout, the style and the instructions, with your notes, are sent to ${s.provider}, the image provider${s.provider === "kie" ? ", through its upload service kieai.redpandaai.co" : ""}. Asking for this price may already have sent it the instructions and notes.`, judge: q.judge ? JUDGE_SHARING : null },
  };
}
function view(scope: StoreScope, s: Stored): RestyleSet {
  const { quote, approval, quoteGen: _quoteGen, ...rest } = s;
  const a = approval;
  return {
    ...rest,
    quote: quote && publicQuote(scope, s, quote),
    approval: a && { quoteId: a.quoteId, total: a.total, committed: used(s), approvedAt: a.approvedAt },
    active: active(s),
  };
}

export function listRestyles(scope: StoreScope): RestyleSummary[] {
  return sets(scope).listRestyleSets(LIST_MAX).flatMap((body) => {
    const read = parse(body), s = read && settle(scope, read);
    if (!s) return [];
    const count = (state: string) => s.rows.filter((r) => r.state === state).length;
    return [{ id: s.id, createdAt: s.createdAt, updatedAt: s.updatedAt, style: s.style, active: active(s), rows: s.rows.length, done: count("done"), failed: count("failed"), paused: count("paused"), matched: s.rows.filter((r) => r.state === "done" && r.scores?.matches).length, needsApproval: s.quote !== null }];
  });
}
export const getRestyle = (scope: StoreScope, id: string): RestyleSet => view(scope, settle(scope, need(scope, id)));

export async function createRestyle(scope: StoreScope, input: CreateRestyleInput): Promise<RestyleSet> {
  sets(scope);
  const settings = settingsFor(input), notes = input.notes || null, titles = getStore(scope);
  const named = (r: GenSource) => ({ itemId: r.itemId, part: r.part ?? null, title: "" }), style = { ...named(input.style), title: resolveSource(scope, input.style).title };
  const rows = input.layouts.map((l, index): RestyleRow => ({
    index, layout: { ...named(l), title: titles.getItem(l.itemId)?.title ?? "" }, state: "quoted", reason: null, credits: null, jobId: null, resultItemId: null, earlier: [], notes: null, scores: null,
  }));
  // The schema compares references; two different ones can still name the same picture, such as an item and its cover.
  const fileOf = (r: GenSource) => { try { return resolveSource(scope, r).file; } catch { return null; } };
  const files = input.layouts.map(fileOf).filter((f) => f !== null), styleFile = fileOf(input.style);
  if (new Set(files).size !== files.length) throw new AgentHttpError(400, "each layout may be picked once");
  if (styleFile && files.includes(styleFile)) throw new AgentHttpError(400, "the style cannot also be a layout");
  for (const r of rows) if (!r.layout.title) try { r.layout.title = resolveSource(scope, refOf(r.layout)).title; } catch { r.layout.title = r.layout.itemId; }
  const quote = await priceRows(scope, settings, input.style, input.layouts.map((layout, index) => ({ index, layout })), notes), now = new Date().toISOString();
  return view(
    scope,
    save(scope, {
      id: `rs_${randomBytes(8).toString("hex")}`,
      createdAt: now,
      updatedAt: now,
      style,
      notes,
      ...settings,
      rows,
      quoteGen: 0,
      quote,
      approval: null,
    }),
  );
}

const BUSY = "This set is still being made. Wait until every picture has finished.";
export async function retryRestyle(scope: StoreScope, id: string, input: RetryRestyleInput): Promise<RestyleSet> {
  const s = settle(scope, need(scope, id));
  if (active(s)) throw new AgentHttpError(409, BUSY);
  const rows = input.rows.map((index) => {
    const r = rowOf(s, index);
    if (!r) throw new AgentHttpError(422, `this set has no row ${index}`);
    return { index, layout: refOf(r.layout) };
  });
  let myGen = 0;
  const claimed = change(scope, id, (now) => {
    if (active(now)) throw new AgentHttpError(409, BUSY);
    myGen = now.quoteGen + 1;
    now.quoteGen = myGen;
  });
  if (!claimed) throw new AgentHttpError(404, "unknown restyle set");
  const quote = await priceRows(
    scope,
    s,
    refOf(s.style),
    rows,
    input.notes === undefined ? s.notes : input.notes || null,
  );
  const next = change(scope, id, (now) => {
    if (active(now)) throw new AgentHttpError(409, BUSY);
    // Newest pricing request wins, regardless of completion order.
    if (
      now.quoteGen !== myGen ||
      now.quote?.id !== s.quote?.id ||
      now.approval?.quoteId !== s.approval?.quoteId
    ) {
      throw new AgentHttpError(
        409,
        "This set was priced again in the meantime. Read it again.",
        "estimate_changed",
      );
    }
    now.quote = quote;
  });
  if (!next) throw new AgentHttpError(404, "unknown restyle set");
  return view(scope, next);
}

/** Approves the waiting price and starts work. Asking again with the same price changes nothing. */
export function startRestyle(scope: StoreScope, id: string, input: StartRestyleInput): RestyleSet {
  const s = settle(scope, need(scope, id)), q = s.quote;
  if (s.approval?.quoteId === input.quoteId) return view(scope, s);
  if (active(s)) throw new AgentHttpError(409, BUSY);
  if (!q || q.id !== input.quoteId) throw new AgentHttpError(409, "This price was replaced by a newer one. Read the set again.", "estimate_changed");
  if (Math.abs(q.total - input.total) > EPS) throw new AgentHttpError(409, `The total is ${q.total} credits, not ${input.total}. Nothing was started.`, "estimate_changed");
  const no = hold(scope, s, q);
  if (no) throw new AgentHttpError(no.status, no.reason, no.code);
  for (const i of q.items) {
    const r = rowOf(s, i.index)!;
    if (!i.key) { if (r.state === "quoted" || r.state === "paused") Object.assign(r, { state: "failed", reason: i.refused, credits: null }); continue; }
    Object.assign(r, { state: "queued", reason: null, credits: null, jobId: null, earlier: r.resultItemId ? [...r.earlier, r.resultItemId].slice(-50) : r.earlier, resultItemId: null, notes: q.notes, scores: null });
  }
  s.approval = { quoteId: q.id, total: q.total, approvedAt: new Date().toISOString(), notes: q.notes, judge: q.judge, items: q.items.map((i) => ({ ...i, used: 0 })) };
  s.quote = null;
  const saved = save(scope, s);
  work(scope, id, () => pump(scope, id, q.id));
  return view(scope, saved);
}

/** Rows not sent yet never are. A row already sent finishes as an ordinary job, and its picture stays in the library. */
export function deleteRestyle(scope: StoreScope, id: string): { deleted: true; running: number } {
  const s = settle(scope, need(scope, id)), running = s.rows.filter((r) => r.state === "running").length;
  sets(scope).deleteRestyleSet(id);
  return { deleted: true, running };
}

const STOPS_ALL: ReadonlySet<GenErrorCode | null> = new Set<GenErrorCode | null>(["cap_exceeded", "paid_run_off", "provider_auth", "provider_credits"]);
const STOP_REASON: Partial<Record<GenErrorCode, string>> = {
  cap_exceeded: "The day's credit limit was reached before this one was sent.", paid_run_off: "Paid runs were turned off before this one was sent.",
  provider_auth: "The image provider needs a new sign-in before it can make this.", provider_credits: "The image provider account is out of credits.",
};
const AGAIN = "Get a new price to run it.";
const stopReason = (code: GenErrorCode | null) => `${(code && STOP_REASON[code]) ?? "It could not be sent."} ${AGAIN}`;

const slotFree = () => { const g = agentGlobals(); return g.jobs.size + (g.starting ?? 0) < MAX_OPEN_JOBS; };
/** Every generation shares the same places, so a full house is waited out, not failed. */
async function aSlot(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([...agentGlobals().jobs.values(), new Promise<void>((r) => { timer = setTimeout(r, SLOT_WAIT_MS); timer.unref?.(); })]);
  clearTimeout(timer);
}

/** The row was deleted, paused or priced out while its start was being prepared. */
class Withdrawn extends Error {}

async function pump(scope: StoreScope, id: string, quoteId: string): Promise<void> {
  for (;;) {
    if (!slotFree()) { await aSlot(); continue; }
    const s = load(scope, id), a = s?.approval;
    if (!s || !a || a.quoteId !== quoteId) return;
    const item = a.items.find((i) => i.key && rowOf(s, i.index)?.state === "queued");
    if (!item) return;
    const { index } = item, credits = item.credits!, row = rowOf(s, index)!;
    // Each row was priced inside the total. This also stops the rest once a finished row was charged more than its price;
    // rows that are already with the provider by then cannot be called back.
    if (usedLive(scope, s) + credits > a.total + EPS) {
      change(scope, id, (now) => pauseQueued(now, `An earlier picture cost more than its price, so sending this one would go over the ${a.total} credits you approved. ${AGAIN}`));
      return;
    }
    const size = { width: item.width!, height: item.height! };
    // Pricing again and copying the pictures takes a while, so the row is checked once more, and marked as sent, in the
    // same transaction that reserves its credits.
    const onReserve = (made: GenJob) => {
      const now = load(scope, id);
      if (!now || now.approval?.quoteId !== quoteId || rowOf(now, index)?.state !== "queued" || usedLive(scope, now) + credits > now.approval.total + EPS) throw new Withdrawn();
      change(scope, id, (n) => sent(n, index, made));
    };
    let job: GenJob;
    try {
      job = await startJob(scope, {
        ...requestFor(s, refOf(row.layout), refOf(s.style), a.notes, size), maxCredits: credits, provider: s.provider,
        approved: { provider: s.provider, model: s.model, resolution: s.resolution, quality: s.quality, aspect: item.aspect!, sourceCount: 2, credits, key: item.key! },
      }, { requestedBy: "user", onReserve });
    } catch (e) {
      if (e instanceof Withdrawn) continue;
      // startJob throws only before it has reserved credits or sent anything.
      const known = e instanceof AgentHttpError ? e : null;
      if (known?.status === 429) { await aSlot(); continue; }
      if (!known) console.warn("[restyle] a row could not start:", e instanceof Error ? e.name : "error");
      change(scope, id, (now) => {
        if (now.approval?.quoteId !== quoteId || rowOf(now, index)?.state !== "queued") return;
        if (known && STOPS_ALL.has(known.code)) pauseQueued(now, stopReason(known.code));
        else if (known?.status === 503) setRow(now, index, { state: "paused", reason: known.message.slice(0, 500) });
        else setRow(now, index, { state: "failed", reason: refusal(known, credits) });
      });
      continue;
    }
    // A job this approval had already started comes back without a new reservation.
    change(scope, id, (now) => { if (now.approval?.quoteId === quoteId && rowOf(now, index)?.state === "queued") sent(now, index, job); });
    work(scope, id, () => follow(scope, id, index, job.id));
  }
}

function refusal(e: AgentHttpError | null, approved: number): string {
  const now = (e?.extra.estimate as { credits?: unknown } | undefined)?.credits;
  if (e?.code === "estimate_changed" && typeof now === "number" && now !== approved) return `The price changed from ${approved} to ${now} credits after you approved it, so it was not made. Nothing was spent.`;
  return `${e ? e.message.charAt(0).toUpperCase() + e.message.slice(1).replace(/\.?$/, ".") : "Something went wrong before it was sent."} Nothing was spent.`.replace("Nothing was spent. Nothing was spent.", "Nothing was spent.").slice(0, 500);
}
const approvedItem = (s: Stored, index: number): ApprovedItem | undefined => s.approval?.items.find((i) => i.index === index);
function sent(s: Stored, index: number, job: GenJob): void {
  setRow(s, index, { state: "running", reason: null, jobId: job.id, credits: job.credits });
  const i = approvedItem(s, index);
  if (i) i.used = Math.max(i.credits ?? 0, job.credits);
}

const FAILURE: Partial<Record<GenErrorCode, string>> = {
  provider_rejected: "The image provider refused this picture. It sometimes refuses harmless pages.", provider_timeout: "The image provider took too long.",
  provider_error: "The image provider failed.", bad_result: "The image provider did not return a usable picture.", provider_auth: "The image provider needs a new sign-in.",
  provider_credits: "The image provider account is out of credits.", estimate_changed: "The layout or the style changed before it was sent, so it was not made.",
  source_not_found: "The layout or the style is no longer in the library.", source_not_image: "The layout or the style is not a picture the provider can use.", canceled: "It was cancelled.",
};
function failure(job: GenJob, held: number): string {
  const what = job.outcome === "unknown" ? "Stash House restarted while this was being made, so its result is unknown." : FAILURE[job.errorCode ?? "internal"] ?? "Something went wrong while it was being made.";
  return `${what} ${job.chargedCredits != null ? `The provider charged ${job.chargedCredits} credits.` : held > 0 ? "It may have been charged." : "Nothing was spent."}`;
}

/** Waits for one job, then scores its picture. Touches the row only while the row still belongs to that job. */
async function follow(scope: StoreScope, id: string, index: number, jobId: string): Promise<void> {
  const mine = (fn: (s: Stored, r: RestyleRow) => void) => change(scope, id, (s) => { const r = rowOf(s, index); if (r?.jobId === jobId) fn(s, r); });
  await agentGlobals().jobs.get(jobId);
  const job = agentStore(scope).getJob(jobId);
  if (!job || !isFinalGenStatus(job.status)) { mine((_s, r) => Object.assign(r, { state: "failed", reason: "Its result could not be followed. It may have been charged." })); return; }
  // It was paid for and asked for by name, so it goes into the library, even if its set has been deleted.
  if (job.status === "success") try { keepItem(getStore(scope), job.itemId); } catch (e) { console.warn("[restyle] could not keep a result:", e instanceof Error ? e.name : "error"); }
  const held = agentStore(scope).spendOf(jobId), credits = job.chargedCredits ?? (job.status === "success" ? job.credits : held);
  const after = mine((s, r) => {
    const i = approvedItem(s, index);
    if (i) i.used = credits;
    if (job.status === "success") Object.assign(r, { state: "scoring", credits, resultItemId: job.itemId });
    else {
      Object.assign(r, { state: "failed", credits, reason: failure(job, held) });
      if (job.errorCode === "provider_auth" || job.errorCode === "provider_credits") pauseQueued(s, stopReason(job.errorCode));
    }
  });
  const row = after && rowOf(after, index);
  if (!after || row?.state !== "scoring" || row.jobId !== jobId) return;
  name(scope, job, row.layout.title, after.style.title);
  const unchecked = (note: string) => ({ colour: null, layout: null, look: null, matches: false, judge: null, note });
  let scores: RestyleRow["scores"] = null, copy: Awaited<ReturnType<typeof snapshotSources>> | undefined;
  try {
    const result = resolveSource(scope, { itemId: job.itemId }).file, approved = approvedItem(after, index)?.digests;
    copy = await snapshotSources([resolveSource(scope, refOf(row.layout)), resolveSource(scope, refOf(after.style))]);
    const [layout, style] = copy.sources;
    // Only the pictures that were priced are scored, and they go to the scoring service only if the approved price said so.
    scores = approved && copy.digests.every((d, i) => d === approved[i])
      ? await scoreRestyle({ layout: layout!.file, style: style!.file, result }, after.approval?.judge === true && judgeEnabled())
      : unchecked("Not checked: the layout or the style has changed since it was priced.");
  } catch { scores = unchecked("Not checked: the layout, the style or the result is no longer in the library."); } finally { await copy?.cleanup(); }
  mine((_s, r) => Object.assign(r, { state: "done", scores }));
}

/** Every job here has the same prompt, so its picture would get the same name. Leaves a name a person has changed. */
function name(scope: StoreScope, job: GenJob, layout: string, style: string): void {
  try {
    const store = getStore(scope), item = store.getItem(job.itemId), mock = job.provider === "mock" ? "Placeholder: " : "";
    if (item?.title === `${mock}${nameFromPrompt(job.prompt)}`) store.putItem({ ...item, title: `${mock}${layout.slice(0, 90)} in the style of ${style.slice(0, 70)}` });
  } catch (e) { console.warn("[restyle] could not name a result:", e instanceof Error ? e.name : "error"); }
}

/** After a restart: rows already sent are followed again; rows not sent are paused, because an approval is not kept across one. */
function settle(scope: StoreScope, s: Stored): Stored {
  if (!active(s) || live().has(keyOf(scope, s.id))) return s;
  recoverOpenJobs(scope);
  const next = change(scope, s.id, (now) => {
    for (const i of now.approval?.items ?? []) {
      if (rowOf(now, i.index)?.state !== "queued" || !i.key) continue;
      const job = jobForApprovalKey(scope, i.key);
      if (job) sent(now, i.index, job);
    }
    pauseQueued(now, `Stash House restarted before this one was sent. Nothing was spent on it. ${AGAIN}`);
  });
  for (const r of next?.rows ?? []) if ((r.state === "running" || r.state === "scoring") && r.jobId) { const jobId = r.jobId; work(scope, s.id, () => follow(scope, s.id, r.index, jobId)); }
  return next ?? s;
}

/** Startup: picks up every set of this person that a stopped server left unfinished. */
export function recoverRestyles(scope: StoreScope): void {
  const store = getStore(scope);
  if (!store.hasRestyle()) return;
  for (const body of store.listRestyleSets(-1)) { const s = parse(body); if (s) settle(scope, s); }
}
