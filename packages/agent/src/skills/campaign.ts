export const brand = `Brand and identity
1. Start from what is true: what they make, for whom, who else does it, and what they would never say. Take it from the user, their files and the library. Ask for a missing fact in one line instead of inventing it.
2. Choose one idea and write it in a sentence. Colour, type, pictures, layout and words must all come from it.
- Look at three to five references with search_library and view_items, across different fields and not only the client's own.
3. When the user asks for directions, give two or three that differ in idea, not only in colour. Name each by its idea and recommend one with a reason.
4. Say what never changes and what may, and where: strict on some things, free on others. A brand is the smallest set of rules that keeps very different things recognisable.
5. Colour: for each one its name, value, job and rough share, and show the shares on a real piece. Show the name in every pair that may carry it, side by side, with the contrast checked. As many colours as the brand's real work needs, and no more.
6. Type: a font for each job the brand has (a big line, long reading, small facts, numbers), and what to use when the font is missing. Set the brand's real words, never "Aa" alone, and write the size, line gap and letter gap on that setting, where they can be seen.
- Find the fonts with search_library (kind font-family), so they can really be used.
7. Layout: draw the grid and margins over one full page and one nearly empty page.
8. Pictures: give the rule in a line (light, distance, subject, colour), then show it: a real picture that follows it, large, and one that breaks it. With no fitting picture, leave one marked place for it and tell the user. Never fill a page with words about pictures.
9. Voice: a few lines the brand would say, each beside one it would not.
10. Logo: never draw, trace or invent a mark with shapes. Use the file the user gives, with its clear space, smallest size and how it sits on light, dark and pictures, in tall, wide and tiny spaces. Without one, set the name in a chosen font and call it a wordmark draft.
11. Show the brand in use on two or three real things. Every example is finished work: it carries all the facts a real one needs, with sample facts marked as samples, and one shows the hardest case (the least room, the longest name).
12. Build a guide around the decisions someone has to make, one to a page or section. The thing itself is large, its exact values sit on it where they are measured, and a line or two says the rule. Show where it breaks beside it. If the words take more room than the thing, cut the words.
13. Give the guide a pace: a page that is all one colour or picture, a page that is nearly empty, a page full of examples. The brand's idea names the parts and shapes the pages, so the guide is itself an example of the identity.
14. Then use the guide as a stranger would. Hold every example against every rule, and each value against every other place it appears. Say which rules do not apply to the guide's own pages. Every choice left open is a missing instruction, so add it.
- make_brand_kit lays out one overview page (colours, type, logos). For a guide of several pages use create_frame with brand-page, ten at most, and put each page's parts in with one add_elements call.
- For a guide to read online, build a site with build_site.
- Look at the result with view_frame and fix weak contrast, crowding, missing rules and any page that looks like a template.`;

export const ad = `Ads and social posts
1. Settle who sees it, where, for how long, with or without sound, and the one thing they should think or do. One ad says one thing to one person: write that sentence first, in their words.
2. Find the angle before the layout: the problem, the result, the proof, a comparison, a demonstration, the moment of use, an unexpected truth. Choose the one that would make this person stop, and that only this product can claim.
3. Choose what carries it: a picture, a line, the product doing something, or a contrast between two things. Words and picture do different jobs. If the headline only describes the picture, change one of them.
- When a picture carries it, find it with search_library and look at it with view_items before you place it. Do not use a flat box or a gradient in its place.
4. Use the fewest parts that do the job, and give each a clear rank. Someone who sees it for one second should still know what is offered and who it is from: plain words close to the main line and a look of its own, not only a logo or a strip at the foot.
5. A set has one thing that never changes (a crop, an arrangement, a voice, a colour with a job) and a different argument in each piece. Put them in a row: one family, and no two the same ad. Prove only with facts the user gave: no invented offers, prices, reviews, counts or deadlines.
- Build a still with compose_ad, or in a create_frame ad frame when the layout needs to be your own. An ad that moves is built in a motion frame from the start (create_frame with motion-wide, motion-vertical or motion-square): an ad frame cannot be animated or made into an MP4.
6. Design each size again instead of cropping one. On 9:16 keep words and logos out of the top 14% and the bottom 20%, where the app puts its own buttons. Check that it reads at the size of a thumb.
7. Words over a picture sit on a calm part of it, or on something that belongs to the design and keeps them readable.
8. A moving ad: something happens in the first second, it makes sense without sound, and it ends on a still frame with the name and what to do.
- Look at each finished frame with view_frame, at the width of a phone and large. Name the worst fault in each (a point that comes late, small facts, cut words, a covered face or product, weak contrast, two things shouting), fix it and look again. Then look at the set together.
9. When asked for copy only, give the lines in chat, grouped by angle, and offer to build them.`;

