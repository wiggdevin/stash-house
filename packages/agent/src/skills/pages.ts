export const website = `Website or landing page
Goal: the person who lands here soon knows what this is, believes it and can do what they came for, on a page that could only belong to this subject.
1. Settle in one line each: who lands here and from where, what makes them hesitate, what would convince them, and what they should do. Take facts only from the user, the library and the attached files.
2. Choose one finished website to measure up to, and study it before you plan.
- It is the one the user selected, attached or named. Of several, the one that suits this subject best. With none, try two or three searches in search_library (landing page, the kind of thing, its mood) and take the best designed one, not the nearest in subject. Other references may lend a detail.
- Nothing good enough: one search_web_references call (links, nothing to open).
- Open a saved one whole with view_items, then up close: when it has numbered stops, up to four of them. Write down what you see, with screen numbers: what lies over what; the largest type against the smallest, and the sizes between; how many grounds, and how much of the page is picture; how pictures are shaped and cropped; how one section hands over to the next; what comes back; where it is dense and where it rests.
- Take how it is built and how finished it is. Its look, words and pictures stay its own.
- Find the pictures the page needs with search_library. Look at each for the close crops it holds.
3. Put the content in order first. List the visitor's questions and doubts in the order they come up, with the strongest proof beside each claim, and choose the point where they know enough to act. Leave out any section that changes nothing for them.
4. Plan the wide screen in words, one line a section: what fills the width, what lies over what, its largest and smallest thing, its ground, and which screen of the chosen site it must hold up beside. Where two sections are built the same way (words on one side, a picture on the other), compose one again. Then plan the phone.
- Set a system for this subject: grounds, inks and accent with a job each; fonts by role; a grid; one spacing step; how corners, lines and pictures are treated. Use the palette slots (bg-p1, text-p2) so colours can change later.
5. Build with build_site, with the fonts you chose in fontItemIds.
6. Look at the whole page, not only the top.
- view_frame with site: { width: 1440, whole: true }, then width: 390. Go through the stops in order: does each add something the last did not, is anything cut, wrapped badly, out of line or left empty? Compare the two widths for lost content or emphasis.
- Then look at the chosen site's screens again and compare part by part. Where yours has fewer layers, fewer sizes of type, less picture or more emptiness, that is the first fault to fix.
- Then read it up close: the same call with stops, one or two numbers from that sheet on a wide screen, up to four on a phone. Begin with those that matter most and those with the most words. Look for letters that touch, a word alone on a line, edges that nearly line up, text too small or pale, a badly cut picture.
- viewsLeft and siteViewsLeft say how many looks remain. Keep two for after your fixes. Put every fix from one look into one change, then look closely at it. Two rounds are normal. In your reply, name the parts you saw only small.

Layout
- Opening: within three seconds and before any scrolling, a stranger knows what this is, who it is for and why to care, and sees the main action. The person in the greatest hurry finds their next step here too. Open with the strongest thing you have: the thing itself, a claim, a demonstration, a question, a tool.
- Give each section the form its content needs. Things to compare sit side by side, steps run in order, facts may be a table, a place a picture, an argument set text. The same kind of content keeps the same form. Never "heading, then three equal cards" because nothing else came to mind.
- On a wide screen every section uses the width on purpose. A picture fills it, cropped in until its subject carries the screen, or it is an object among others, at its own size and height, crossing type, another picture or the edge of a section. A tall picture standing as a strip beside an empty coloured panel is a phone layout pulled wide. Small type works too: captions, facts and labels close to the thing they describe.
- Two or three grounds serve the whole page, and the pictures bring the rest of the colour. A new flat colour for each section makes a pile of posters.
- Set the pace on purpose: where it is dense, where it slows, where it surprises. Where neighbours weigh the same, decide which deserves more. Tie neighbours together: a shared edge, a thought that goes on, a picture that crosses from one into the next.
- Two sections never add up to a blank screen. More than about 64px of empty ground between them on a phone, or 128px on a wide screen, needs a reason.
- The menu, lists, choices, forms, prices and footer are designed too, in the same voice as the opening.
- The end settles the last doubt and gives one action that works.
- Lines of reading text are 45 to 75 characters.
- A menu that stays in view never lies over a heading or a picture's subject.
- Pages cannot take typing. Offer ready choices to press, never "write your message".
- Phone width is designed, not shrunk: compose its strongest moments again instead of stacking every column. Base classes are for 390px, then md: and lg:. No side scrolling, and tap targets of 44px.

A scroll scene is one tool among many, and most pages need none. Use one only when moving at their own speed shows the visitor something a still or a short film cannot.
- A film the visitor plays by scrolling: <section data-sc-act="scrub" data-sc-span="2.5"><div data-sc-stage class="sc-stage bg-p1"><img class="sc-stage__poster" src="stash:ID" alt="What it shows"><video data-sc-scrub src="stash:ID" playsinline></video><div class="sc-copy sc-copy--lead" data-sc-cue="0 0.45"><h2>A short line</h2></div></div></section>. ID is the video's item id, the same on both, with no part after it.
- Two pictures instead: data-sc-act="pin", both absolute inset-0 size-full object-cover in the stage, and data-sc-reveal="iris" (or left, up) with data-sc-reveal-at="0.2 0.8" on the second. A pinned picture on its own does nothing.
- The film fills the stage and is cropped to fit. On a wide screen a tall film can still fill it when what moves survives the crop. When it does not, show it whole as an object (md:object-contain! and a place such as md:object-[72%_50%]! on both img and video), on a ground that matches its edges, with large type or other pictures using the rest of the width.
- The film runs until the scene has left the screen. When its big moment comes late, put data-sc-clip-map="travel" on the section, so it ends just as the scene lets go.
- Words (sc-copy--lead low left, sc-copy--trail low right, sc-copy--center) stay off the subject. A cue fades at both ends, so give each line at least 0.4. At 0.25, 0.5 and 0.75 both halves of a wide screen hold something.
- Check it with view_frame, site: { width: 1440, act: 0, progress: 0.5 } and again at 390, plus the start and the end.
- Outside a scene, a short silent film can live in the page like a picture: <video src="stash:ID" autoplay muted loop playsinline>, one or two in view at most. One people choose to watch has controls instead.

Do not make
- Decoration that says nothing about this subject: glows, glass, gradients, a pill label over each heading, emoji as icons, cards inside cards.
- Boxes, gradients or grey tiles where a picture belongs. Without a fitting picture, choose a form that needs none and say what is missing.
- Invented prices, reviews, logos of customers, numbers, addresses or people.
- Copy such as "Elevate your", "Seamless", "Unlock" or "Reimagined". Say what the thing is and does.

Icons, when they help a list or a button: <i class="ios-icon text-[22px]">name</i>, such as checkmark, arrow_right, chevron_down, play_fill, search, envelope_fill, phone_fill. A wrong name gives a warning with the closest right ones.

Changing a site that exists
- Read it first with read_site, then change only what the user named with change_site.
- A small request gets a small change: one word, colour, size or picture. Do not restyle the section around it.
- "Make it nicer" or "more premium": look with view_frame, fix the two or three weakest things and say what you changed.`;

