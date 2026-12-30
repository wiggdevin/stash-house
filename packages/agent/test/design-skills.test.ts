import { AGENT_TOOL_NAMES, DESIGN_SKILL_NAMES, FENCED_RUN_TOOLS, SEAT_RUN_TOOLS, type DesignSkill } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { routeSkills, skillBlock, skillExtra, SKILLS_PER_MESSAGE, skillText, type SkillRequest } from "../src/skills";
import { callMcpTool, makeTestCtx } from "./helpers";

const site = { makeType: "site" }, phone = { makeType: "site", device: "iphone" };
type Case = [message: string, first: DesignSkill | null, more?: Omit<SkillRequest, "message">];
/** Made-up messages in the shapes people really use. The first skill is the one that must lead. */
const CASES: Case[] = [
  // Phone apps
  ["design a mobile app for tracking houseplants", "app"],
  ["make me three iphone screens for a sleep tracker", "app"],
  ["I need an app for dog walkers and their clients", "app"],
  ["mock up an onboarding flow for a budgeting app", "app"],
  ["Take everything I selected and create a mobile application for vintage watch collectors", "app"],
  ["design an ios home screen for a running club", "app", { lastBuilt: site }],
  ["make the tab bar darker", "app", { frames: [phone] }],
  ["bigger photo on the second screen", "app", { frames: [phone] }],
  // Websites
  ["build me a landing page for a pottery studio", "website"],
  ["design a landing page for my agency on a mobile phone, I should be able to scroll it", "website"],
  ["make a mobile site for a surf brand", "website"],
  ["landing page for our mobile app", "website"],
  ["build an app landing page", "website"],
  ["build a mobile app landing page", "website"],
  ["build an iPhone app landing page", "website"],
  ["Build a mobile app landing-page", "website"],
  ["a homepage for our mobile app", "website"],
  ["design our mobile app's website", "website"],
  ["design a mobile app with a landing screen", "app"],
  ["one-pager for a jazz festival", "website"],
  ["make the headline smaller and give it more room", "website", { frames: [site] }],
  ["i feel like the grey is too light, can it go darker", "website", { frames: [site] }],
  ["Fix the copy. running: orders, emails, ads. Keep the rest.", "website", { frames: [site] }],
  ["make the first page say hello", "website", { siteStart: true }],
  ["no, go back to the earlier one", "website", { lastBuilt: site }],
  // Brand
  ["create a brand kit for a coffee roaster", "brand"],
  ["give me a logo and wordmark for a bike shop", "brand"],
  ["pick a color palette for a spa", "brand"],
  // Ads
  ["make an instagram ad for iced tea", "ad"],
  ["poster for a neighborhood film night", "ad"],
  ["turn this into a social post", "ad", { frames: [site] }],
  // Motion and storyboards
  ["animate this logo reveal", "motion", { frames: [{ makeType: "motion" }] }],
  ["give me a kinetic title sequence", "motion"],
  ["make the transition slower", "motion", { frames: [{ makeType: "clip" }] }],
  ["make a storyboard for a 30 second sneaker film", "storyboard"],
  ["write a video prompt for a rainy street scene", "storyboard"],
  ["Make an MP4", "motion"],
  ["make a 15 second spot for a coffee roaster", "motion"],
  ["make motion graphics for our launch", "motion"],
  ["make a 10 second video about our new kettle", "motion"],
  ["make a storyboard for a 15 second spot", "storyboard"],
  // Pictures
  ["generate a photo of a red kettle on a stove", "picture"],
  ["remix this image with softer light", "picture"],
  // Remix, components, critique, canvas
  ["restyle it to match the reference", "remix"],
  ["make it look like the second reference", "remix"],
  ["build a pricing toggle component", "components"],
  ["design a date picker", "components"],
  ["what do you think of this?", "critique"],
  ["why does this look so cheap", "critique"],
  ["tidy up the board into sections", "canvas"],
  ["arrange these by color", "canvas"],
  ["put the new picture in the exact position and size of the old picture", "canvas"],
  // Only how it should look or feel
  ["can you make this feel more like magic", "craft"],
  ["the spacing should be phenomenal", "craft"],
  ["I want the colors to have incredible relationships", "craft"],
  ["go nuts, make it super cool", "craft"],
  ["the spacing should be phenomenal", "website", { frames: [site] }],
  ["make the scroll interactions really smooth", "motion"],
  // Dictated
  ["ban out a new home screen", "app"],
  // Carried on from the message before
  ["yes, go with your picks", "app", { earlier: ["design a mobile app for beekeepers"] }],
  ["run", "storyboard", { earlier: ["ok", "make a storyboard for a perfume film"] }],
  // Nothing to design
  ["thanks!", null],
  ["what is on this canvas?", null],
  ["how many images do I have", null],
  ["is there anything in the library that is bright and fun", null, { earlier: ["make me a landing page"] }],
  ["can i drag and drop pictures in here? where is the save button", null, { earlier: ["design a mobile app"] }],
  ["cant drag anything", null, { earlier: ["design a mobile app"] }],
  ["write me an error report about the timeout", null, { frames: [site] }],
  ["how do i preview it full screen", null, { lastBuilt: site }],
  ["how do I upload my references", null],
  ["find more like this", null],
];

