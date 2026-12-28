// Canvas pictures can be any colour, so floating controls keep a nearly solid fill and panels stay opaque.
// Glass makes an element the containing block of its fixed children. Portal those out.
export const FLOAT = "glass [--glass-fill:88%] text-foreground";
export const FLOAT_MENU = `${FLOAT} rounded-panel p-2 outline-none motion-safe:animate-chip-in`;
// The same mark as a pressed IconButton. A plain fill change is too faint to show which choice is on.
export const SELECTED = "bg-pressed text-paper ring-1 ring-inset ring-paper actionable:hover:bg-pressed actionable:hover:text-paper focus-visible:-outline-offset-4 focus-visible:outline-paper";
// A pressed fill is dark in both themes, so a focus ring drawn inside it stays light.
export const INNER_FOCUS = "[&_.ui-control:focus-visible]:-outline-offset-4 [&_.ui-control[aria-pressed=true]:focus-visible]:outline-paper";
export const PANEL = "inner-rim bg-surface text-foreground shadow-2xl";
