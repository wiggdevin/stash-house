export const website = `Website or landing page
Goal: a page that could only belong to this subject. If the name could be swapped for another company's, start again.
1. Settle in one line each: who lands here, the one action they should take, and the idea (the thing they will remember). Take facts only from the user, the library and the attached files.
2. Look before you build.
- Use the user's selected or attached references first: view_items, then name one concrete thing you take from each, or why you leave it.
- With none, find two to four with search_library (web, landing page and the subject).
- Still nothing close: one search_web_references call.
- Find the pictures the page needs with search_library, and choose the hero picture before the layout.
3. Set a system: the grounds, inks and accent; a display and a body font with a clear contrast; one spacing step; one corner radius. Use the palette slots (bg-p1, text-p2) so colours can change later.
4. Build with build_site.
5. Look at the entire page, not only the top: view_frame with site: { width: 1440, whole: true }, then width: 390. Keep three views for this. Go through the stops in order. For each one: what is there to look at, is anything cut, and does the next stop add something new? Every stop listed as empty is a fault: close the gap, or bring the next thing up. Fix with change_site, at most two rounds, then look again.

Layout
- First screen: one headline of at most ten words, one supporting line, one main action, and the subject itself shown large and whole, so a stranger knows what it is in three seconds. The line says the surprising true thing about it, not a slogan. No row of badges, no invented numbers.
- Four to seven sections, each with its own job and its own structure. Never repeat "heading, then three equal cards" twice. Use a full-bleed picture, an off-centre split, a long list with thin lines, a large quote-free statement, a detail crop.
- Vary the weight: one loud section, then a quiet one. Space inside a section is generous, but two sections never add up to a blank screen: at most 64px of empty ground between them on a phone and 128px on desktop.
- One thing is carried from each section to the next: the same picture growing, the ground arriving early, an edge both share. The page is one journey, not a stack.
- Short steps (one, two, three) sit together in one screen, each with the picture that shows it. Never one line of words per screen.
- The last section is one screen or less: what is true now, one action that works, the name. Not a link back to the top dressed as an action, and not a giant name in an empty field.
- Type has range: a display size of 56 to 120px on desktop against 20 to 24px for the line under it and 18 to 20px body (16 to 18 on a phone), tracking-tight on large type, body lines of 45 to 75 characters.
- A menu that stays in view never lies over a heading or a picture's subject. On a long page let it scroll away, or keep its strip clear.
- Pages cannot take typing. Offer ready choices to press, never "write your message".
- After the payoff comes the action. A second big moment there only delays it. Scenes in a row change side, crop or scale.
- Phone width is designed, not shrunk: base classes are for 390px, then md: and lg:. No side scrolling, and tap targets of 44px.

A scroll scene. None or one on a page, and only when what happens between its first and last picture shows something one photo cannot: a thing opening, coming alive, being made, turning round. When a film or a pair of pictures of the subject does that, use it.
- A film the visitor plays by scrolling: <section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage bg-p1"><img class="sc-stage__poster" src="stash:ID" alt="What it shows"><video data-sc-scrub src="stash:ID" playsinline></video><div class="sc-copy sc-copy--lead" data-sc-cue="0 0.45"><h2 class="text-[40px] md:text-[72px]">A short line</h2></div></div></section>. ID is the video's item id, the same on both, with no part after it.
- The film fills the stage and is cropped to fit. A tall film on a wide screen loses two thirds of itself, so on desktop show it whole: md:object-contain! and md:object-[72%_50%]! on both the img and the video, over a flat ground taken from the film's own edges, with the words in the free left third.
- The section before ends on the picture the film starts with, in the same place, so the still seems to come alive. An iris that opens on a blank ground is a hole.
- span is 2 to 3. Longer feels stuck.
- The film runs until the scene has left the screen, so its last third plays while it slides away. When the big moment comes late, put data-sc-clip-map="travel" on the section: the film then ends just as the scene lets go.
- When the words leave, the picture takes their room. Never a scroll with half the screen empty.
- Two pictures instead of a film: data-sc-act="pin", both absolute inset-0 size-full object-cover in the stage, and data-sc-reveal="iris" (or left, up) with data-sc-reveal-at="0.2 0.8" on the second. A pinned picture on its own does nothing.
- Words in the scene: one or two lines (sc-copy--lead low left, sc-copy--trail low right, sc-copy--center), never over the subject. Choose data-sc-cue after you have looked at the film: it fades at both ends, so give each line at least 0.4.
- A film the visitor starts instead: <video src="stash:ID" controls playsinline>. Without controls nobody can play it.
- The section before it is the calmest on the page. The action comes straight after it. Everything else scrolls normally, with at most a soft rise (data-sc-in).
- The first screen and its action must read before any scrolling.
- Check it with view_frame, site: { width: 1440, act: 0, progress: 0.5 } and again at 390, plus the start and the end. Is the subject whole and are the words readable each time?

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
