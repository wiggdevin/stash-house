/** What a version says of an interaction that was asked for. The Studio reads them too: a person's move is never the reason for one. */
export const INTERACTION_NOTES = {
  none: "An interaction was asked for, but the piece has none that a visitor can use.",
  missing: (kind: string) => `A ${kind} interaction was asked for, but the piece has none.`,
  stays: "The press interaction stays as it is after the press, and one that is held was asked for.",
  still: (trigger: string) => `The ${trigger} interaction changes nothing between its two markers.`,
};
const KINDS = ["hover", "click", "press", "scroll", "inview"], ALL = new Set([INTERACTION_NOTES.none, INTERACTION_NOTES.stays, ...KINDS.flatMap((k) => [INTERACTION_NOTES.missing(k), INTERACTION_NOTES.still(k)])]);
export const isInteractionNote = (text: string): boolean => ALL.has(text);
