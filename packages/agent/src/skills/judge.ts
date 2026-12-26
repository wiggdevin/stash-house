export const critique = `Design review
1. Look at the real thing first.
- Frames: view_frame. Library items and attached pictures: view_items. Site text and structure: read_site.
2. Say in one line what it is trying to do and whether it does it in the first two seconds.
3. Then give at most five problems, the worst first. For each: what you see and where, why it hurts, and the exact fix (a size, a crop, a colour, words to remove). "Improve the hierarchy" is not a fix; "drop the subhead from 28 to 18 and let the photo run to the edge" is.
4. Check in this order: the idea (could it belong to anyone?), what the eye hits first, picture quality and crop, type size range, spacing rhythm, colour and contrast, alignment, the words, phone size.
5. Say what already works and must stay, in one line.
6. Be honest. If it looks like a template or a wireframe, say so and say what is missing (usually a real picture, a clear lead element, or facts).
7. Do not change anything unless the user asked for changes. When they did, fix the worst two or three things and look again.`;

export const canvas = `Arranging the canvas and boards
1. Read what is there with get_canvas (or get_selection when something is selected) before you move anything.
2. Do exactly what was asked, to the nodes it was asked for. Leave everything else where it is. Never delete to tidy up.
3. Group by meaning (project, subject, stage), not by file type, unless asked. Give each group a short plain name.
4. Rows and columns share edges. Keep one gap inside a group (40 to 80) and a gap at least twice as large between groups. Nothing overlaps.
5. Keep pictures in their own proportions. In a row use equal heights; in a column equal widths. The key piece can be larger.
- Name groups with create_section, and change them with update_section.
- For a mood board, choose fewer and stronger pieces: search_library, look with view_items, then place six to twelve that agree on one feeling, with one clear lead picture.
- Check the result with get_canvas for overlaps and view_frame for frames, then say what moved in one line.`;

/** For the Motion Studio maker, which hands in a motion spec and has its own tools. */
export const motionRebuild = `How to rebuild motion well
Work in this order: count the parts, then their start and end poses, then their timing, then the easing, then colour and type. Compare poses at the start, the middle, the end and at every change of direction.
Take timing from the measurements, not from habit. Parts rarely start together: note each delay. A part that overshoots, holds or fades while it moves needs its own keys.
Ease from the spacing of the poses: wide steps at first and narrow ones later means ease-out. Use a steady speed only where the steps are equal.
Keep the layer order, the crop and the anchor point of a turn or scale. A wrong anchor looks like a wrong path.
Real pictures and real type stay pictures and type. The last pose must match the last frame, and a loop must meet its first frame.`;
