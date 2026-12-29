const icon = (name: string, size = "text-[22px]") => `<i class="ios-icon ${size}">${name}</i>`;

export const app = `App screens (phone app design)
Goal: screens that pass for screenshots of a shipped, well-loved iPhone app. Never a poster or a wireframe.
1. Decide first, one line each: who uses it, the one thing each screen is for, and the idea. Three screens that differ in structure unless the user names a number; six at most.
- The idea lives in colour, pictures, words and ONE small repeated detail. It never bends the parts people know: status bar, titles, tab bar, buttons, camera controls and sheets stay plain iPhone parts. Asked to be bold or to avoid the usual look? Do it with colour, picture crops and voice, not with giant, slanted, stretched, mirrored or 3D lettering, hard offset shadows or props over the controls.
- Design one moment as a run of three: the screen just before the main action, the action, and what it brings. Keep one thing (a picture, a colour, a place on the screen) through all three, so people see what changed. The last one gets the whole picture and almost no words; the ones before it are lighter and quieter, and do not show the ending yet.
- Leave out any line, box or button the task works without. Keep what people need to finish, go back or recover.
2. Look before you draw, unless the user says not to. Find two to four real app screens or close references and take one concrete thing from each: a crop, a spacing rhythm, a control.
- search_library (app, mobile, iOS and the subject), then view_items. Nothing close: search_web_references with source "inspo" and kind "component".
- Pick large pictures that fit. Look at each before you crop it.
3. Build all screens in one call: build_site with app: true, one page per screen (home is "index"), one section per page, no shared header or footer.
- These sizes and parts are for iPhone. When the user names Android or a tablet, use make_app_screens with app-android or app-tablet instead, and that platform's own bars and controls.
- Do not draw finished iPhone screens with make_app_screens, add_shape or add_elements.
4. Each section is one root of exactly this size: <div class="relative h-[844px] w-full overflow-hidden bg-p1 text-p2">. The canvas draws the phone and its round corners, so never draw them. With a brand font in fontItemIds, add [font-family:-apple-system,system-ui,sans-serif] to every root and use font-f1 on large titles only.

Screen types (pick what fits)
- Camera, AR or video in use: the picture fills the whole screen, edge to edge. Controls float on it in one row at the bottom and one at the top. No solid panel over more than a sixth of it. One short hint in a dark see-through pill that cannot be taken for a button. While it is finding something: four thin corner marks and one status line, never two messages that disagree.
- A moment that is the point of the app (a card waking, a photo appearing) plays by itself on the tap: the next screen opens on <video src="stash:ID" poster="stash:STILL" autoplay muted playsinline class="absolute inset-0 size-full object-cover">, where STILL is the picture just tapped. It rests on its last frame. No play button, pop-up or main button on it: one quiet see-through way out.
- Better, when a film shows the change: it wakes under the thumb. mode: "scroll", a section data-sc-act="scrub" data-sc-span="3", the still and <video data-sc-scrub src="stash:ID" playsinline> in its data-sc-stage. A small upward arrow stays until it is awake; only then a solid button.
- First open: one full-height or half-height picture, one short title, one line under it, one wide main button, one quiet text button.
- Home or library: large title, one lead item with a big picture, then a side-scrolling row or plain rows, then the tab bar.
- Making or sending: the thing being made is large and never covered; the words being written are shown at a believable size with an edit cue (pencil), never a blinking caret without a keyboard; tools sit in one row; the main button says the next step.
- Something with no picture (a game, help, a setting) is a row with an icon in a tinted 44px tile, a title and a line.

Parts to reuse (change colours and words, keep the sizes)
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

Icons: only <i class="ios-icon text-[22px]">name</i>. No emoji, letters or shapes. Names: house_fill, search, plus, bell_fill, person_crop_circle, heart_fill, chevron_left, chevron_right, chevron_down, xmark, ellipsis, gear_alt, camera_fill, camera_viewfinder, photo_fill, play_fill, pause_fill, speaker_2_fill, mic_fill, paperplane_fill, square_arrow_up, star_fill, checkmark, calendar, location_fill, cart_fill, gift_fill, pencil, textformat, square_grid_2x2_fill, rectangle_stack_fill, bolt_fill, cube_fill, wifi, battery_100. A wrong name gets a build warning with close ones.

Sizes: large title 34 (40 at most, first open only), section title 20 to 22, rows and buttons 17, supporting 15, captions 13, tab labels 10. Titles keep one size on every screen. Side margins 16 to 20. Anything you tap is at least 44 by 44.
Colour: one background, one ink, one quiet ink, one accent. The accent marks the main action and the chosen tab and means the same on every screen.
- One dominant thing per screen, usually a picture. Text never covers its subject.
- Not everything is a card. Mix full-bleed, plain rows and one raised thing. A side-scrolling row shows at least a third of the next item, or has "See all" in its title row. A tile is only as tall as its icon and words need.
- Words are short and specific to this app. Never invent prices, ratings, reviews, user numbers or quotes.

5. Check it: fix every screen problem the build answer lists, then look at every screen with view_frame, up to three screenFrameIds per call. For each screen ask: would this pass in the App Store? Is the picture the hero and uncovered? Can I read the status bar? Is it clear what to tap and how to leave? Is anything cut, crowded, blank or touching the home bar?
- Fix each "no" with change_site, at most two rounds, then look again at what changed. If the idea makes screens look like posters, drop it.

Changing screens that exist: pass the frameId of the first screen (the owner) to read_site; each other screen is a page of the same site. Change only what the user asked for, with change_site. "Make it nicer" means fix the weakest screen, not a new app.`;
