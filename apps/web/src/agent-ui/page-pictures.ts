import type { ConversationRef, GenJob } from "@stash/schema";
import { MAKE_MARK, SITE_MAKE_TOOLS } from "@/lib/make-mark";
import type { GenerationResults } from "./GenerationResultActions";
import type { AssistantTurn, Turn, TurnPart } from "./thread";

/** More picture cards than this in one answer is not a page's set: they run one by one, as loose pictures do. */
export const PAGE_PICTURES_MAX = 4;
type EstimatePart = Extract<TurnPart, { kind: "estimate" }>;
/** `makeId` is null while it is not plain which page the cards are for. */
export interface PageOffer { makeId: string | null; cards: EstimatePart[]; keys: string[]; }

/** The site makes an answer saved with one of `tools`, in order. */
const savedMakes = (turn: AssistantTurn, tools = SITE_MAKE_TOOLS): string[] => turn.parts.flatMap((p) => {
  const id = p.kind === "tool" && p.status === "ok" && tools.has(p.name) ? MAKE_MARK.exec(p.summary)?.[1] : undefined;
  return id ? [id] : [];
});
const BUILDS: typeof SITE_MAKE_TOOLS = new Set(["build_site"]);

/**
 * An answer that built one site and offered one to four loose pictures for it. A site of several pages is one make in one
 * frame, and the answer says which place each picture is for. Only the answer's own cards count, never a search result it
 * also shows. Any frame card, a fifth card, a second site or a site that was only changed means the pictures are not
 * plainly this one's, so there is no offer. A second site the answer took away again, such as a copy it built to look at
 * another page, does not count: `here` says which sites are still on the canvas. If that leaves no single one, the offer
 * stays without a page, so pictures already being made keep their Stop button.
 */
export function pageOffer(turn: AssistantTurn, here: (makeId: string) => boolean = () => true): PageOffer | null {
  if (turn.status === "running" || turn.receipt?.undone) return null;
  const cards = turn.parts.filter((p): p is EstimatePart => p.kind === "estimate");
  if (!cards.length || cards.length > PAGE_PICTURES_MAX) return null;
  const sites = [...new Set(savedMakes(turn))], built = savedMakes(turn, BUILDS), last = (is: (p: Extract<TurnPart, { kind: "tool" }>) => boolean) => turn.parts.findLastIndex((p) => p.kind === "tool" && p.status === "ok" && is(p));
  const tookAway = sites.length > 1 && last((p) => p.name === "remove_nodes" && /^removed [1-9]/.test(p.summary)) > last((p) => BUILDS.has(p.name));
  const left = tookAway ? sites.filter(here) : sites, makeId = left.length === 1 && built.includes(left[0]!) ? left[0]! : null;
  if (!built.length || (!makeId && !tookAway)) return null;
  if (cards.some((c) => c.frameRequest || !c.request?.canvas || c.request.canvas.frameId)) return null;
  return { makeId, cards, keys: cards.flatMap((c) => c.estimate.approvalKey ?? []) };
}