describe("choosing design skills", () => {
  it.each(CASES)("%s", (message, first, more) => {
    expect(routeSkills({ message, ...more })[0] ?? null).toBe(first);
  });

  it("never picks more than two, or three for a page asked to move, and never one twice", () => {
    const got = routeSkills({ message: "Design an iPhone app, a landing page, a logo, an instagram ad and a storyboard", frames: [site, phone, { makeType: "ad" }] });
    expect(got).toHaveLength(SKILLS_PER_MESSAGE);
    expect(new Set(got).size).toBe(got.length);
    const moving = routeSkills({ message: "Design an animated landing page, a logo, an instagram ad, an iPhone app and a storyboard", frames: [site, phone, { makeType: "ad" }] });
    expect(moving).toHaveLength(SKILLS_PER_MESSAGE + 1);
    expect(new Set(moving).size).toBe(moving.length);
  });

  it("finds what is asked for at the end of a long dictated message", () => {
    const ramble = "I really want this to be the most useful thing we have ever made for people who love design and I keep thinking about how it should all feel when you use it every day. ".repeat(4);
    expect(routeSkills({ message: `${ramble} So can you create a better version of our iPhone app, do a few versions of it, and make a landing page as well so I can see them side by side.` })).toEqual(["app", "website"]);
  });

  const RAMBLE = "I really want this to be the most useful thing we have ever made for people who love design and I keep thinking about how it should all feel when you use it every day. ".repeat(4);
  it.each<[string, DesignSkill[]]>([
    ["So ban out a new home screen", ["app"]], ["So can you build a site", ["website"]], ["So can you make an app", ["app"]],
    ["So can you make a home screen and a landing page", ["app", "website"]], ["So can you make an iPhone app", ["app"]],
  ])("hears it late: %s", (end, want) => {
    expect([...routeSkills({ message: `${RAMBLE} ${end}` })].sort()).toEqual(want);
    expect([...routeSkills({ message: "Go ahead.", earlier: [`${RAMBLE} ${end}`] })].sort()).toEqual(want);
  });

  it.each<[string, DesignSkill[], Omit<SkillRequest, "message">?]>([
    // Finish and movement words go on with what the chat was making
    ["Go for it", ["app"], { earlier: ["Design an iPhone app"] }],
    ["Make it really clean", ["app"], { earlier: ["Design an iPhone app"] }],
    ["Make the spacing tighter", ["website"], { earlier: ["Build a website"] }],
    ["Make the scrolling interactions smoother", ["website", "motion"], { earlier: ["Build a website"] }],
    ["Make the scroll interactions really smooth", ["website", "motion"], { earlier: ["Build a website"] }],
    // A screen's name is not a phone app when a website is selected
    ["Make the login screen darker", ["website"], { frames: [site] }],
    ["Make the spacing tighter on the login screen", ["website"], { frames: [site] }],
    ["Find my lock screen photos", []],
    ["Can you knock out a login screen?", ["app"]],
    ["Can you give me a settings screen?", ["app"]],
    // Names that begin like a figure of speech
    ["Make this look like New Balance", ["remix"]],
    ["Make it look like Real Madrid", ["remix"]],
    ["Make it look like Magic Spoon", ["remix"]],
    ["Make it look like New Balance's website", ["website", "remix"]],
    ["Make it feel like home", []],
    ["Make it feel like magic: when I tap a card on the iPhone, it wakes up", ["app"]],
    // What a page does on scroll is asked for wherever it is said, and its buttons do not take that place
    ["Make a landing page with big blue buttons where the envelope opens as I scroll", ["website", "motion"]],
    [`Make a landing page with big blue buttons. ${"Keep the headline and the pictures as they are. ".repeat(12)} As I scroll, the envelope opens.`, ["website", "motion"]],
    ["Make a landing site for a card company where the whole world comes to life", ["website", "motion"]],
    // Copy to put on the page asks for no movement, and movement asked for beside it still counts
    [`Make a landing page with the line "Scroll down" at the top`, ["website"]],
    ["Make a landing page. The headline is “Watch it come alive as you scroll”", ["website"]],
    [`Make a landing page that says "Hello" and moves as I scroll`, ["website", "motion"]],
    // An ad that moves needs both, and the plan for a film is not the film
    ["Make a 10 second MP4 ad for a synthesiser", ["ad", "motion"]],
    ["Make a video ad", ["ad", "motion"]],
    ["Make a storyboard for a 30 second sneaker film", ["storyboard"]],
    ["Make a video for a synthesiser", ["motion", "storyboard"]],
    ["Create a trailer for my game", ["motion", "storyboard"]],
    ["Write a video prompt for a sneaker film", ["storyboard"]],
    ["Write a prompt for a 10-second MP4", ["storyboard"]],
    ["Write a prompt for a 10 second video", ["storyboard"]],
    // A film can be what a still thing is for or comes from
    ["Make a still image from this video", ["picture"]],
    ["Create a static poster for a film", ["ad"]],
    ["Make an animated poster for a film", ["ad", "motion"]],
    ["Make a video ad for our film", ["ad", "motion"]],
    ["Make a gif from this video", ["motion", "storyboard"]],
    ["Create a trailer for my film", ["motion", "storyboard"]],
    ["Make a clip", ["motion"]],
    ["Make me a short clip about our kettle", ["motion"]],
    ["Make a hair clip logo", ["brand"]],
    ["Find my GIFs", []],
    ["Find my landing pages", []],
    ["Find some references and make a landing page", ["website"]],
    ["Build a brand-guidelines page for a law firm", ["brand", "website"]],
    ["Make a brand manual", ["brand"]],
    ["Make brand guidelines for a law firm", ["brand"]],
    ["Make a landing page for a hospital", ["website"]],
    [`Make a landing page with a "parallax" effect on the hero`, ["website", "motion"]],
    [`Make a landing page. ${"Keep it calm. ".repeat(26)}The headline is "Motion is everything we make and motion is all we love"`, ["website"]],
    // Films shown on a page are not a storyboard
    ["Build a landing page with a film in the hero", ["website"]],
    ["Storyboard a film for our landing page", ["website", "storyboard"]],
    // A plain page brings the page skill when a place is free, and never takes the place of something else
    ["Make a page about our red kettle", ["website"]],
    ["Make a page about our red kettle.\n\nFilms you can use: pouring, boiling, whistling", ["storyboard", "website"]],
    ["Create a page where neighbours can meet the three puppets.\n\nFilms of them coming alive: one, two, three", ["motion", "storyboard"]],
    ["I need a booking page for the pottery class. Someone making social posts will link to it.", ["ad", "website"]],
    ["Make a page for the kettle and a 10 second video of it", ["motion", "storyboard"]],
    ["Make a brand guidelines page for a ferry, to read online. A painter and someone making social posts should both be able to use it.", ["brand", "ad"]],
    ["Make a page about our kettle and use our logo.", ["brand", "website"]],
    ["Make a page using our logo.", ["brand", "website"]],
    ["Make a page about the kettle. Write a script for the film.", ["storyboard", "website"]],
    ["Make a page for our shop and a short video for Instagram.", ["ad", "motion"]],
    ["Make a brand guidelines page with scroll animations", ["brand", "motion"]],
    ["Make a brand guidelines page for a ferry. Write a storyboard for the launch film.", ["brand", "storyboard"]],
    ["Design a Facebook page in the style of Apple", ["ad", "remix"]],
    ["Make an instagram ad for our page", ["ad"]],
    ["Make a one page flyer for the fair", ["ad"]],
    ["Make a 10 second video about our new page", ["motion", "storyboard"]],
    // A page that is only where a film goes is not the thing to make, so the film keeps its own instructions
    ["Make a 15 second film for the top of our web page", ["motion", "storyboard"]],
    ["Make a short video ad that sends people to our landing page", ["ad", "motion"]],
    ["Animate our logo as an MP4 for the website header", ["brand", "motion"]],
    ["Make an MP4 of our kettle pouring", ["motion"], { frames: [{ makeType: "site" }] }],
    ["Make a gif of this page", ["motion"], { frames: [{ makeType: "site" }] }],
    ["Make a 10 second film for the hero of this page", ["motion", "storyboard"], { frames: [{ makeType: "site" }] }],
    ["Make a hero for our website with a video", ["website"]],
    ["Make a landing page with a 10 second video in the hero", ["website", "motion"]],
    ["Make a website for our studio with a 10 second video loop on the home page", ["website", "motion"]],
    ["Make a 10 second film for our shop and a landing page", ["website", "motion"]],
    ["Make a short clip for our homepage", ["motion"]],
    ["Make a looping hero video for our homepage", ["motion", "storyboard"]],
    ["Generate an MP4 for the homepage", ["motion"]],
    ["Generate a looping clip for our homepage", ["motion"]],
    ["Make a 10 second film in our website's style", ["motion", "storyboard"]],
    ["For our homepage, make a 10 second film", ["motion", "storyboard"]],
    ["Make a 10 second film. It will go on our landing page.", ["motion", "storyboard"]],
    ["Render an MP4 of our kettle pouring", ["motion"], { frames: [{ makeType: "site" }] }],
    ["Make an MP4", ["motion"], { earlier: ["Make a landing page for our kettle"] }],
    // A film there already is, and one that answers the visitor, belong to the page
    ["Turn this film into a landing page", ["website"]],
    ["Make the video autoplay on our homepage", ["website"]],
    ["Create a video slider for the homepage", ["website", "components"]],
    ["I want a video in the hero of our website", ["website"]],
    ["I need a video on our homepage", ["website"]],
    ["I want a video behind the headline", ["website", "storyboard"], { frames: [{ makeType: "site" }] }],
    ["Make this GIF play on hover", ["motion", "website"], { frames: [{ makeType: "site" }] }],
    ["On our homepage, I want a video that plays as you scroll", ["website", "motion"]],
    ["Add a looping gif to this page", ["website", "motion"], { frames: [{ makeType: "site" }] }],
    ["Create a scroll animation", ["motion", "website"], { frames: [{ makeType: "site" }] }],
    ["Make a settings page", ["app"], { lastBuilt: phone }],
    ["Make a page about the bakery", ["ad", "website"], { lastBuilt: { makeType: "ad" } }],
    ["Make a page about the bakery", ["ad", "website"], { earlier: ["Design an instagram ad"] }],
    ["Make a page for our shop and a short video", ["motion", "storyboard"]],
    ["Make a page for the fair and a poster", ["ad", "website"]],
    // A page of something that has pages of its own is a part of it
    ["Make a settings page", ["app"], { earlier: ["Design an iPhone app"] }],
    ["Make a profile page", ["app"], { earlier: ["Make a settings page", "Design an iPhone app"] }],
    ["Make the transition smoother", ["app", "motion"], { earlier: ["Make a settings page", "Design an iPhone app"] }],
    ["Make it feel calmer", ["brand"], { earlier: ["Make a colour page", "Create a brand kit for a coffee roaster"] }],
    ["Make a page in my app with a transition", ["app", "motion"]],
    ["Design an iPhone app where users can create a new page for each recipe", ["app"]],
    ["Make another page for the typography rules", ["brand"], { frames: [{ makeType: "brand-kit" }] }],
    ["Make a colour page", ["brand"], { lastBuilt: { makeType: "brand-kit" } }],
    ["Make a new page", ["storyboard"], { frames: [{ makeType: "storyboard" }] }],
    ["Make a brand kit page for a coffee roaster", ["brand"]],
    // Copy, sayings and questions ask for no page
    ["Make a poster with a photo. The headline is “Make a page in minutes”", ["ad", "picture"]],
    ["Make a poster for our book club. Turn a new page.", ["ad"]],
    ["Design an ad for clients who want a fresh page", ["ad"]],
    ["Make a poster. Explain how I can make a new page.", ["ad"]],
    ["Make a poster and tell me how to make a new page.", ["ad"]],
    ["Make a poster. Don’t create a page.", ["ad"]],
    ["Make a poster. The headline is ‘Make a page in minutes’", ["ad"]],
    // A film asked for beside its plan, and films that are what an ad is made of
    ["Make a storyboard and a separate 10 second animation.", ["storyboard", "motion"]],
    ["Make a storyboard and a title sequence", ["storyboard", "motion"]],
    ["Make a title sequence and a storyboard", ["storyboard", "motion"]],
    ["Make a campaign of 10 second video ads", ["ad", "motion"]],
    ["Make a storyboard and a video ad", ["ad", "storyboard"]],
    ["Make a storyboard for a black and white animated ad", ["ad", "storyboard"]],
    ["Make a poster in the style of a GIF", ["ad", "remix"]],
    // Movement for the page or app that is open keeps the skill of the page or app
    ["Create a scroll animation", ["motion", "website"], { frames: [site] }],
    ["Create a scroll animation", ["motion", "website"], { frames: [site], earlier: ["Make a page with our logo"] }],
    ["Create a scroll animation with a photo", ["motion", "picture"], { frames: [site] }],
    ["Make a smooth transition", ["motion", "app"], { frames: [phone] }],
    ["Make a title sequence", ["motion", "brand"], { frames: [{ makeType: "brand-kit" }] }],
    // Two things asked for by name are both kept
    ["Make a website. Write a video prompt for an animated hero.", ["website", "storyboard"]],
    ["Rebrand our company and build a landing page with scroll animations", ["website", "brand", "motion"]],
    // A page asked to move has a third place: neither the movement nor a brand or an ad puts the other out, whichever words name them
    ["Make a landing page for our library. I want it dark, sleek and modern with lots of motion. Big type.\n\nWhat is true: it holds fonts, palettes and brand guidelines. There is a design agent: describe what to make, and it builds pages, ads and brand kits.", ["website", "brand", "motion"]],
    ["Landing page for our library, dark with lots of motion. It makes brand kits and ads from what you saved.", ["website", "brand", "motion"]],
    ["Make a landing page for our brand kit tool with lots of motion", ["website", "brand", "motion"]],
    ["Make a landing page with motion. We want our brand kit tool to look bold.", ["website", "brand", "motion"]],
    ["Make a landing page with motion for our logo and print studio", ["website", "brand", "motion"]],
    ["Make a landing page with lots of motion. I also need a logo.", ["website", "brand", "motion"]],
    ["Make a landing page with parallax. Our team will design our logo separately.", ["website", "brand", "motion"]],
    ["Make a brand kit and a landing page with lots of motion", ["website", "brand", "motion"]],
    ["Build an animated website for our bakery and design our logo", ["website", "brand", "motion"]],
    ["Build an animated website for our bakery and include our existing logo in the header", ["website", "brand", "motion"]],
    ["Build an animated website for our bakery and a set of Instagram ads", ["website", "ad", "motion"]],
    ["Make a landing page with parallax and a pair of Instagram ads", ["website", "ad", "motion"]],
    ["Make a landing page with parallax and a batch of Instagram ads", ["website", "ad", "motion"]],
    ["Landing page with motion for a logo generator", ["website", "brand", "motion"], { frames: [site] }],
    // Plain words for a page that moves
    ["Make a website with movement", ["website", "motion"]],
    ["Build a moving website for our bakery", ["website", "motion"]],
    ["Make a website that moves", ["website", "motion"]],
    ["Make a super sleek modern landing page with lots of incredible movement. We also need a logo.", ["website", "brand", "motion"]],
    // A movement of people, a watch's movement and a removals firm ask for none
    ["Make a website for a moving company", ["website"]],
    ["Build a landing page about the labour movement", ["website"]],
    ["Make a website that explains moving house", ["website"]],
    ["Make a page about a watch with a Swiss movement", ["website"]],
    ["Make a website with no movement", ["website"]],
    // The third place is for something to make, not for a detail of the page
    ["Make a landing page with parallax, big buttons and a slider", ["website", "motion"]],
    // Without movement asked for, nothing changes
    ["Make a landing page for our library. It holds fonts, motion and brand guidelines.", ["website", "brand"]],
    ["Make a landing page with no animation for our brand kit tool", ["website", "brand"]],
  ])("%s gives exactly %j", (message, want, more) => expect(routeSkills({ message, ...more })).toEqual(want));

  it.each<[string, DesignSkill[]]>([
    ["Build a website and app", ["app", "website"]],
    ["Build an app and website", ["app", "website"]],
    ["Build a website and an app", ["app", "website"]],
    ["Design a site and mobile app for a bakery", ["app", "website"]],
    ["Make an app and landing page for a bakery", ["app", "website"]],
    ["Make a website and matching iPhone app", ["app", "website"]],
    // One page that is about an app, or shows a piece of one
    ["Build a landing page for my app and website", ["website"]],
    ["Build a landing page and app store badge", ["website"]],
    ["Build a landing page and app icon", ["website"]],
    ["Build a landing page and show our app in the hero", ["website"]],
    ["Build a website and app landing page", ["website"]],
  ])("counts the things asked for: %s", (message, want) => expect([...routeSkills({ message })].sort()).toEqual(want));

  it("does not take loose words late in pasted copy for a request", () => {
    const copy = "Make a poster for our spring concert, with this text on it. " + "Doors open at seven and the music starts at eight in the old hall by the river. ".repeat(6);
    for (const end of ["Everything you need is on our site.", "Everything you need is on our website.", "They make websites and apps for schools."])
      expect(routeSkills({ message: `${copy} ${end}` }), end).toEqual(["ad"]);
  });

  it("follows the panel a message opens", () => {
    expect(routeSkills({ message: "colors please", panel: "Palette" })).toEqual(["brand"]);
    expect(routeSkills({ message: "design an app", panel: "Gallery" })).toEqual([]);
  });

  it("does not carry a passing detail into the next message", () => {
    expect(routeSkills({ message: "this one", earlier: ["i like that button"] })).toEqual([]);
  });

  it("gives what is named first in a long message more weight than its copy", () => {
    const copy = "Keep every word of the copy exactly as it is and change nothing else at all on it. ".repeat(6);
    expect(routeSkills({ message: `Update this landing page. ${copy} The last row says: instagram, posters and flyers.` })).toEqual(["website"]);
  });
});