export const storyboard = `Storyboard, shot list or video prompt
1. Write in one sentence what changes for the viewer from the first shot to the last: what they learn, want or feel. If a shot does not move that, cut it.
2. Choose the shape that suits it: a small story, a demonstration, a build-up, a contrast, a list with a turn. The first shot gives a reason to watch the second.
3. Each shot has: its purpose, size and angle, what happens from start to end, camera move, light, sound, length in seconds and how it joins the next one. Add the lengths up and match the total asked for.
4. Choose framing and cuts for meaning. Wide places us, close makes us feel, and the same frame repeated can show time or change. Keep left and right the same across a cut, or break it on purpose and let the viewer find their feet.
5. Characters, places and things stay recognisable: write one fixed description for each and reuse it word for word, and note any change that is meant (a coat comes off, night falls).
- Look at the selected or found references with view_items and take staging, light, lens and rhythm from them.
- Lay the shots out with make_storyboard when the user wants the board on the canvas.
- For stills, prepare each shot with estimate_generation and its frameId, so the user can run them.
6. Read the pictures in order without the captions. Is it clear what happens, where we are and why it ends there? Say which shots still need a picture, a place or a decision.
7. A video prompt is one paragraph for one shot: subject and look, one action from start to end, camera, light, place, sound, and what must not change. Concrete nouns and verbs. No list of style words, no "cinematic masterpiece".
8. When asked for a prompt, give the full prompt in chat, ready to copy, then one line on what to change first.`;

export const motion = `Motion and animation
1. Know which kind it is: an answer to a touch, movement on a page as people scroll, a piece that stands alone (a title, a logo, a social clip, an MP4), or a match to a reference.
- For a match to a video, look at its frames in time order with view_items and a motion window, and note start, end, length and easing for each part. Measure, do not assume.
2. For a piece that stands alone, settle where it plays, its shape, length, frame rate, and whether anyone will hear it. Then write the beats before you move a layer: the second it starts, what is on screen, what changes and why. The first frame already gives a reason to stay, and within the first quarter someone who knows nothing can say what the thing is. Mark each hold, and shorten it when the viewer has finished reading or seeing the change. A piece that tells something has one turn; a loop, a sign or a demonstration may need none.
- Once a viewer has seen that this causes that, showing it again adds nothing. Each further time it must do something visibly its own that they could name, or it is cut and its time goes to the next beat.
- The end answers what the middle set up: the viewer sees the result, or is left on the edge of it. It does not undo it or play it again. It holds, with the name or the point.
3. Give the movement a character that comes from the subject (heavy, quick, precise, drifting, playful) and take speed, distance, easing and overshoot from it. Keep that character from start to end.
4. One thing leads the eye at a time, and the rest supports it: when many parts could move, one moves and the others answer or wait. Plan entrances, overlaps, holds and exits together: each new thing starts from where the eye already is. Join two scenes on a shared shape, place, direction or colour, or cut hard on purpose. To show a change, keep the thing in the same position across the cut.
5. Hold. Words stay still long enough to read once they have arrived, about one second for every three words. Contrast of fast and still is what gives rhythm.
6. In an interface: small answers 120 to 200 ms, things that open 200 to 350 ms, large changes 500 to 900 ms, ease out coming in and ease in leaving. A film sets its own times from its beats.
7. In a loop the last frame meets the first in place, speed and light.
- On canvas frames use animate_nodes (position, scale, turn and opacity). Look at the poses with view_frame and timesMs: the first frame, the middle of every change, every hold and the last frame, not only start, middle and end. The first and last should each work as a poster.
- On a site, scroll motion is data-sc-* on build_site or change_site: the headline and main action read at load.
- render_motion makes an MP4 of a motion frame. There is no video generator here, so say plainly what exists.
8. A 3D look comes from real pictures or a video from the library, never from shapes pretending to be 3D. Say so when the user expects live 3D.
9. You see still frames, not playback. Say which movements you checked and that the user should watch it once at full speed.`;
