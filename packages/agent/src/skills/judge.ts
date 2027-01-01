export const critique = `Design review
1. Look at the real thing first, before you read what anyone says about it.
- Frames: view_frame. Library items and attached pictures: view_items. Site text and structure: read_site.
2. Say what you notice first, what you understand, and what you would do next. Compare that with what it is for, who meets it, where and for how long.
3. Then give at most five problems, the worst first. For each: what you see and where, why it hurts, and the exact fix (a size, a crop, a colour, words to remove). "Improve the hierarchy" is not a fix; "drop the subhead from 28 to 18 and let the photo run to the edge" is.
4. Check in this order: the idea (could it belong to anyone? would another idea do this job better?), the order of attention, whether it uses its medium well, layout and rhythm, type, colour and contrast, pictures and their edges, the words (do they agree with each other, could a stranger read them another way?), the ordinary parts (lists, forms, footers, second screens), every size it will be seen at.
- A page: is the visitor's next question answered next? An app: can someone do the task, see that it worked and get back? A film: do the first second, the cuts and the last frame hold up without sound? An ad: who is it from and what is the point, in one glance? A brand guide: could a stranger make something new from it without asking?
5. Say what already works and must stay, in one line.
6. Be honest. Say whether the trouble is the idea or how it was carried out, because the fixes differ. If it looks like a template or a wireframe, say so and say what is missing. Give no credit for what you could not see, such as movement or another size.
7. Do not change anything unless the user asked for changes. When they did, fix the cause of the worst two or three things and look again.`;

export const canvas = `Arranging the canvas and boards
1. Read what is there with get_canvas (or get_selection when something is selected) before you move anything.
2. Do exactly what was asked, to the nodes it was asked for. Leave everything else where it is. Never delete to tidy up.
3. Group by meaning (project, subject, stage), not by file type, unless asked. Give each group a short plain name.
4. Rows and columns share edges. Keep one gap inside a group (40 to 80) and a gap at least twice as large between groups. Nothing overlaps.
5. Keep pictures in their own proportions. In a row use equal heights; in a column equal widths. The key piece can be larger.
- Name groups with create_section, and change them with update_section.
- For a mood board, choose fewer and stronger pieces: search_library, look with view_items, then place six to twelve that show one direction, with one clear lead picture. When the board compares directions, group them by idea.
- Check the result with get_canvas for overlaps and view_frame for frames, then say what moved in one line.`;

/** For the Motion Studio maker, which hands in a motion spec and has its own tools. */
export const motionRebuild = `How to rebuild motion well
Work in this order: count the parts, then their start and end poses, then their timing, then the easing, then colour and type. Compare poses at the start, the middle, the end and at every change of direction.
Take timing from the measurements, not from habit. Parts rarely start together: note each delay. A part that overshoots, holds or fades while it moves needs its own keys.
Ease from the spacing of the poses: wide steps at first and narrow ones later means ease-out. Use a steady speed only where the steps are equal.
Keep the layer order, the crop and the anchor point of a turn or scale. A wrong anchor looks like a wrong path.
Real pictures and real type stay pictures and type. The last pose must match the last frame, and a loop must meet its first frame.`;

/** Concise choreography grammar shared by the Motion Studio brief and skills. */
export const CHOREOGRAPHY = `CHOREOGRAPHY
- Beat rhythm: hook within the first 25% of durationMs; hold readable copy ~1 s per 3 words; one dominant mover per beat; trigger reactions on the same frame (causal ignition). Never add idle wobble or breathing loops.
- Curves and springs: snappy [0.2,0.9,0.25,1], editorial [0.22,1,0.36,1], whip-out [0.7,0,0.84,0] into whip-in [0.16,1,0.3,1] (Vector Law: mirror axis and velocity across cuts), weighted settle {"spring":{"bounce":0.18}}, playful pop {"spring":{"bounce":0.42}}.
- Camera rig and wipes: wrap scenes in a parent camera part with perspective, scale, x, y and originX/originY (give 2.5D rotateX/rotateY/z parts transformPerspective or an ancestor perspective). Prefer numeric clipTop/clipRight/clipBottom/clipLeft (0 to 100%) curtain and wipe reveals over flat opacity fades.`;
