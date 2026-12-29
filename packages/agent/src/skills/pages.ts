export const website = `Website or landing page
Goal: a page that could only belong to this subject. If the name could be swapped for another company's, start again.
1. Settle in one line each: who lands here, the one action they should take, and the idea (the thing they will remember). Take facts only from the user, the library and the attached files.
2. Look before you build.
- Use the user's selected or attached references first: view_items, then name one concrete thing you take from each.
- With none, find two to four with search_library (web, landing page and the subject).
- Still nothing close: one search_web_references call.
- Find the pictures the page needs with search_library, and choose the hero picture before the layout.
3. Set a system: one background, one ink, one quiet ink, one accent; a display and a body font with a clear contrast; one spacing step; one corner radius. Use the palette slots (bg-p1, text-p2) so colours can change later.
- Find fonts with search_library (kind font-family) when the default does not fit the subject.
4. Build with build_site.
5. Look at it with view_frame at 1440 and at 390, and fix what is wrong with change_site, at most two rounds.

Layout
- First screen: one headline of at most ten words, one supporting line, one main action, and the subject itself shown large. No row of badges, no invented numbers.
- Four to seven sections, each with its own job and its own structure. Never repeat "heading, then three equal cards" twice. Use a full-bleed picture, an off-centre split, a long list with thin lines, a large quote-free statement, a detail crop.
- Vary the weight: one loud section, then a quiet one. Leave real space round the loud one (py-24 to py-40).
- Type has range: a display size of 56 to 120px on desktop against 16 to 18px body, tracking-tight on large type, body lines of 45 to 75 characters.
- Phone width is designed, not shrunk: base classes are for 390px, then md: and lg:. No side scrolling, and tap targets of 44px.

The scroll moment. When a video of the subject is saved, or a set of frames, give the page ONE place where scrolling makes the thing happen. This is what people remember.
- A film the visitor plays by scrolling: <section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage relative overflow-hidden bg-p1"><img class="sc-stage__poster" src="stash:ID#cover" alt="..."><video data-sc-scrub src="stash:ID" playsinline></video><h2 data-sc-cue="0 0.3" class="absolute ...">A short line</h2></div></section>. ID is the video's item id, with no part after it in the video src.
- It works best full bleed, with one or two short lines that come and go (data-sc-cue) and never cover the subject. A tall film on a wide screen: put it in a tall stage at the side or the middle with its own dark ground filling the rest, never a crop that loses the subject.
- The section before it is the calmest on the page, and the ground colour changes with it, so the change is felt. After it comes the action again.
- With no film, a pinned picture that changes by scroll (data-sc-act="pin") can do the same job. The rest of the page scrolls normally, with at most a soft rise (data-sc-in) as things arrive.
- The first screen and its action must read before any scrolling.

Do not make
- Purple or blue gradients on white, glowing blobs, glass cards everywhere, a pill label over each heading, everything centred, emoji as icons, or cards inside cards.
- Boxes, gradients or grey tiles where a picture belongs. Without a fitting picture, lead with type and say so.
- Invented prices, reviews, logos of customers, numbers, addresses or people.
- Copy such as "Elevate your", "Seamless", "Unlock" or "Reimagined". Say what the thing is and does.

Icons, when they help a list or a button: <i class="ios-icon text-[22px]">name</i>, such as checkmark, arrow_right, chevron_down, play_fill, search, envelope_fill, phone_fill. A wrong name gives a build warning with the closest right ones.

Changing a site that exists
- Read it first with read_site, then change only what the user named with change_site. Everything they did not name stays as it is.
- A small request gets a small change: one word, colour, size or picture. Do not restyle the section around it.
- "Make it nicer" or "more premium": look with view_frame, name the two or three weakest things, fix those (usually picture, type scale and spacing) and say what you changed.`;

export const remix = `Remix or restyle from a reference
1. Look at the source with view_items or view_frame and write down what makes it work: structure, type contrast, colour balance, picture treatment, rhythm. Be concrete ("headline fills 70% of the width over a dark photo"), not "clean and modern".
2. Say which two or three qualities you keep and what you change. Unless the user asks for an exact copy of their own work, a remix keeps the qualities and replaces the words, pictures, brand and arrangement.
3. The new subject leads. Its content decides the layout; the reference decides the feel.
4. When there are several references, take a different thing from each (palette from one, layout from another). Do not average them.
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
