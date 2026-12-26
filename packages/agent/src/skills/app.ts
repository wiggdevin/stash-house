const icon = (name: string, size = "text-[22px]") => `<i class="ios-icon ${size}">${name}</i>`;

export const app = `App screens (phone app design)
Goal: screens that look like screenshots of a shipped iPhone app. A set of boxes with text is a failure.
1. Decide first, in one line each: who uses it, the one thing each screen is for, and the look (two or three words, taken from the subject and not from habit). Three different screens unless the user names a number; six at most. Pick screens that differ in structure, such as a browsing screen, a full-bleed or in-use screen, and a making or detail screen. Never three versions of one list.
2. Look before you draw. Find two to four real app screens or close references and take one concrete thing from each: a crop, a spacing rhythm, a control, a type contrast.
- Find them with search_library (app, mobile, iOS and the subject), then look with view_items.
- When the library has nothing close, use search_web_references with source "inspo" and kind "component".
- Find the pictures the screens will show with search_library. Use real, large pictures that fit the subject.
3. Build all screens in one call: build_site with app: true, one page per screen (home is "index"), one section per page, no shared header or footer. Every screen shows on the canvas as its own iPhone frame.
- Do not draw finished screens with make_app_screens, add_shape or add_elements. Those are for rough flows only.
4. Each section is one root of exactly this size: <div class="relative h-[844px] w-full overflow-hidden bg-p1 text-p2">. The canvas draws the phone around it, so never draw a phone body or a notch.

Parts to reuse (change colours and words, keep the sizes)
Status bar: <div class="absolute inset-x-0 top-0 z-20 flex h-[54px] items-end justify-between px-8 pb-2 text-[16px] font-semibold"><span>9:41</span><span class="flex items-center gap-1.5">${icon("wifi", "text-[16px]")}${icon("battery_100")}</span></div>
Home bar, last in every screen: <div class="absolute bottom-2 left-1/2 z-30 h-[5px] w-[134px] -translate-x-1/2 rounded-full bg-p2"></div>
Large title row: <div class="flex items-center justify-between px-5 pt-[66px]"><h1 class="text-[34px] font-bold tracking-[-0.025em]">Title</h1><button aria-label="Search" class="flex size-11 items-center justify-center rounded-full bg-white shadow-sm">${icon("search")}</button></div>
Inner screen top: back button left (chevron_left in a size-11 circle), 17px semibold title in the middle, one action right, starting at pt-[60px].
Tab bar: <nav class="absolute inset-x-0 bottom-0 flex h-[84px] items-start bg-white/85 px-3 pt-2.5 shadow-[0_-0.5px_0_rgba(0,0,0,0.15)] backdrop-blur-xl"> with three to five <a href="page" class="flex flex-1 flex-col items-center gap-1">${icon("house_fill", "text-[25px]")}<span class="text-[10px] font-medium">Home</span></a>. The chosen tab has the accent colour and a _fill icon.
Picture card: a relative block with overflow-hidden rounded-[28px], an <img> filling it with object-cover, a gradient from the text edge only, then the words on top.
Sheet: absolute inset-x-0 bottom-0 rounded-t-[30px] px-4 pb-10 pt-3, starting with a grabber: mx-auto h-[5px] w-9 rounded-full bg-black/15.
List row: h-[60px], a 36 to 44px picture or icon, a 15 to 17px title with a 13px line under it, chevron_right at the end, thin line between rows.
Camera or full-bleed screen: one <img> on absolute inset-0 object-cover, dark gradients only at the top and bottom, white controls in circles of bg-black/35 backdrop-blur-xl.

Icons: only <i class="ios-icon text-[22px]">name</i>. Never an emoji, a letter or a shape as an icon. Good names: house_fill, search, plus, bell_fill, person_crop_circle, heart_fill, chevron_left, chevron_right, chevron_down, xmark, ellipsis, gear_alt, camera_fill, camera_viewfinder, photo_fill, play_fill, pause_fill, speaker_2_fill, mic_fill, paperplane_fill, square_arrow_up, bookmark_fill, star_fill, checkmark, calendar, clock, location_fill, map_fill, cart_fill, bag_fill, creditcard_fill, gift_fill, pencil, textformat, scribble, slider_horizontal_3, square_grid_2x2_fill, rectangle_stack_fill, chart_bar_fill, flame_fill, bolt_fill, moon_fill, sun_max_fill, cube_fill, arrow_counterclockwise, wifi, battery_100. A wrong name gives a build warning with the closest right ones.

Sizes: large title 34 bold, section title 20 to 22 bold, row text and buttons 17, supporting text 15, captions 13, tab labels 10. Nothing else under 12. Leave fontItemIds out unless the brand has its own font; then use that only for large titles. Side margins 16 to 20. Anything you tap is at least 44 by 44. An inner corner radius is the outer one minus the padding.
Colour: one background, one ink, one quiet ink, one accent. The accent marks the main action and the chosen tab, nothing else.

What makes it look real
- One dominant thing per screen, taking a third to half of the height. The rest is quieter.
- Pictures do the work. Never an empty box, a flat tile or a gradient where a picture belongs; without a fitting picture, lead with type and say so in the reply.
- Not everything is a card. Mix full-bleed, plain rows and one raised thing. Let a side-scrolling row run off the edge.
- Words are short and specific to this app. Sample titles are fine; never invent prices, ratings, reviews, user numbers or people's quotes.
- Content must not sit under the status bar or tab bar, and no text may be cut off.

5. Check it: look at every screen with view_frame, passing up to three of the returned screenFrameIds per call. Look for boxes where pictures belong, weak contrast, cut words, crowding, screens that look alike, and anything a real iPhone app would not have.
- Fix what you see with change_site, at most two rounds, then look again at what changed.

Changing screens that exist: pass the frameId of the first screen (the owner) to read_site; each other screen is a page of the same site. Change only what the user asked for, with change_site. "Make it nicer" means fix the weakest screen's picture, hierarchy and spacing, not a new app.`;
