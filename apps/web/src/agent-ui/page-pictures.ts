import type { ConversationRef, GenJob } from "@stash/schema";
import { MAKE_MARK, SITE_MAKE_TOOLS } from "@/lib/make-mark";
import type { GenerationResults } from "./GenerationResultActions";
import type { AssistantTurn, Turn, TurnPart } from "./thread";

/** More picture cards than this in one answer is not a page's set: they run one by one, as loose pictures do. */
export const PAGE_PICTURES_MAX = 4;
type EstimatePart = Extract<TurnPart, { kind: "estimate" }>;
export interface PageOffer { makeId: string; cards: EstimatePart[]; keys: string[]; }

/** The makes an answer saved a site page to with one of `tools`, in order. */
const savedMakes = (turn: AssistantTurn, tools = SITE_MAKE_TOOLS): string[] => turn.parts.flatMap((p) => {
  const id = p.kind === "tool" && p.status === "ok" && tools.has(p.name) ? MAKE_MARK.exec(p.summary)?.[1] : undefined;
  return id ? [id] : [];
});
const BUILDS: typeof SITE_MAKE_TOOLS = new Set(["build_site"]);

/**
 * An answer that built one page and offered one to four loose pictures for it. Only the answer's own cards count, never
 * a search result it also shows. Any frame card, a fifth card, a second page or a page that was only changed means the
 * pictures are not plainly this page's, so there is no offer.
 */
export function pageOffer(turn: AssistantTurn): PageOffer | null {
  if (turn.status === "running" || turn.receipt?.undone) return null;
  const cards = turn.parts.filter((p): p is EstimatePart => p.kind === "estimate"), makes = new Set(savedMakes(turn));
  if (makes.size !== 1 || !savedMakes(turn, BUILDS).length || !cards.length || cards.length > PAGE_PICTURES_MAX) return null;
  if (cards.some((c) => c.frameRequest || !c.request?.canvas || c.request.canvas.frameId)) return null;
  return { makeId: [...makes][0]!, cards, keys: cards.flatMap((c) => c.estimate.approvalKey ?? []) };
}

/** Every message that asks for pictures in a page starts this way, from the button or typed. */
const PUT_IN_PAGE = /^put\b(.*?)\bin the page\b/i;
/** The numbers it names. In "the 2 selected pictures" the 2 is a count. */
const NAMED = /\b\d{1,7}\b(?!\s+(?:selected|new|made|pictures?|photos?|images?)\b)/gi;

/** Items a later message put in this page: the ones sent with it, and the ones a typed message names by number. The message must have asked for it and its answer must have saved the page, so a picture that was only selected during another edit does not count. The server keeps each message, so this holds after a reload. */
export function placedInPage(turns: readonly Turn[], makeId: string, refs: readonly ConversationRef[]): ReadonlySet<string> {
  const placed = new Set<string>();
  turns.forEach((asked, i) => {
    const answer = turns[i + 1], wanted = asked.role === "user" && PUT_IN_PAGE.exec(asked.text);
    if (asked.role !== "user" || !wanted || answer?.role !== "assistant" || answer.status === "running" || answer.receipt?.undone || !savedMakes(answer).includes(makeId)) return;
    asked.context?.itemIds.forEach((id) => placed.add(id));
    const named = new Set((wanted[1]!.match(NAMED) ?? []).map(Number));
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
  const known = reference(pick), number = (j: GenJob) => { const r = reference(j); return r?.status === "ready" && r.itemId === j.itemId ? r.n : null; };
  // Its number is still on the way, or the picture behind it was deleted. A second try never gets one, nor does a fix of it: those go by item.
  if (known ? number(pick) === null : numbering) return null;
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
