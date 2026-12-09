/**
 * The look every generated panel shares (chat, ad and direction libraries; slice 2x): one primary button and one
 * 11px "what made this" label. A small non-lazy module, so a library can import it without pulling another library in.
 * DESIGN.md primary: `#fdfdfd` fill, `#0e0e0e` text; 44px targets at ≤640px.
 */
export const PANEL_BUTTON =
  "min-h-9 max-sm:min-h-11 rounded-full bg-[#fdfdfd] px-3 text-xs font-medium text-[#0e0e0e] hover:bg-[#fdfdfd]/85 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50";

/** The 11px label at the top of a panel ("Made by the agent · …", "Contact sheet · …"). */
export const PANEL_LABEL = "text-[11px] leading-4 font-normal text-gray-400";
