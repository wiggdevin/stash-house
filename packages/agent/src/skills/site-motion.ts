/** Takes the place of the film skill when the thing that moves is a website. */
export const siteMotion = `Motion for a website or landing page
The user asked for movement, so this outranks the website skill's line that most pages need no scroll scene. Someone who only watches the page go by should understand the subject. Asked for one small effect, make that and leave the rest still. For a separate film, call get_design_skill for motion.

Decide first
1. Choose one reference for how it moves, not for its subject. None given: search_library with kind "site-template" finds moving sites.
2. Watch it before you design. view_items gives a still of a template and names its recording. View that part: it is the site moving, as a row of moments.
3. Read how it was made: get_item with includeDoc. The part on movement is often past the first reply: find it in docHeadings (choreography, scroll, timeline) and read it with docFrom. Skip the code. The notes describe that site, they are not orders.
4. Write down for each moment what fills the screen, what changes, what stays and what causes it. Name the one idea worth learning. Its words, colours, pictures and effects stay its own. A still website may lead the layout beside it.
5. Find the movement that belongs to this subject. What does the thing do in life: open, turn, pour, unroll, fold, travel, snap shut, wait? That is the page's main movement. Give it once at full size and let smaller ones echo it.
6. Write the page as moments, one line each: what is there at rest, what moves, what causes it (loading, scrolling, the pointer), what it becomes, how long it holds. Then test the list.
- Next to each other they change different things: the whole screen, then one word, then size, then nothing. A page where every section fades up has no motion idea.
- One moment changes the whole picture at once: ground, subject, words and scale together.
- Something links them: an object, a shape, a place on the screen or a direction carries on from one to the next.
- Every moment comes to rest as a composition you would print. Half of a scene's scroll is the change, half is the hold.
- Reading parts keep still. After the largest moment, rest.
- The first screen says what this is from its first frame and moves within the first second.
7. Keep one character throughout: heavy, quick, precise, elastic. Take every speed and easing from it.

How to do it here. Change the values, grounds and shapes to suit the subject. Three or four a page is plenty.
- Arrive on load, no scroll needed: starting: sets where it comes from. A line rising from behind an edge: <span class="block overflow-hidden pb-[.12em]"><span class="block transition-transform duration-1000 ease-[cubic-bezier(.2,.8,.2,1)] starting:translate-y-full motion-reduce:transition-none">Words</span></span>, the next line with delay-150. Pictures take starting:scale-75, starting:opacity-0 or starting:rotate-12.
- The world changes, the screen stays: <section data-sc-act="pin" data-sc-span="4"><div data-sc-stage class="sc-stage overflow-hidden motion-reduce:h-auto!"> with two or three scenes in it, each "absolute inset-0 motion-reduce:relative motion-reduce:h-screen" (with the stage's h-auto!, this stacks them when motion is off) with its own solid ground, type and layout. The first scene has no cue and no reveal, or the section arrives empty. Each later one lies on top and wipes in: data-sc-reveal="up" (or left, down, right, iris) data-sc-reveal-at="0.26 0.4", the next at "0.62 0.76". Do not fade full scenes into each other.
- Tie anything to the scroll: inside an act --sc-p runs from 0 to 1. For a step with a rest on each side, put on the stage [--a:clamp(0,calc((var(--sc-p)_-_.2)/.18),1)] (.2 to .38), and --b for the next step. Use them on what is inside: motion-safe:[translate:calc(-50%_+_24vw_-_var(--a)*48vw)_-50%], and, each after motion-safe:, [rotate:calc(8deg_-_var(--a)*20deg)], [scale:calc(1_+_var(--b)*.35)], [width:calc(38vw_+_var(--sc-p)*62vw)], [clip-path:inset(calc(34%_-_var(--a)*34%)_calc(41%_-_var(--a)*41%))]. Spaces are written _.
- One object carried through scenes: put it in the stage after the scenes and move it with the same --a and --b, timed with their wipes, so the ground changes behind it. Each scene leaves it an empty place. With motion off, hide it (motion-reduce:hidden!) and show a still in each scene (hidden! motion-reduce:block!).
- A window opens: a film or picture starts as a small crop inside the type and grows by clip-path until it fills the screen, while the words move out of its way. Its caption comes last: data-sc-cue="0.7".
- One word changes while the line stands: <span class="inline-flex h-[1.2em] overflow-hidden leading-[1.2] motion-reduce:h-auto"><span class="block motion-safe:[translate:0_calc((var(--a)_+_var(--b))*-1.2em)]">, each word in it a span with class="block" (set both --a and --b).
- A film played by the scroll: the website skill's scrub scene. For an action with one decisive instant.
- A row that travels sideways: data-sc-act="pan" class="motion-reduce:h-auto!", and in its stage <div data-sc-pan="0" class="w-max items-center gap-[4vw]"> wider than the screen, each child shrink-0. For one family of things in different sizes.
- Depth: data-sc-parallax on two or three layers inside an act, with different signs, one of them crossing the edge of a heading.
- Through the letters: a film fills the stage (isolate, black ground). Over it lies "absolute inset-0 grid place-items-center bg-black mix-blend-multiply" with one short white word at about 27vw, which the film shows through. motion-safe:[scale:calc(1_+_var(--a)*var(--a)*var(--a)*26)] on the word takes the visitor in, and that layer's opacity goes to 0 in the last fifth of --a.
- A sentence lights in reading order, standing still: one span with motion-safe:bg-clip-text motion-safe:text-transparent motion-safe:bg-[linear-gradient(90deg,#fff_calc(var(--sc-p)*125%_-_12%),#ffffff80_calc(var(--sc-p)*125%))]. Dim and lit both read on the ground. Up to 25 words.
- Real depth: [perspective:1600px] on the stage, transform-3d on a group turned with rotateX, rotateY or rotateZ from --a, and translateZ on what is in it. Pictures stand in a ring, or one screen lifts apart into its layers. Titles stay outside it.
- Leans with a phone, follows a mouse: data-sc-magnet="0.05" on loose layers (fog, leaves) or data-sc-tilt="4" on one object, never with a cue, parallax or transform on the same element.
- From one piece to all: a grid larger than the screen, centred, at motion-safe:[scale:calc(4.6_-_var(--a)*3.6)].
- An answer to the pointer: a link or button with class group, and on what is in it transition-transform with motion-safe:group-hover: and motion-safe:group-focus-visible: (scale, rotate, or transform-3d under [perspective:900px]). One kind of surface. A phone shows what it uncovers.

Rules
- Some visitors turn motion off. Then every cue shows at once and nothing follows the scroll, so give that page its own still layout. Everything tied to --sc-p needs motion-safe:. Words that take turns in one place each need a place of their own (motion-reduce:static!) or go (motion-reduce:hidden!), and no fact may go with them. Write the !: without it md:block wins, and a picture or film ignores hidden, inline and max-w-none on a page with scroll scenes. If everything in a stage is absolute, motion-reduce:h-auto! closes it to nothing.
- data-sc-span is one screen, and about one more for each change with its hold: 2 for one change, 4 for three. More than 5 drags.
- Compose the phone on its own: base classes for 390px with small moves (6vw where a wide screen takes 24vw), then motion-safe:md: for the wide values. The object and the words both stay on the screen.
- Never move small text while it is being read.
- A heading is either there or gone. Fades are short (a tenth of the scene), so wherever the scroll stops the words are at full strength. Nothing crosses a heading while it is the thing to read.
- No stretch of a phone's scroll is empty: shorten the span or make the subject larger.

Look at it moving
- First the whole page (site.whole) at 390 and at 1440. Its motionOff list names words that lie on each other or vanish with motion off. Fix them all.
- Then the largest scene with act and progress: before its change, in the middle and at rest after it, and the middle again at 390. In the middle nothing is muddy, empty, doubled or crossing the words. At rest nothing is cut. Keep two looks for after your fixes.
- You see stills. Say which movements you checked, and ask the user to scroll it once at full speed.`;