/** Every message that asks for pictures in a page starts this way, from the button or typed. */
const PUT_IN_PAGE = /^(?:(?:please|now|then|and|ok|okay|can you|could you)\b[\s,]*)*(put\b.*?)\bin the page\b/i;
/** The pictures it names: a list right after "put" or after the word picture. In "the 2 selected pictures" the 2 is a count, and in "section 2" it is a place. */
const NAMED = /\b(?:put|pictures?|photos?|images?)\s+(?:numbers?\s+)?(#?\d{1,7}\b(?:(?:\s*,\s*and\b|\s*,|\s+and\b|\s*&)\s*#?\d{1,7}\b)*)(?!\s+(?:selected|new|made|pictures?|photos?|images?)\b)/gi;

/** Items a later message put in this page: the ones it names by number, or the ones sent with it when it names none or the chat's numbers are not there. The message must have asked for it and its answer must have saved the page, so a picture that was only selected during another edit does not count. The server keeps each message, so this holds after a reload. */
export function placedInPage(turns: readonly Turn[], makeId: string, refs: readonly ConversationRef[]): ReadonlySet<string> {
  const placed = new Set<string>();
  turns.forEach((asked, i) => {
    const answer = turns[i + 1], wanted = asked.role === "user" && PUT_IN_PAGE.exec(asked.text);
    if (asked.role !== "user" || !wanted || answer?.role !== "assistant" || answer.status === "running" || answer.receipt?.undone || !savedMakes(answer).includes(makeId)) return;
    const named = new Set([...wanted[1]!.matchAll(NAMED)].flatMap((m) => m[1]!.match(/\d+/g) ?? []).map(Number));
    if (!named.size || !refs.length) asked.context?.itemIds.forEach((id) => placed.add(id));
    for (const r of refs) if (named.has(r.n) && r.status === "ready" && r.itemId) placed.add(r.itemId);
  });
  return placed;
}

export interface PagePicture { itemId: string; n: number | null; replaces: { n: number | null } | null; }
/** `numbering`: the chat is fetching its numbers. */
interface Known { reference: (job: GenJob) => ConversationRef | undefined; numbering: boolean; placed: ReadonlySet<string>; gone: (itemId: string) => boolean; }

/**
 * The picture to use from one card: the newest one marked Good, or the newest made. A corrected picture is never passed
 * over for the one it corrected, so while another version may be on its way there is no answer yet. Null too when nothing
 * is made, or it is already in the page.
 */
export function pagePicture({ original, fixes, retries, good = [], waiting }: GenerationResults, { reference, numbering, placed, gone }: Known): PagePicture | null {
  if (waiting) return null;
  const made = [original, ...fixes, ...retries].filter((j) => j.status === "success" && !gone(j.itemId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const pick = made.findLast((j) => good.includes(j.id)) ?? made.at(-1);
  if (!pick || placed.has(pick.itemId)) return null;
  const known = reference(pick)?.status, number = (j: GenJob) => { const r = reference(j); return r?.status === "ready" && r.itemId === j.itemId ? r.n : null; };
  // With no number yet, wait while the chat is fetching them, then go by item: that read can fail, and a second try or a fix of one never gets a number. A number that says anything else means the picture behind it is gone.
  if (number(pick) === null && (numbering || (known && known !== "pending"))) return null;
  const earlier = made.findLast((j) => j !== pick && placed.has(j.itemId));
  return { itemId: pick.itemId, n: number(pick), replaces: earlier ? { n: number(earlier) } : null };
}

const listed = (ns: readonly number[]): string => (ns.length < 2 ? String(ns[0]) : `${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`);
export const pictureNames = (pics: readonly PagePicture[]): string => {
  const ns = pics.flatMap((p) => p.n ?? []).sort((a, b) => a - b);
  return ns.length === pics.length ? `${ns.length > 1 ? "pictures" : "picture"} ${listed(ns)}` : pics.length > 1 ? `${pics.length} pictures` : "1 picture";
};

/** What the button sends. Plain fixed words: a picture's title or prompt never goes in. */
export function putInPageText(pics: readonly PagePicture[]): string {
  const numbered = pics.every((p) => p.n !== null), one = pics.length === 1;
  const ask = numbered ? `Put ${pictureNames(pics)} in the page.` : one ? "Put the selected picture in the page." : `Put the ${pics.length} selected pictures in the page.`;
  const swaps = pics.flatMap((p) => (!p.replaces ? [] : [p.n !== null ? `Picture ${p.n} takes the place of ${p.replaces.n !== null ? `picture ${p.replaces.n}` : "its earlier version"}.` : one ? "It takes the place of its earlier version." : "One of them is a new version of a picture already in the page and takes its place."]));
  return [ask, ...new Set(swaps)].join(" ");
}
