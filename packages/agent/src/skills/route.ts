import { DESIGN_SKILL_NAMES, type DesignSkill } from "@stash/schema";

export const SKILLS_PER_MESSAGE = 2;
/** What is known when a message arrives. The choice uses words and the canvas only: no model call, so it costs no time. */
export interface SkillRequest {
  message: string;
  /** The panel this message opens, if any. */ panel?: string | null;
  /** It came from the start card of an empty site frame. */ siteStart?: boolean;
  /** The frames it is about: selected, or holding a selected layer. */ frames?: readonly { makeType: string; device?: string | null }[];
  /** What this chat last built. */ lastBuilt?: { makeType: string; device?: string | null } | null;
  /** The user's earlier messages, newest first. */ earlier?: readonly string[];
}

const FIRST = 3, SECOND = 4, CONTEXT = 3, SCREEN = 4.5;
const QUOTED = /"[^"]*"|“[^”]*”/g;
/** The text with quoted copy blanked, every other character in its place. A quoted name of a movement, as in: a "parallax" effect, is no copy. */
const unquoted = (s: string) => s.replace(QUOTED, (q, at: number) => (/^ (?:scroll(?:ing)? )?(?:effects?|animations?|transitions?|motion|movement)\b/.test(s.slice(at + q.length)) ? q : " ".repeat(q.length)));
/** What a page does as someone scrolls. Outside quoted copy it counts in full wherever a message says it. */
const SCROLLS = /\b(?:as|when|while) (?:i|you|we|they|people|someone|visitors?) scrolls?\b|\bscroll(?:ing)? (?:back|through|down|past)\b/;
/** A finished moving piece asked for by name. Not a page or an app that moves, and not the plan for a film (a storyboard, a video prompt). */
const FILM = /\b(?:mp4s?|gifs?|motion (?:graphics?|pieces?|designs?|reels?)|(?:title|opening|end) (?:sequences?|cards?)|(?:logo|title) (?:reveals?|animations?|stings?)|(?:animated|moving|motion|video) (?:ads?|adverts?|posts?|posters?|logos?|titles?|banners?)|(?:\d+|five|six|ten|fifteen|twenty|thirty|sixty)[- ]?(?:s|secs?|seconds?) (?:[\w-]+ ){0,2}?(?:videos?|clips?|films?|spots?|ads?|teasers?|loops?|animations?|promos?)|(?:video|tv|promo|social|launch) (?:spots?|clips?|teasers?))\b/;
/** A film asked for as the thing to make, with no plan for one named. "Clip" is also a verb and a hair clip, so it needs a word before it that fits a film. */
const MAKE_FILM = /\b(?:make|create|build|design|produce|render|animate|edit)\b[^.!?]{0,40}\b(?:videos?|films?|trailers?|reels?|(?:an?|some|two|three|four|\d+|short|quick|little|video|film|social|promo|looping|silent|funny) clips?(?![- ](?:art|path|mask)))\b/;
/** A film named only as what a still thing is for, about or taken from: "a poster for a film", "a still image from this video". */
const FILM_NAMED = String.raw` (?:(?:an?|the|this|that|these|those|my|our|your|their|its|his|her)\b )?(?:[\w'-]+ ){0,3}?(?:videos?|films?|movies?|trailers?|clips?|reels?|gifs?|mp4s?)\b`;
const FOR_FILM = new RegExp(String.raw`\b(?:for|about|of)${FILM_NAMED}`, "g"), FROM_FILM = new RegExp(String.raw`\b(?:for|about|of|from)${FILM_NAMED}`, "g");
/** A web page or a part of one, by name. */
const PAGE_PART = String.raw`(?:(?:web|landing|home)[ -]?pages?|pages?|(?:web ?|micro ?)?sites?|one[- ]pagers?|hero|header|footer|sections?|backgrounds?)`;
/** A word for making and then a film, with nothing of a page between them: "make a hero with a video" asks for the hero, "make a hero video" for the film. "A video slider" is no film. */
const FILM_ASKED = new RegExp(String.raw`\b(?:make|create|build|design|produce|render|generate|animate|edit|give me|want|need|turn [^.!?]{1,40}? into)\b((?:(?!\b${PAGE_PART}\b(?! (?:videos?|films?|clips?|loops?|animations?|gifs?)\b))[^.!?]){0,40}?)(?:${FILM.source}|\b(?:videos?|films?|trailers?|reels?)\b|\b(?:an?|some|two|three|four|short|quick|little|looping|silent|funny|hero) clips?\b)(?![- ](?:${PAGE_PART}|galler(?:y|ies)|players?|apps?|sliders?|carousels?|grids?|walls?|embeds?|modals?|lightbox(?:es)?|thumbnails?|cards?|blocks?|components?|librar(?:y|ies)|art|paths?|masks?)\b)`, "g");
/** The film that follows is one there already is: "make the video autoplay", "turn this film into a page". */
const THAT_ONE = /\b(?:the|this|that|these|those|my|our|your|their|his|her|its)\b(?:(?!\b(?:an?|another|one|some|new|as)\b).)*$/;
/** It answers the person watching, so it is part of a page. */
const ANSWERS = /\b(?:on|when) (?:hover|click|tap|load)\w*\b|\bauto-?plays?\b/;
/** A film put in a page, or wanted on one, is work on the page: "a video in the hero of our website", "I need a video on our homepage", "a video behind the headline". */
const PLACED = new RegExp(String.raw`(?:\b(?:in|into|inside|within)|\b(?:want|need|give me)\b[^.!?]{0,60}? on) (?:(?:the |a )?(?:top|bottom|start|end|front|back|hero|header|footer|background) of )?(?:(?:the|an?|this|that|my|our|your|their|his|her|its) )?(?:[\w-]+ ){0,2}?${PAGE_PART}\b(?!'|[- ]style)|\b(?:behind|beside|next to|under|underneath|above|below|between|instead of|in place of) (?:the|this|that|my|our|these|those) (?:[\w-]+ ){0,2}?(?:${PAGE_PART}|headlines?|headings?|titles?|text|copy|words|buttons?|menu|nav|form|cards?|photos?|pictures?|images?)\b`);
/** Where a film goes or what it is about: "for the top of our web page", "that sends people to our landing page". */
const ITS_PAGE = /\b(?:for|on|onto|to|into|in|at|of|from|about) (?:(?:the |a )?(?:top|bottom|start|end|front|back|hero|header|footer|background) of )?(?:(?:the|an?|this|that|my|our|your|their|his|her|its) )?(?:(?!(?:and|plus|with|an?)\b)[\w'-]+ ){0,2}?(?:(?:web|landing|home)[ -]?pages?|pages?|(?:web ?|micro ?)?sites?)(?: (?:hero|header|footer|banner|background))?\b/g;
/** Whether a new film is asked for. */
const asksForFilm = (s: string) => !SCROLLS.test(s) && !ANSWERS.test(s) && !PLACED.test(s) && [...s.matchAll(FILM_ASKED)].some((m) => !THAT_ONE.test(m[1]!));
/** For a film, the pages it is for are blanked, every other character in its place. They are not what is to be made. */
const withoutItsPage = (s: string) => (asksForFilm(s) ? s.replace(ITS_PAGE, (p) => " ".repeat(p.length)) : s);
/** The film is a second thing to make, beside its plan, in either order: "a storyboard and a title sequence". */
const FILM_TOO = new RegExp(String.raw`\bstory ?boards?,? (?:and|plus|then|also)\b[^.!?]{0,40}?${FILM.source}|${FILM.source},? (?:and|plus|then|also)\b[^.!?]{0,40}?\bstory ?boards?\b`);
/** What an ad is made of, when that is a film: "a campaign of three 15 second videos". */
const OF_FILMS = new RegExp(String.raw`\b(?:ads?|adverts?|campaigns?|posts?|carousels?|banners?) of (?:[\w'-]+ ){0,3}?${FILM.source}`);
/** A brand guide that is one page to read online. */
const GUIDE_PAGE = /\bbrand[- ](?:guidelines?|guides?|books?|manuals?) (?:web ?)?(?:page|site)\b/;
/** A page that is to move, in plain words: "a moving website", "a site that moves", "a landing page with lots of movement". Not a page about a movement, or for people who are moving house. */
const A_PAGE = String.raw`(?:web ?sites?|micro ?sites?|sites?|(?:(?:web|landing|home)[ -]?)?pages?|one[- ]pagers?)`;
const LOTS = String.raw`(?:(?:an?|lots?|plenty|tons?|some|more|full|of|real|really|big|bold|incredible|great|beautiful|amazing|cool|smooth|subtle|constant|scroll|page|sleek|modern|so|much|and) ){0,5}`;
const PAGE_MOVES = new RegExp(String.raw`\bmoving ${A_PAGE}\b|\b${A_PAGE} (?:that|which|where) (?:(?:everything|it|all|things|each|every|section|scene|screen|really|always|just|constantly) ){0,3}mov(?:es?|ing)\b(?=[.,;:!?]|$| (?:and|but|with|when|while|as|like|a lot|smoothly|beautifully)\b)|\b${A_PAGE}\b[^.!?;:]{0,40}?\b(?:with|has|have|full of|needs?|wants?) ${LOTS}movement\b(?! (?:class|classes|studio|school|therapy|coach|practice|director))`);
/** The first match in each list counts, once, so repeating a word does not add up. */
const WORDS: Record<DesignSkill, readonly (readonly [number, RegExp])[]> = {
  app: [
    [6, /\b(?:ios|iphone|ipad|android|smart ?phone|(?:mobile?|phone|native) ?(?:app|application)s?|app (?:screens?|designs?|mock[- ]?ups?|ui|ux|concepts?|ideas?|flows?)|onboarding (?:screens?|flow)|(?:mobile?|phone) (?:mock[- ]?ups?|screens?|ui|design))\b/],
    [5, /\bapps?\b/],
    // Websites have some of these too, so one of them alone never outranks a website that is selected.
    [SCREEN, /\b(?:home|lock|log ?in|sign ?[- ]?up|settings|welcome|splash|start) ?screens?\b/],
  ],
  website: [
    [6, /\b(?:web ?sites?|web[ -]?pages?|web design|landing[ -]?pages?|home[ -]?pages?|micro ?sites?|one[- ]pagers?|portfolio (?:site|page)|(?:mobile?|phone) (?:web ?)?sites?)\b/],
    [5, /\b(?:sites?|portfolio)\b/], [3, /\b(?:hero|nav ?bar|navigation|header|footer|headline|cta|call to action|sections?|pages?)\b/],
  ],
  brand: [
    [6, /\b(?:branding|rebrand(?:ing)?|brand[- ](?:identity|kits?|guidelines?|guides?|books?|manuals?|system|voice|board|directions?)|visual identity|logos?|wordmarks?|style ?guides?)\b/],
    [4, /\b(?:identity|packaging|colou?r (?:palettes?|schemes?|system)|palettes?|font pair(?:ing|s)?|type(?:face)? pair(?:ing|s)?|naming)\b/], [2, /\bbrand\b/],
  ],
  ad: [
    [6, /\b(?:ads?|adverts?|advertisements?|advertising|ad campaigns?|campaigns?|social (?:media )?(?:posts?|ads?|graphics?|media)|instagram|tik ?tok|facebook|linked ?in|billboards?|flyers?|flier|posters?|banners?|carousels?)\b/],
  ],
  motion: [
    [6, FILM], [5, SCROLLS], [5, PAGE_MOVES],
    [5, /\b(?:animat(?:e|es|ed|ing|ions?)|motion|3d|parallax|transitions?|easings?|kinetic|lottie|scroll(?:ing)? (?:effects?|animations?|interactions?|stor(?:y|ies)|telling)|smooth(?:er|ly)? scroll(?:ing)?|micro-?interactions?|title sequence)\b/],
    [4, /\b(?:dynamic|(?:comes?|coming|bring(?:s|ing)?|springs?) (?:[\w']+ ){0,3}?(?:alive|to life))\b/],
    [3, /\b(?:loops?|moving|movement)\b/],
  ],
  storyboard: [
    [6, /\b(?:story ?boards?|shot ?lists?|beat ?sheets?|video prompts?|prompts? for (?:a |an |the |this |my )?(?:[\w-]+ ){0,2}(?:video|film|clip|scene|movie|mp4|gif|reel)s?|seedance|kling|veo|sora|runway|higgsfield|hailuo)\b/],
    [4, /\b(?:shots?|scenes?|films?|movies?|trailers?|cinematic|screenplay|scripts?|videos?|reels?)\b/],
  ],
  picture: [
    [5, /\b(?:image prompts?|(?:generate|create|make|render)\b[^.!?]{0,40}\b(?:images?|pictures?|photos?|illustrations?)|photo ?shoots?|photorealistic|remix(?:ing)? (?:this |the |that |my |an? )?(?:image|picture|photo)|prompts? for (?:an? |the |this )?(?:[\w-]+ )?(?:image|picture|photo))\b/],
    [3, /\b(?:images?|pictures?|photos?|illustrations?|prompts?)\b/],
  ],
  remix: [
    [5, /\b(?:remix(?:es|ed|ing)?|recreat(?:e|es|ed|ing)|re-?imagin(?:e|ed|ing)|restyl(?:e|ed|ing)|redesign(?:s|ed|ing)?|in the style of|inspired by|same (?:style|vibe|look|feel)|make (?:it|this|that|these|them|everything) (?:look|feel) (?:more )?like(?! (?:magic|real|home|new|fun)(?:[.,!?;:]|$| (?:and|but|when|to|for|again)\b))|(?:look|feel)s? like (?:this|these|that|the reference)|based on (?:this|these|that|the|my)|similar to|clone|turn (?:this|it|that|these) into|like (?:this|these|that) (?:one|reference|image|site|design))\b/],
  ],
  components: [
    [6, /\b(?:components?|widgets?|ui kits?|design systems?|component sets?)\b/],
    [4, /\b(?:toggles?|sliders?|drop ?downs?|modals?|tool ?bars?|tabs|tool ?tips?|date pickers?|input fields?|buttons?|check ?box(?:es)?)\b/],
  ],
  critique: [
    [6, /\b(?:critiques?|(?:design|ui|ux|visual) (?:reviews?|audits?|feedback)|(?:review|audit|critique|judge|rate|roast) (?:this|it|my|the|these)|what do you think|what(?:'?s| is) wrong with|(?:give|get|want|any) (?:me |some |your )?(?:honest )?feedback|why (?:is|does|do|are) (?:this|it|these|the)\b[^.!?]{0,40}\b(?:bad|terrible|ugly|off|cheap|boring|wrong|weak))\b/],
    [3, /\b(?:nicer|better|improve|polish|premium|terrible|ugly|boring|feedback|thoughts)\b/],
  ],
  canvas: [
    [6, /\b(?:mood ?boards?|(?:arrange|re-?arrange|organi[sz]e|re-?organi[sz]e|tidy|declutter|line up|align|sort|group|spread out|clean up|label) (?:up |all |out )?(?:this|these|the|them|my|it|everything|all|by|into|canvas|board|images?|items?|references?|frames?))\b/],
    [5, /\b(?:(?:exact|same) position|left-aligned|re-?lay ?out|(?:gap|space) between (?:rows|columns|sections|images)|the whole canvas)\b/],
    [4, /\b(?:arrange|organi[sz]e|tidy|align|labels?|grid|groups?|overlap(?:ping|s)?|lay (?:it|them|these|this) out)\b/],
  ],
  // How it should look or feel, with no word for what it is. It never takes the place of a skill that says how to build the thing.
  craft: [
    [4, /\b(?:spacing|white ?space|breathing room|contrast|(?:visual )?hierarchy|typography|(?:colou?rs?|palette)\b[^.!?]{0,30}\b(?:relationships?|harmon(?:y|ies)|work together|go together|pop)|(?:feels?|like) (?:like )?magic|magical|go (?:nuts|wild|crazy|all out)|(?:super|really|insanely|so) (?:cool|smooth|beautiful|unique|clean)|stunning|gorgeous|breathtaking|jaw-?dropping|award[- ]winning|best designs?)\b/],
  ],
};
/** Which skill a frame of each make belongs to. */
const MAKES: Record<string, DesignSkill> = { "ad": "ad", "brand-kit": "brand", "site": "website", "clip": "motion", "storyboard": "storyboard", "app-screen": "app", "motion": "motion", "board": "canvas" };
/** What a message can ask to have made: naming one of these outranks what is selected. */
const KINDS: readonly DesignSkill[] = ["app", "website", "brand", "ad", "motion", "storyboard"];
/** Panels that design something. The others only list what is there. */
const PANELS: Record<string, DesignSkill> = { Palette: "brand", CampaignBrief: "ad", CampaignBriefForm: "ad", AdContactSheet: "ad", MotionAudition: "motion", BeatSheet: "storyboard" };

const DENIED = /\b(?:not|no|without|instead of|don'?t (?:want|need|make|build)|never)\s+(?:(?:an?|the|any|another|make|build)\s+)*[\w-]+(?:\s+(?:pages?|sites?|apps?|screens?|boards?))?/g;
/** Questions about Stash House itself, or about finding and counting saves, need no design skill. */
const PRODUCT = /\b(?:stash house|autonomous mode|extension|chat history|new chat|credits?|shortcuts?|log ?(?:in|out)|sign ?(?:in|out)|undo|which models?|what models?|this button|settings?|drag(?:ging)? (?:and|n|&) drop|save button|upload(?:ing)?|full ?screen|layering)\b/;
const ASKING = /^(?:(?:hi|hey|hello|ok|so|and|please)[,!]?\s+)*(?:what|how|why|where|when|who|which|can|could|does|do|is|are|did)\b/;
const LOOKUP = /^(?:(?:please|can you|could you)\s+)*(?:is there (?:any|some)\w*|are there (?:any|some)\w*|do (?:i|we) have|how many|count|find|search|list|show(?: me)?|where (?:is|are)|which|open|delete|remove|save|download|rename|undo)\b/;
/** The user's own saves of some kind, asked for by name and nothing more: "find my gifs". */
const FIND_MINE = /^(?:(?:please|can you|could you)\s+)*(?:find|search(?: for)?|list|count|where (?:is|are)|how many of)\s+(?:me\s+)?(?:all\s+(?:of\s+)?)?(?:the\s+)?(?:my|our|saved)\s+(?:[\w-]+\s+){0,2}[\w-]+[.?! ]*$/;
/** Trouble with Stash House, not a design request. */
const TROUBLE = /\b(?:error|bug) reports?\b|\bwrite (?:me |up )?(?:a |an )?report\b|^(?:i )?(?:can'?t|cannot|unable to) (?:drag|upload|save|open|preview|select)\b/;
/** The part of a message that asks for something to be made. A kind named elsewhere may only be copy or an aside, such as "everything you need is on our website". */
const MAKE = String.raw`(?:re-?)?(?:make|build|create|design)|mock ?up|generate|turn|give me|(?:bang|knock|ban|whip) (?:out|up)`;
const ASKED = new RegExp(String.raw`\b(?=((?:(?<!\b(?:they|who|that|which|(?<!\b(?:can|could|should|shall|if|do) )we) )(?:${MAKE}|start)|(?<!\b(?:you|they|people|users?|customers?|who) )(?:want|need))\b[^.!?;:\n]{0,80}))`, "g");
/** Asks for a new one, not for a change to one that is there. */
const NEW = new RegExp(String.raw`^(?:${MAKE}|start|want|need)(?: (?:out|up|me|us|this into|it into|you to \w+))* (?:an?|another|one|two|three|four|some|new)\b`);
/** A page asked for as the thing to make: "make a page about…", "I need a booking page for…". Not "a one page flyer", nor "an ad for our page". */
const NEW_PAGE = new RegExp(String.raw`^(?:(?:re-?)?(?:make|build|create|design)|mock ?up|generate|give me|want|need)(?: (?:out|up|me|us))* (?:an?|another|one|new) (?:(?!(?:for|about|of|on|in|to|with|from|and|or|at|as|the|this|that|my|our|your|their|kit)\b)[\w'-]+ ){0,3}?pages?(?=[.,;:!?]|$| (?:about|for|where|that|which|when|to|with|on|of|and|so|like|in|from|people|someone|anyone|we|they|you|i|using|explaining|showing|introducing|selling)\b)`);
/** Asking how to do it, or saying not to, is not asking for it. */
const NOT_ASKED = /\b(?:how (?:to|(?:do|can|would|should) (?:i|we|you)|(?:i|we|you) (?:do|can|would|should))|don'?t|do not|never|without)\b[^.!?\n]*/g;
/** Things that have pages of their own. In one of these, or beside a request for one, "a page" is a part of it. */
const HAS_PAGES: readonly DesignSkill[] = ["app", "brand", "storyboard", "canvas"];
const MAKES_IT = new RegExp(String.raw`\b(?:${MAKE}|fix)\b`);
/** A long message says what it wants first. What follows is mostly detail and copy. */
const OPENING = 400, LATER = 3;
const THANKS = /^(?:thanks?(?: you)?|thx|ok(?:ay)?|cool|great|perfect|nice|love it|hi|hey|hello)[.! ]*$/;

const plain = (s: string) => s.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
const skillOf = (f: { makeType: string; device?: string | null }): DesignSkill | undefined => (f.makeType === "site" && f.device === "iphone" ? "app" : MAKES[f.makeType]);
type Scores = Partial<Record<DesignSkill, number>>;
const entries = (s: Scores) => Object.entries(s) as [DesignSkill, number][];
const top = (s: Scores) => Math.max(0, ...Object.values(s));

/** Two things asked for with no article before the second: "a website and app". Not a piece of one ("and app icon"), and not what one page is for ("a page for my app and website"). */
const BARE_BOTH = (() => {
  const also = String.raw`,? (?:and|plus) (?:(?:matching|companion|mobile|phone|native|iphone|ios|android|landing|marketing|home|web|simple) ){0,2}`;
  const notFor = String.raw`(?<!\b(?:for|about|of) (?:(?:an?|the|this|my|our|your|their|his|her|its) )?(?:[\w'-]+ )?)`;
  const whole = String.raw`\b(?!['-]|,? (?:stores?|icons?|screenshots?|logos?|badges?|buttons?|landing|marketing|launch|promo|download|web ?sites?|sites?|pages?)\b)`;
  return new RegExp(String.raw`${notFor}\b(?:(?:apps?|screens?)${also}(?:[\w-]*pages?|web ?sites?|sites?)|(?:pages?|sites?|websites?)${also}apps?)${whole}`);
})();

function scoreWords(text: string, opening = OPENING): Scores {
  const said = plain(text).replace(DENIED, " "), start = said.slice(0, opening), out: Scores = {};
  const scores = (name: DesignSkill, n: number) => WORDS[name].some(([m, re]) => m >= n && re.test(start));
  // A still thing is not a film because a film is what it is for. Same length, so the opening stays where it was.
  const beside = scores("picture", 5) ? FROM_FILM : scores("ad", 6) ? FOR_FILM : null, filmed = beside ? said.replace(beside, (m) => " ".repeat(m.length)) : said;
  const asked = unquoted(filmed);
  for (const name of DESIGN_SKILL_NAMES) {
    // Copy to put on the page, such as "Scroll down", asks for no movement.
    const all = name === "motion" ? asked : name === "website" ? withoutItsPage(said) : name === "storyboard" && !WORDS.storyboard[0]![1].test(said) ? filmed : said, rest = all.slice(opening);
    const find = (part: string) => WORDS[name].find(([, re]) => re.test(part))?.[0] ?? 0;
    const n = Math.max(find(all.slice(0, opening)), rest ? find(rest) - LATER : 0);
    if (n > 0) out[name] = n;
  }
  if (SCROLLS.test(asked)) out.motion = Math.max(out.motion ?? 0, 5);
  const both = /\b(?:apps?|screens?),? (?:and|plus) (?:also |then )?(?:make |build |create |design )?(?:an?|the|its) (?:[\w-]+ ){0,2}(?:[\w-]*pages?|web ?sites?|sites?)\b|\b(?:pages?|sites?|websites?),? (?:and|plus) (?:also |then )?(?:make |build |create |design )?(?:an?|the|its) (?:[\w-]+ ){0,2}(?:apps?|screens?)\b/.test(said) || BARE_BOTH.test(said);
  // An "app landing page" is a page about an app, whatever kind of app, and a mobile site is still a site.
  if (!both && out.website === 6 && ((out.app ?? 6) <= 5 || /\bapp(?:'s)? (?:(?:landing|marketing|launch|promo|download)[ -]?pages?|web ?sites?)\b/.test(start) || /\b(?:(?:home|web)?page|one[- ]pager|site|website)s? for (?:[\w'-]+ ){0,4}apps?\b/.test(start))) delete out.app;
  // A page or an app may show films, or be about people filming. Only a clear word for a storyboard asks for one.
  if (Math.max(out.website ?? 0, out.app ?? 0) === 6 && (out.storyboard ?? 0) <= 4) delete out.storyboard;
  // "Make a video" asks for the film. A plan helps, so it comes second.
  else if ((out.storyboard ?? 0) <= 4 && (MAKE_FILM.test(asked) || asksForFilm(asked))) out.motion = Math.max(out.motion ?? 0, 5);
  if (GUIDE_PAGE.test(said)) out.website = Math.max(out.website ?? 0, SECOND);
  // The plan for a film is asked for, not the film.
  if (out.storyboard === 6 && out.motion === 6) out.motion = FIRST;
  return out;
}

/** A question about the app, a search of the library or a problem report. */
const notDesign = (text: string, own: Scores) =>
  THANKS.test(text) || TROUBLE.test(text) || FIND_MINE.test(text) || (LOOKUP.test(text) && top(own) < 5)
  || (ASKING.test(text) && PRODUCT.test(text) && !MAKES_IT.test(text));

/** What a message is about, the kinds it asks to have made, and whether it asks for movement and does not only name it in its facts. */
function readMessage(message: string): { own: Scores; wants: ReadonlySet<DesignSkill>; moves: boolean } {
  const own = scoreWords(message), said = plain(message).replace(/"[^"]*"/g, " ").replace(DENIED, " ");
  const clauses = [...said.matchAll(ASKED)].map((m) => m[1]!);
  const asked = scoreWords(clauses.join(". "), Infinity), fresh = scoreWords(clauses.filter((c) => NEW.test(c)).map((c) => c.slice(0, 50)).join(". "), Infinity);
  const wants = new Set<DesignSkill>();
  // People who dictate often get to what they want at the end, so a kind they clearly ask for counts in full there too.
  for (const k of KINDS) {
    const n = Math.max((asked[k] ?? 0) >= 6 ? asked[k]! : 0, (fresh[k] ?? 0) >= SCREEN ? fresh[k]! : 0);
    if (n) { wants.add(k); own[k] = Math.max(own[k] ?? 0, n); }
  }
  const moves = (scoreWords([said.split(/[.!?]/, 1)[0]!.slice(0, 160), ...clauses].join(". "), Infinity).motion ?? 0) >= 5;
  return { own, wants, moves };
}
/** Whether it asks for a page to be made without saying of what kind. A page of an app or a storyboard is a part of that. */
function asksForPage(message: string, own: Scores): boolean {
  const start = unquoted(plain(message.replace(/‘[^‘]*’(?!\w)/g, " "))).slice(0, OPENING).replace(NOT_ASKED, " ").replace(DENIED, " ");
  return !HAS_PAGES.some((k) => k !== "brand" && (own[k] ?? 0) > SECOND) && [...start.matchAll(ASKED)].some((m) => NEW_PAGE.test(m[1]!));
}
/** Words about the finish or the movement of a thing. On their own they are about what the chat was already making. */
const FINISH: readonly DesignSkill[] = ["craft", "motion"];
const subject = (s: Scores) => top(Object.fromEntries(entries(s).filter(([k]) => !FINISH.includes(k))) as Scores);

/** The skills for one message, best first: at most two, one more for a page asked to move, and none when it is not about design. */
export function routeSkills(req: SkillRequest): DesignSkill[] {
  if (req.panel) return PANELS[req.panel] ? [PANELS[req.panel]!] : [];
  const text = plain(req.message);
  const { own, wants, moves } = readMessage(req.message);
  const scores: Scores = { ...own };
  if (notDesign(text, own)) return [];
  const about = new Set<DesignSkill>();
  for (const f of req.frames ?? []) { const s = skillOf(f); if (s) about.add(s); }
  if (req.siteStart) about.add("website");
  if (!about.size && req.lastBuilt) { const s = skillOf(req.lastBuilt); if (s) about.add(s); }
  // A film is a film whatever page is open or came before. The website skill beside it would bring the instructions for pages that move.
  const film = asksForFilm(unquoted(text.replace(DENIED, " ")));
  if (film) about.delete("website");
  let carried: DesignSkill[] = [];
  // A short message that names nothing goes on with what was asked before. New movement for what is open is about that.
  if (subject(own) < SECOND && text.split(" ").length <= 12 && !(wants.size && about.size))
    for (const before of (req.earlier ?? []).slice(0, 3)) {
      const then = readMessage(before).own;
      if (notDesign(plain(before), then)) continue;
      // Words such as "button" are details, so only a clear subject carries over.
      const said = entries(then).filter(([k, n]) => n > SECOND && k !== "craft" && !(film && k === "website"));
      if (!said.length) continue;
      carried = said.map(([k]) => k);
      for (const [k, n] of said) scores[k] = Math.max(scores[k] ?? 0, n - 1, SECOND);
      break;
    }
  if (!wants.size) for (const s of about) {
    if (s !== "app" && scores.app === SCREEN) delete scores.app;
    for (const k of KINDS) if (k !== s && scores[k]) scores[k] = Math.min(scores[k]!, SECOND);
    scores[s] = (scores[s] ?? 1) + CONTEXT;
  }
  const { craft = 0, ...rest } = scores;
  const ranked = entries(rest).sort((a, b) => b[1] - a[1] || DESIGN_SKILL_NAMES.indexOf(a[0]) - DESIGN_SKILL_NAMES.indexOf(b[0]));
  const picked = ranked.filter(([, n], i) => n >= (i ? SECOND : FIRST)).slice(0, SKILLS_PER_MESSAGE).map(([k]) => k);
  // A page asked to move gets one place more. Words alone cannot tell a logo that is asked for from one its facts name, so neither it nor the movement puts the other out.
  if (moves && picked.includes("website")) {
    const more = picked.includes("motion") ? ranked.find(([k, n]) => n >= SECOND && KINDS.includes(k) && !picked.includes(k))?.[0] : "motion";
    if (more) picked.push(more);
  }
  // These take a place that is free, never the place of something else.
  const add = (k: DesignSkill) => { if (picked.length < SKILLS_PER_MESSAGE && !picked.includes(k)) picked.push(k); };
  const said = unquoted(text.replace(DENIED, " "));
  if (FILM_TOO.test(said) || (picked.includes("ad") && OF_FILMS.test(said))) add("motion");
  // Movement is usually for what is open: "create a scroll animation", or a title sequence for this brand.
  if (picked[0] === "motion") for (const k of about) add(k);
  if (!(about.size ? [...about] : carried).some((k) => HAS_PAGES.includes(k)) && asksForPage(req.message, own)) add("website");
  return picked.length || craft < FIRST ? picked : ["craft"];
}
