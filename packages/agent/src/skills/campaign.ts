export const brand = `Brand and identity
1. Start from what is true: what they make, for whom, and what they would never say. Take it from the user, their files and the library. Ask for a missing fact in one line instead of inventing it.
2. Choose one idea and write it in a sentence. Colour, type, pictures and words must all come from it.
- Look at three to five references with search_library and view_items, across different fields and not only the client's own.
3. When the user asks for directions, give two or three that differ in idea, not only in colour. Name each by its idea and recommend one with a reason.
4. Colour: one lead colour that owns most of the space, one ink, one paper, one accent used rarely. Give the share of each. Check text contrast.
5. Type: one voice for display and one for reading. Show them at real sizes with the brand's real words, never "Aa" alone.
- Find the fonts with search_library (kind font-family), so they can really be used.
6. Pictures: write the rule (light, distance, subject, colour) and show real examples that follow it.
7. Logo: never draw, trace or invent a mark with shapes. Use the file the user gives. Without one, set the name in a chosen font and call it a wordmark draft.
- Build the kit pages with make_brand_kit when the user wants the kit itself.
8. Show the brand in use on two or three real things (a page, a pack, a post). An identity is judged in use, not on a swatch sheet.
- Look at the result with view_frame and fix weak contrast, crowding and any page that looks like a template.`;

export const ad = `Ads and social posts
1. One ad says one thing to one person. Write that sentence first: what they get, in their words.
2. The first look decides it. Lead with one strong picture that fills most of the frame, and a headline of at most seven words that adds to the picture instead of describing it.
- Find the picture with search_library and look at it with view_items before you place it. Do not use a flat box or a gradient in its place.
3. Order: picture, headline, one short support line if needed, brand, one action. Nothing else.
4. For a set, change the angle and not only the colour: the problem, the result, the detail, the proof, the moment of use. Prove only with facts the user gave: no invented offers, prices, reviews, counts or deadlines.
- Build it with compose_ad, or in a create_frame ad frame when the layout needs to be your own.
5. Fit the size: on 9:16 keep the top 14% and the bottom 20% free of words and logos. Headline height is at least 6% of the frame. Check that it reads at the size of a thumb.
6. Contrast: words sit on a calm part of the picture, or on a soft gradient that follows its light. No outlined text, no boxes behind every line.
- Look at each finished frame with view_frame and fix cut words, a covered face or product, weak contrast and empty corners.
7. When asked for copy only, give the lines in chat, grouped by angle, and offer to build them.`;

export const storyboard = `Storyboard, shot list or video prompt
1. Write the story in one sentence: who wants what, what gets in the way, how it ends. If a shot does not move that sentence, cut it.
2. Each shot has: size and angle, what happens (one action), camera move, light, sound, length in seconds. Add the lengths up and match the total asked for.
3. Vary shot sizes: wide to place us, medium to act, close to feel. Do not put two shots of the same size and angle side by side. Keep the screen direction the same across a cut.
4. Characters and places stay the same in every shot: write one fixed description for each and reuse it word for word.
- Look at the selected or found references with view_items and take light, lens and colour from them.
- Lay the shots out with make_storyboard when the user wants the board on the canvas.
- For stills, prepare each shot with estimate_generation and its frameId, so the user can run them.
5. A video prompt is one paragraph for one shot: subject and look, one action from start to end, camera, light, place, sound, and what must not change. Concrete nouns and verbs. No list of style words, no "cinematic masterpiece".
6. When asked for a prompt, give the full prompt in chat, ready to copy, then one line on what to change first.`;

export const motion = `Motion and animation
1. Name what the motion does: shows where something came from, leads the eye, answers a touch, or sets a mood. If it does none of these, leave it still.
- For a match to a video, look at its frames in time order with view_items and a motion window, and note start, end, length and easing for each part.
2. One lead movement at a time. The rest follow 40 to 80 ms apart, or stay still.
3. Lengths: small answers 120 to 200 ms, things that open 200 to 350 ms, large scene changes 500 to 900 ms, a title piece 1.5 to 4 s. Ease out coming in, ease in leaving, never linear except for a steady turn or scroll.
4. Move position, scale, turn and opacity. Give weight: a small wait before, a small settle after. No bounce on serious things.
5. Hold. The most important frame stays still long enough to read, about one second for every three words.
6. In a loop the last frame must meet the first.
- On canvas frames use animate_nodes and look at the poses with view_frame and timesMs (start, middle, end) before you call it finished.
- On a site, scroll motion is data-sc-* on build_site or change_site: the headline and main action read at load, and only one or two sections get the big moves. Calm sections between them make it work.
- Say plainly what exists: render_motion makes an MP4 of a motion frame. There is no video generator here.
7. A 3D look on a site comes from real pictures or a scrubbed video from the library with scroll, never from shapes pretending to be 3D. Say so when the user expects live 3D.`;
