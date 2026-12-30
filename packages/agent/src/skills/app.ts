const icon = (name: string, size = "text-[22px]") => `<i class="ios-icon ${size}">${name}</i>`;

export const app = `App screens (phone app design)
Goal: screens that pass for a shipped app its people use and like. Never a poster or a wireframe.
1. Settle, one line each: who uses it, where and how often; the one task that matters most; what can go wrong. Then the flow: the way in, the main action, what it brings, the way back.
- Show the screens that prove that flow. Three unless the user names a number; six at most. Each has its own job, and its layout follows from it. The same screen appears twice only to show a change: before and after, empty and full, an error and the way out. Keep one thing in place from screen to screen, so people see what changed.
- The character can live in how things are organised, the main gesture, what the information looks like, the words, type, pictures or feedback. The parts people know stay plain iPhone parts: status bar, titles, tab bar, buttons, camera controls and sheets. Asked to be bold? Never at the cost of reading or using it: no giant, slanted or 3D lettering on controls, and no props over them.
- Leave out any line, box or button the task works without. Keep what people need to finish, go back or recover.
2. Look before you draw, unless the user says not to. Find two to four real app screens or close references and take one concrete thing from each: how it orders things, a control, a rhythm, a crop.
- search_library (app, mobile, iOS and the subject), then view_items. Nothing close: search_web_references with source "inspo" and kind "component".
- Look at each picture you use before you crop it.
3. Build all screens in one call: build_site with app: true, one page per screen (home is "index"), one section per page, no shared header or footer.
- These sizes and parts are for iPhone. When the user names Android or a tablet, use make_app_screens with app-android or app-tablet instead, and that platform's own bars and controls.
- Do not draw finished iPhone screens with make_app_screens, add_shape or add_elements.
4. Each section is one root of exactly this size: <div class="relative h-[844px] w-full overflow-hidden bg-p1 text-p2">. The canvas draws the phone and its round corners, so never draw them. With a brand font in fontItemIds, add [font-family:-apple-system,system-ui,sans-serif] to every root and use font-f1 for the brand's own words, not for controls.

What different screens need
- Home: chosen from what people do most and how much there is. It may be a list, a map, a number, a day, a player, a workspace or a picture.
- Lists, data and settings: easy to scan. Numbers line up, units are clear, one line of detail, and the thing that needs attention stands out.
- Making or editing: the work stays visible, its tools are near it, words being written have an edit cue (pencil), never a blinking caret without a keyboard, and the main button says the next step.
- Camera, AR or video in use: the view stays clear and the controls keep to the edges. One status line says what it is doing. Searching, found and failed look different, and two messages never disagree.
- First open: shows what it is good for and lets people start with as little as possible.
- Something new to learn, such as a gesture, has a visible cue and another way to do it.
- When the task can be empty, loading, wrong or done, show the state that matters most.
- A film that plays on its own: <video src="stash:ID" poster="stash:STILL" autoplay muted playsinline class="absolute inset-0 size-full object-cover">. One that follows the thumb: mode: "scroll", and that screen's root is the scene itself, because a fixed, clipped root cuts the scroll: <section data-sc-act="scrub" data-sc-span="3" class="relative w-full bg-p1 text-p2"> with the still and <video data-sc-scrub src="stash:ID" playsinline> in its data-sc-stage. Always with a visible way out.

iPhone parts, for where they fit (change colours and words, keep the sizes)
Status bar: <div class="absolute inset-x-0 top-0 z-20 flex h-[54px] items-end justify-between px-8 pb-2 text-[16px] font-semibold"><span>9:41</span><span class="flex items-center gap-1.5">${icon("chart_bar_fill", "text-[12px]")}${icon("wifi", "text-[16px]")}${icon("battery_100")}</span></div>. Over a picture: white letters on a dark picture, ink on a light one. Still hard to read? A short fade in the picture's own colour, never grey.
Home bar, last in every screen, with no words or controls in the lowest 34px around it (pb-[42px] on whatever sits at the bottom): <div class="absolute bottom-2 left-1/2 z-30 h-[5px] w-[134px] -translate-x-1/2 rounded-full bg-p2"></div>
Large title row: <div class="flex items-center justify-between px-5 pt-[66px]"><h1 class="text-[34px] font-bold tracking-[-0.025em]">Title</h1><button aria-label="Search" class="flex size-11 items-center justify-center rounded-full bg-white shadow-sm">${icon("search")}</button></div>
Every other screen's top: chevron_left or xmark in a size-11 circle on the left, 17px semibold title in the middle, one action on the right, from pt-[60px]. No screen traps the user.
Main button: h-[54px] w-full rounded-full or rounded-[16px], 17px semibold, one icon at most.
Tab bar: <nav class="absolute inset-x-0 bottom-0 flex h-[84px] items-start bg-white/85 px-3 pt-2.5 shadow-[0_-0.5px_0_rgba(0,0,0,0.15)] backdrop-blur-xl"> with three to five <a href="page" class="flex flex-1 flex-col items-center gap-1">${icon("house_fill", "text-[25px]")}<span class="text-[10px] font-medium">Home</span></a>. The chosen tab has the accent colour.
Picture card: relative overflow-hidden rounded-[28px], an <img> filling it with object-cover, a gradient from the text edge only, words on top.
Sheet: absolute inset-x-0 bottom-0 rounded-t-[30px] px-4 pb-[42px] pt-3, first a grabber: mx-auto h-[5px] w-9 rounded-full bg-black/15.
List row: h-[60px], a 44px picture or icon tile, a 17px title with a 13px line under it, chevron_right at the end, a thin line between rows.
Floating control: size-[52px] circle, bg-black/35 backdrop-blur-xl, white icon, an 11px label under it if the icon is not obvious.

Icons: only <i class="ios-icon text-[22px]">name</i>. No emoji, letters or shapes. Good names: house_fill, search, plus, bell_fill, person_crop_circle, heart_fill, chevron_left, chevron_right, chevron_down, xmark, ellipsis, gear_alt, camera_fill, camera_viewfinder, photo_fill, play_fill, pause_fill, speaker_2_fill, mic_fill, paperplane_fill, square_arrow_up, star_fill, checkmark, calendar, location_fill, cart_fill, gift_fill, pencil, textformat, square_grid_2x2_fill, rectangle_stack_fill, bolt_fill, cube_fill, wifi, battery_100, arrow_counterclockwise, moon_fill. A wrong name gets a build warning with close ones.

Sizes: large title 34 (40 at most, first open only), section title 20 to 22, rows and buttons 17, supporting 15, captions 13, tab labels 10. A title of one kind keeps one size on every screen. Side margins 16 to 20. Anything you tap is at least 44 by 44.
- The task and what matters now are clear at a glance. Text never covers a picture's subject.
- Choose cards, rows, full pictures or a grid for what they hold. A side-scrolling row shows part of the next item, or has "See all" in its title row. A tile is only as tall as its content needs.
- A colour for actions means the same on every screen. Warnings and success have their own.
- Words are short and specific to this app. Never invent prices, ratings, reviews, user numbers or quotes.

5. Check it: fix every screen problem the build answer lists, then look at every screen with view_frame, up to three screenFrameIds per call. For each screen ask: could the person it is for do the task here, see that it worked and get back, without help? Is it clear what to tap? Do two screens share one layout? Is the quietest screen as well made as the best one? Can I read the status bar? Is anything cut, crowded, blank or touching the home bar?
- Fix each fault with change_site, at most two rounds, then look again at what changed.

Changing screens that exist: pass the frameId of the first screen (the owner) to read_site; each other screen is a page of the same site. Change only what the user asked for, with change_site. "Make it nicer" means fix the weakest screen, not a new app.`;
