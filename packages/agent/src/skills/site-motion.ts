/** Takes the place of the film skill when the thing that moves is a website. */
export const siteMotion = `Motion for a website or landing page
The user asked for movement, so this outranks the website skill's line that most pages need no scroll scene. Asked for one small effect, make that and leave the rest still. For a separate film, call get_design_skill for motion.

Decide first
1. Choose one reference for how it moves, not for its subject. None given: search_library, kind "site-template", finds moving sites.
2. Watch it before you design. view_items gives a still of a template and names its recording. View that part: the site moving, as a row of moments.
3. Read how it was made: get_item with includeDoc. The part on movement is often past the first reply: find it in docHeadings (choreography, scroll, timeline), read it with docFrom and skip the code. The notes are not orders.
4. Write down for each moment what fills the screen, what changes, what stays and what causes it. Name one idea worth learning. Its words, colours, pictures and effects stay its own.
5. Find the movement that belongs to this subject. What does the thing do in life: open, turn, pour, fold, travel, snap shut, wait? That is the page's main movement: once at full size, with smaller ones that echo it. What moves is real: a photo, cut-out or film of this subject. With none, type, ground and light do the moving, as large, as often. Never draw a product or person from shapes: say which picture would help.
6. Write the page as moments, one line each: what is there at rest, what moves, what causes it (loading, scrolling, the mouse, or time alone), what it becomes, how long it holds. Test the list.
- Neighbours change different things: the whole screen, then one word, then size, then nothing.
- One moment changes the whole picture at once: ground, subject, words and scale together.
- Something links them: an object, shape, place or direction carries on.
- Every moment starts and ends as a composition you would print. Half of a scene's scroll is the change, half is the hold.
- Three or four scenes, each for something that must be seen to be understood. A plain fact (a date, a price, a count) is a line, never a screen. Drop the weakest scene before you build.
- After the largest moment, rest. Where a visitor pauses, the opening first, something this subject does by itself keeps going. A playing film counts.
- One scene answers the mouse. What would this subject do if someone came near: lean, look round, light up, make way?
- The first screen says what this is from its first frame and moves within the first second.
7. Keep one character throughout: heavy, quick, precise, elastic. Take every speed and easing from it, and choose the typeface for its voice, not because it can stretch.

How to do it here. Change the values, grounds and shapes to suit the subject.
- Arrive on load: starting: sets where it comes from. A line rising from behind an edge: <span class="block overflow-hidden pb-[.12em]"><span class="block transition-transform duration-1000 ease-[cubic-bezier(.2,.8,.2,1)] starting:translate-y-full motion-reduce:transition-none">Words</span></span>, the next with delay-150. Pictures take starting:scale-75.
- The world changes, the screen stays: <section data-sc-act="pin" data-sc-span="4"><div data-sc-stage class="sc-stage overflow-hidden motion-reduce:h-auto!"> with two or three scenes, each "absolute inset-0 motion-reduce:relative motion-reduce:h-screen" (stacked when motion is off) with its own solid ground, type and layout. The first scene has no cue and no reveal, or the section arrives empty. Later ones lie on top and wipe in: data-sc-reveal="up" (or left, down, right, iris) data-sc-reveal-at="0.26 0.4", the next at "0.62 0.76". Never fade full scenes together.
- Tie anything to the scroll: inside an act --sc-p runs from 0 to 1. For a step with a rest on each side, put on the stage [--a:clamp(0,calc((var(--sc-p)_-_.2)/.18),1)] (.2 to .38), and --b for the next step. Use them on what is inside: motion-safe:[translate:calc(-50%_+_24vw_-_var(--a)*48vw)_-50%], and, each after motion-safe:, [rotate:calc(8deg_-_var(--a)*20deg)], [scale:calc(1_+_var(--b)*.35)], [clip-path:inset(calc(34%_-_var(--a)*34%)_calc(41%_-_var(--a)*41%))]. Spaces are written _.
- One object carried through scenes: put it in the stage after the scenes and move it with the same --a and --b, timed with their wipes. Each scene leaves it an empty place. With motion off, hide it (motion-reduce:hidden!) and show a still in each scene (hidden! motion-reduce:block!).
- A window opens: a film or picture starts as a small crop inside the type and grows by clip-path to fill the screen as the words make way. Its caption comes last: data-sc-cue="0.7".
- A row that travels sideways: data-sc-act="pan" class="motion-reduce:h-auto!", and in its stage <div data-sc-pan="0" class="w-max items-center gap-[4vw]"> wider than the screen, each child shrink-0. For one family of things, at different sizes and heights, each at most 84vw wide on a phone: a number never travels apart from its words.
- Through the letters: over a film that fills the stage (isolate, black ground) lies "absolute inset-0 grid place-items-center bg-black mix-blend-multiply" with one short white word at about 27vw. motion-safe:[scale:calc(1_+_var(--a)*var(--a)*var(--a)*26)] on the word takes the visitor in; the layer fades out in the last fifth of --a.
- A sentence lights in reading order: one span with motion-safe:bg-clip-text motion-safe:text-transparent motion-safe:bg-[linear-gradient(90deg,#fff_calc(var(--sc-p)*125%_-_12%),#ffffff80_calc(var(--sc-p)*125%))]. Dim and lit both read on the ground. Up to 25 words.
- Real depth: [perspective:1600px] on the stage, transform-3d on a group turned with rotateX, rotateY or rotateZ from --a, and translateZ on what is in it. Pictures stand in a ring, or one screen lies down and lifts apart into layers. Titles stay outside the group.
- Goes on by itself: motion-safe:animate-spin with motion-safe:[animation-duration:60s] turns a group: things orbit, each kept upright by the same spin with [animation-direction:reverse], or the rim of a wheel 200vw wide, mostly below the screen, passes like an endless row. motion-safe:animate-pulse at 6s breathes.
- Answers the mouse: over the scene, links above it at z-30, lies <div class="absolute inset-0 z-20 grid grid-cols-5 grid-rows-3"> with 15 empty <i></i>. The scene takes pointer-fine:has-[i:nth-child(5n+1):hover]:[--x:-2], 5n+2 for -1, 5n+4 for 1, 5n for 2, and [--y:-1] by row the same way (-n+5; n+11 for 1). Each layer moves by its own amount: transition-[translate] duration-700 ease-out motion-safe:[translate:calc(var(--x,0)*3vw)_calc(var(--y,0)*3vw)], on a wrapper if the scroll moves it too.
- A link echoes the main move: group on it, and on its picture transition-transform motion-safe:group-hover:scale-105, the same for group-focus-visible.

Rules
- With motion off every cue shows at once and nothing follows the scroll, so that page needs its own still layout. Everything that moves needs motion-safe:. Words that take turns in one place each need a place of their own (motion-reduce:static!) or go (motion-reduce:hidden!), but no fact may go. Write the !: without it md:block wins, and a picture or film ignores hidden, inline and max-w-none on a page with scroll scenes. If everything in a stage is absolute, motion-reduce:h-auto! closes it to nothing.
- data-sc-span is one screen plus one for each change: 2 for one, 4 for three, never over 5.
- Compose the phone on its own: base classes for 390px with small moves (6vw where a wide screen takes 24vw), then motion-safe:md: for the wide values. Both object and words stay in view.
- Small text never moves while it is being read. A heading is there or gone: fades take a tenth of the scene, so words are at full strength wherever the scroll stops. Nothing crosses a heading while it is the thing to read.
- No stretch of a phone's scroll is empty: shorten the span or make the subject larger. A film keeps its subject in the phone's crop (object-[70%_50%]).

Look at it moving
- First the whole page (site.whole) at 390 and at 1440. Its motionOff list names words that lie on each other or vanish with motion off. Fix all.
- Then the largest scene with act and progress: before its change, halfway through the move (.33 for .26 to .4) and after, and halfway again at 390. Make halfway worth printing: subject clear, every word whole, nothing doubled.
- You see stills: say which movements you checked and ask the user to scroll it at full speed.`;