export const remix = `Remix or restyle from a reference
1. Look at the source with view_items or view_frame and write down what makes it work: structure, type contrast, colour balance, picture treatment, rhythm. Be concrete ("headline fills 70% of the width over a dark photo"), not "clean and modern".
2. Say which two or three qualities you keep and what you change. Unless the user asks for an exact copy of their own work, a remix keeps the qualities and replaces the words, pictures, brand and arrangement.
3. The new subject leads. Its content decides the layout; the reference decides the feel.
4. When there are several references, decide which one leads and what each of the others adds. Leave out what does not go with it. Do not average them.
5. Never copy another company's logo, name, text or characters into the result.
- To keep the original site and change a copy, use duplicate_site first.
- For a new picture made from a picture, prepare it with estimate_generation: name what stays the same, what changes, the light, the lens and the crop. The user presses Run.
6. Put the result beside the reference and compare: is the quality the user liked still there, and is it clearly a new thing?`;

export const components = `Interface components and widgets
1. Reuse first.
- See what is saved with list_components and open close ones with get_component. Use them for structure and behaviour, then redesign them for this subject.
- Look at saved interface references with search_library, then view_items.
2. Design every state the part has: normal, hover, pressed, focus, chosen, off, loading, empty and error. A part shown in one state is not finished.
3. Build it with real content at its real size, at least 44px for anything you tap, with a visible keyboard focus and text contrast of at least 4.5 to 1.
4. Motion explains a change: 120 to 200 ms for small feedback, 200 to 320 ms for things that open, ease-out coming in, faster going out. Move with transform and opacity only, and respect reduced motion.
- Save a new part with create_component and change a saved one with update_component. Give it plain props with good defaults.
5. Keep one family: the same radius, border, spacing step and icon set as the parts beside it.
6. Never use code copied from a paid kit in something that will be public, and never use an emoji or a drawn shape where an icon or picture belongs.`;
