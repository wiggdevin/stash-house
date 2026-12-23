// Canvas pictures can be any colour, so floating controls keep a nearly solid fill and panels stay opaque.
// Glass makes an element the containing block of its fixed children. Portal those out.
export const FLOAT = "glass [--glass-fill:88%] text-foreground";
export const FLOAT_MENU = `${FLOAT} rounded-panel p-2 outline-none motion-safe:animate-chip-in`;
export const PANEL = "inner-rim bg-surface text-foreground shadow-2xl";