const mentions = (text: string) => AGENT_TOOL_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(text));

describe("skill text", () => {
  it.each([["fenced", FENCED_RUN_TOOLS], ["seat", SEAT_RUN_TOOLS], ["none", []]] as const)("names no tool a %s run lacks", (_name, list) => {
    const tools = new Set<string>(list);
    for (const name of DESIGN_SKILL_NAMES) {
      const block = skillBlock([name], tools);
      expect(mentions(block).filter((t) => !tools.has(t)), name).toEqual([]);
      expect(skillText(name, tools).length, name).toBeGreaterThan(200);
    }
  });

  it("sends the craft skill with everything that makes something, and only then", () => {
    const tools = new Set<string>(AGENT_TOOL_NAMES);
    expect(skillBlock(["app"], tools)).toContain('<design_skill name="craft">');
    expect(skillBlock(["craft"], tools).match(/<design_skill name="craft">/g)).toHaveLength(1);
    for (const name of ["motion", "storyboard", "brand", "ad"] as const) expect(skillBlock([name], tools), name).toContain('<design_skill name="craft">');
    expect(skillBlock(["canvas"], tools)).not.toContain('<design_skill name="craft">');
  });

  it("prescribes no look and no subject that one project happened to use", () => {
    for (const name of DESIGN_SKILL_NAMES) expect(skillText(name, null), name).not.toMatch(/\b(?:tigers?|whales?|envelopes?|wak(?:e|es|ing)|paper-?craft|either enormous or small|before and an after)\b/i);
  });

  it("keeps the reason to check a whole page when a run cannot change it", () => {
    const text = skillText("website", new Set(["view_frame"]));
    expect(text).toContain("Look at the whole page, not only the top.");
    expect(text).toContain("view_frame with site: { width: 1440, whole: true }, then width: 390.");
  });

  it("offers the other skills only to a run that can load them", () => {
    expect(skillBlock([], new Set())).toBe("");
    const block = skillBlock(["app"], new Set<string>(AGENT_TOOL_NAMES));
    expect(block).toContain('<design_skill name="app">');
    expect(block).toMatch(/Other design skills: website \(Websites\)/);
    expect(block).not.toMatch(/Other design skills:[^\n]*\bapp \(/);
  });

  it("tells the page skill how to let a scroll film finish before its scene leaves", () => {
    expect(skillText("website", null)).toContain('data-sc-clip-map="travel"');
  });

  it("sends a guide of several pages to one web page, as make_brand_kit lays out one page and frames cost a call for every fix", () => {
    const text = skillText("brand", null);
    expect(text).toContain("make_brand_kit lays out one overview page");
    expect(text).toContain("Build a guide of several pages as one long web page with build_site");
    expect(text).toContain("call get_design_skill for website");
    expect(text).not.toContain("build the pages with make_brand_kit");
    // six frames and their fixes fit in one message's calls, and add_elements places no pictures
    expect(text).toMatch(/create_frame \(brand-kit, brand-page\), six at most\. .*add_elements call\. It takes no pictures: .*with add_layer\./);
  });

  it("still tells a run without web references how to choose its website", () => {
    const text = skillText("website", new Set<string>(SEAT_RUN_TOOLS));
    expect(text).toContain("It is the one the user selected, attached or named.");
    expect(text).not.toContain("search_web_references");
  });

  it("stays short enough to send with every message", () => {
    for (const name of DESIGN_SKILL_NAMES) expect(Buffer.byteLength(skillText(name, null)), name).toBeLessThan(8_500);
  });

  it("teaches scroll and entrance movement, not film making, when motion goes with a website", () => {
    const page = skillText("motion", null, ["website", "motion"]), film = skillText("motion", null);
    expect(page).not.toBe(film);
    expect(page).toContain("Motion for a website or landing page");
    expect(page).toContain("--sc-p");
    expect(Buffer.byteLength(page)).toBeLessThan(8_500);
    expect(page).not.toMatch(/\b(?:tigers?|whales?|envelopes?|wak(?:e|es|ing)|paper-?craft)\b/i);
    const block = skillBlock(["website", "motion"], new Set<string>(AGENT_TOOL_NAMES));
    expect(block).toContain("Motion for a website or landing page");
    expect(block.match(/<design_skill name="motion">/g)).toHaveLength(1);
    expect(skillBlock(["motion"], new Set<string>(AGENT_TOOL_NAMES))).not.toContain("Motion for a website or landing page");
  });
});

describe("pictures made for a page", () => {
  const all = new Set<string>(AGENT_TOOL_NAMES), HEAD = "Pictures made for a page";

  it("goes with the website skill only, and only when the run can prepare a picture and put it in", () => {
    for (const name of DESIGN_SKILL_NAMES) expect(skillBlock([name], all).includes(HEAD), name).toBe(name === "website");
    expect(skillBlock(["website", "motion"], all).split(HEAD)).toHaveLength(2);
    for (const missing of ["estimate_generation", "build_site", "read_site", "change_site"])
      expect(skillBlock(["website"], new Set([...all].filter((t) => t !== missing))), missing).not.toContain(HEAD);
    for (const list of [SEAT_RUN_TOOLS, FENCED_RUN_TOOLS]) expect(skillBlock(["website"], new Set<string>(list))).not.toContain(HEAD);
    // An outside agent has no chat card to press Run on.
    expect(skillExtra("website", null)).toBe("");
  });

  it("offers after the page stands, at most four, and leaves Run to the user", () => {
    const text = skillExtra("website", all);
    expect(text).toMatch(/stands without any\. Then offer made ones in the same turn: one to four, never more/);
    expect(text).toMatch(/estimate_generation, loose: true and the aspect of its place/);
    expect(text).toMatch(/the user presses Run to make them/);
    expect(text).toMatch(/they do not show the user's real product, place, work or people/);
    expect(text).toMatch(/No offer when the user wants no pictures/);
    expect(text).toMatch(/by their numbers in refs, .* in one change_site call, keeping its words and links/);
    expect(text).not.toMatch(/generate_image|remix_image/);
    expect(Buffer.byteLength(text)).toBeLessThan(1_700);
  });

  it("comes along when the user asks for made pictures in the page this chat built", () => {
    for (const message of ["Put these pictures in the page.", "Put picture 1 in the page.", "Put these 3 pictures in the page."])
      expect(routeSkills({ message, lastBuilt: { makeType: "site" } }), message).toContain("website");
  });

  it("is in what get_design_skill gives for a website", async () => {
    const run = await callMcpTool(makeTestCtx({ tools: AGENT_TOOL_NAMES }).ctx, "get_design_skill", { skill: "website" });
    expect(run.text).toContain(HEAD);
    expect((await callMcpTool(makeTestCtx({ tools: AGENT_TOOL_NAMES }).ctx, "get_design_skill", { skill: "picture" })).text).not.toContain(HEAD);
  });
});

describe("get_design_skill", () => {
  it.each(DESIGN_SKILL_NAMES)("gives the text of %s, fitted to the tools the run has", async (skill) => {
    const tools = SEAT_RUN_TOOLS, got = await callMcpTool(makeTestCtx({ tools }).ctx, "get_design_skill", { skill });
    expect(got).toEqual({ isError: false, text: expect.stringContaining(skillText(skill, new Set<string>(tools))) });
  });

  it("answers a name it does not know with the names it does", async () => {
    const got = await callMcpTool(makeTestCtx().ctx, "get_design_skill", { skill: "poster" });
    expect(got.isError).toBe(true);
    expect(got.text).toContain(`there is no design skill by that name. Pick one of: ${DESIGN_SKILL_NAMES.join(", ")}`);
  });
});
