// One product: a phone draws every element as the desktop does, and only its size is its own (44px to press, its type
// one step up, a drawer the width of the screen). So a phone-only rule (one whose selector holds `.narrow`) may set
// sizes and places, never a look: no radius, fill, rim, shadow or blur of its own, and none of the desktop's taken
// away (a `background: none` or `border-radius: 0` draws another element just as much). The few that must are listed
// in ALLOWED, each with the reason the desktop's own look cannot serve there.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const LOOK = /^(border(-[a-z]+)*-radius|background(-color)?|box-shadow|(-webkit-)?backdrop-filter|border(-(top|bottom|left|right))?(-color|-width)?|corner-shape|outline)$/;
/** A value that takes the desktop's look away rather than giving one: allowed only where a phone has no such state. */
const CLEAR = /^(0|0px|none|transparent|inherit|unset)$/;
/** Hover sticks after a tap on a phone, and a box focused from code (not the keyboard) shows no ring on either. */
const NO_SUCH_STATE = /:hover\b|:focus(?![-\w])/;

/** `selector part :: property`, and why the phone sets it. */
const ALLOWED: Record<string, string> = {
  ".au-row.on :: background": "a phone opens an automation over the list: no row stays chosen beside its detail",
  ".side-wrap :: background": "the drawer is the desktop's sidebar fill, set on the phone's own drawer box",
  ".main > .head:has( :: background": "the header stands over the thread as it scrolls: the page's fill, opaque",
  ".main > .head:has( :: border-bottom-color": "the phone chat header drops its bottom hairline so the thread opens cleanly",
  ".pn-tabs :: background": "the panel's tabs stay on top as the panel scrolls: the sidebar's fill, opaque",
  ".ew-chev :: border": "the chevron is drawn with two borders",
  ".usage-pop-backdrop :: background": "a phone shows the usage card over a dimmed screen; the desktop pops it beside the mark",
  ".now-line :: border-radius": "a phone docks the live line flush under its header as a full-width bar, not a floating pill",
  ".now-line :: border-bottom-color": "the docked bar's bottom hairline parts it from the thread under it",
  ".now-line :: background": "the docked bar stands over the thread as it scrolls: the page's fill, opaque",
  ".now-line :: backdrop-filter": "an opaque docked bar has nothing behind it to blur",
  ".rf-drawer :: background": "a node's detail is a sheet from the screen's foot on a phone, where the desktop docks it",
  ".rf-drawer :: border": "the sheet's top edge",
  ".rf-drawer :: box-shadow": "the sheet's shadow above the drawing",
  ".rf-drawer::before :: background": "the sheet's grabber",
  ".rf-drawer::before :: border-radius": "the sheet's grabber",
  ".side-sec:has( :: background": "the fade that says the list goes on (a mask image, not a fill)",
  ".tl-pin::before :: background": "the pinned message's accent mark, as on the desktop",
  ".tl-pin::before :: border-radius": "the pinned message's accent mark, as on the desktop",
  ".side-wrap :: border-right": "the drawer lies over the page: no column beside it to part from",
  ".drawer-open .side-wrap :: box-shadow": "the open drawer casts a crisp elevation shadow over the dimmed scrim",
  ".pn-bot-head :: background": "the mobile panel bot header stays opaque above scrolling content",
  ".pn-bot-head :: border-bottom": "subtle bottom hairline separates the panel bot header from its tab row",
  ".needs-strip :: background": "mobile drawer Needs banner uses semantic amber soft tint for visibility",
  ".needs-strip :: border-radius": "mobile drawer Needs banner rounds cleanly to --r-3",
  ".needs-strip :: box-shadow": "mobile drawer Needs banner uses a subtle amber hairline border",
  ".st-nav :: border-right": "Settings' list stands above its page on a phone, not beside it",
  ".tk-dash-cols[data-pane] > .tk-dash-col :: border-left": "the board's columns are one at a time on a phone",
  // the owner's calls for the phone (2026-12-05), which develops apart from the desktop: no grey box behind text or
  // an icon at rest, and round-ended switches
  ".pg-tog, .acc-switch) :: border-radius": "the owner asked for round-ended switches on the phone",
  ".tl-pin-t :: background": "the pinned question is an accent mark and its text over the page; the owner rejected the grey pill",
  ".tl-pin-t :: border-radius": "the pinned question has no pill to round",
  ".tl-own-step :: background": "the 44px arrows are icons over the page: a filled 44px square is the hard block the owner rejected",
  ".tl-own-step :: border-radius": "the round of the press tint on the 44px arrows",
  ".tl-own-nav :: background": "the page's own colour under the arrows, so messages scrolling under the row do not show through",
  ".tl-anchor-top:has(.tl-pin)::before :: background": "full-width solid backing under the pinned question bar prevents text bleed",
  ".tl-anchor-top:has(.tl-pin)::before :: border-bottom": "subtle bottom hairline separates the pinned question bar from scrolled messages",
  ".tl-pin :: background": "solid page fill on phone pinned question bar replaces the desktop transparent gradient",
  ".tl-pin + .tl-own-nav::before :: background": "visible vertical hairline separates the pinned question from its up/down stepper",
  ".head .mp:not(.on, :active) .mp-d :: outline": "status dot cutout matches the phone header background instead of grey --raise",
  ".head .mp:not(.on, :active) .mp-d :: box-shadow": "replaces grey --raise dot ring on phone header model mark",
  ".cm-bar .mp .mp-d :: outline": "status dot cutout matches the phone composer card background instead of grey --raise",
  ".cm-bar .mp .mp-d :: box-shadow": "replaces grey --raise dot ring on phone composer model mark",
  // 2026-12-06: the GitHub chip (`.tk-gh-chip`) is the desktop's filled 22px pill again, by the parent's decision on
  // the owner's second message (a control is drawn as the desktop draws it); no phone rule takes its fill away, so the
  // entry that let one do so is gone
  ":is(.mseg, .tk-seg, .side-mode) :: background": "segmented tracks, the drawer's All/Spaces/Agents one too, drop resting grey fill on the phone (DESIGN.md, layer 2)",
  ":is(.mseg, .tk-seg, .side-mode) :: box-shadow": "outlined segmented tracks use a 1px hairline border on the phone",
  ".search-f :: background": "the search field is outlined on the phone; the owner rejected the grey fill",
  ".search-f :: box-shadow": "the search field's outline",
  ".btn:is([data-variant=\"secondary\"], :not([data-variant])), .details-edit, .md-pre-copy):not(:active) :: background": "a plain button (Details' Edit and a code block's copy button among them) is outlined on the phone; the owner rejected the grey fill",
  ".btn:is([data-variant=\"secondary\"], :not([data-variant])), .details-edit, .md-pre-copy):not(:active) :: box-shadow": "a plain button's outline",
  ".hm-use-ref, .pn-btn:not(.on) :: background": "a button the desktop already rims with a border drops only its grey fill on the phone; its rim is the outline",
  ".head .mp:not(.on, :active) :: background": "the model button is words over the header as its icons are; the owner rejected the grey pill",
  ".cm-bar .mp:not(.on, :active) :: background": "the phone composer's model button sits plain in the bottom action bar without a grey pill",
  // app/phone-desktop.css: the phone follows OMHER Desktop 1.3.6 (upstream apps/omher at omher-v1.3.6), whose looks these are
  ".window.narrow .composer :: border-radius": "1.3.6's message card: a 16px corner, and the send a disc (chat.css .composer, .send)",
  ".window.narrow .composer :: border-color": "1.3.6's message card rim, stronger while it has the focus or text",
  ".window.narrow .composer :: background": "1.3.6's message card on the raised fill, and its quiet send until there is text",
  ".window.narrow .composer :: box-shadow": "1.3.6's message card shadow with a lit top edge, and the send's accent glow",
  ".window.narrow .msg.u .b :: box-shadow": "1.3.6's hairline rim on your bubble (chat.css .msg.u .b), drawn inside so the thread keeps its line budget",
  ".window.narrow :is(.badge, .nav.nav-i .nav-count) :: border-radius": "1.3.6's round unread and foot counts (sidebar.css)",
  ".window.narrow .side-foot :: box-shadow": "1.3.6's soft line over the drawer's foot (sidebar.css .side-foot)",
  ".window.narrow .st-grp :: border-radius": "1.3.6's 12px Settings group corner (settings.css .st-grp)",
  ".window.narrow .pg-ask :: border-radius": "1.3.6's raised ask box on a page (pages.css .pg-ask)",
  ".window.narrow .pg-ask :: box-shadow": "1.3.6's raised ask box shadow (pages.css .pg-ask)",
  ".window.narrow .pg-sug button :: border-radius": "1.3.6's round suggestion chips (pages.css .pg-sug button)",
  ".composer .att-plus :: border": "phone composer inner icons drop nested square borders",
  ".composer .att-plus :: background": "phone composer inner icons sit plain inside the composer",
  ".st-nav :: border-bottom": "Settings' phone tab bar parts from its page with one hairline under the underlined tabs",
  ".st-nav-list > button, .pn-tab, .tk-src-b)::after :: background": "Settings, Plugins, Tasks source, and side-panel tabs share one 2px selected underline on the phone",
  ".st-nav-list > button, .pn-tab, .tk-src-b)::after :: border-radius": "Settings, Plugins, Tasks source, and side-panel tabs share one 2px selected underline on the phone",
  ".st-nav-list > button.on, .pn-tab.on :: background": "selected phone tabs use 2px underlines without background boxes",
  ".ew-ss.here :: background": "the current chat row in Details uses the desktop --selected surface",
  ".ew-ss.here :: box-shadow": "the current chat row in Details keeps a crisp 1px border",
  ".ap-swb.on :: background": "the chosen accent colour swatch drops the grey fill on the phone",
  ".ap-swb.on :: border-color": "the chosen accent colour swatch uses a crisp 1px ink border instead of grey fill",
  ".ui-pop[data-sheet]::before :: background": "phone bottom sheets draw a centered top grabber bar",
  ".ui-pop[data-sheet]::before :: border-radius": "phone bottom sheets draw a pill-ended top grabber bar",
  ".pg-ask, .pg-botchip :: background": "prompt boxes, bot chips, model chips, kbd hints, disabled danger buttons, and model sheet chips keep light outlined surfaces",
  ".pg-ask, .pg-botchip :: box-shadow": "outlined controls on the phone use a 1px hairline border",
  ".pv-m.on, .mp-pop .mp-chip.on, .pg-chip.on :: background": "selected provider, model, and filter chips restore --selected surface hierarchy",
  ".pv-m.on, .mp-pop .mp-chip.on, .pg-chip.on :: box-shadow": "selected provider, model, and filter chips use a hairline rim",
  ":is(.mseg, .tk-seg) button.on :: background": "active segmented choices restore desktop --seg-on surface hierarchy",
  ":is(.mseg, .tk-seg) button.on :: box-shadow": "active segmented choices use a crisp inset line",
  // 2026-12-06 (the drawer's two-row foot under one scrolling list): the foot is parted from the list by the desktop
  // dock's own hairline (--line-soft), and the dock inside the foot drops its own so the line is drawn once
  ".side-foot :: border-top": "the drawer's foot stands under one scrolling list, parted by the desktop dock's --line-soft hairline",
  ".side-foot > .dock :: border-top": "the dock rides inside the foot, which already carries that hairline",
  // rules at c0784ee40c that name the page (`:root[data-narrow="true"]`), seen once this test read that form too
  ".cm-recall :: background": "the recall button sits plain among the message bar's other unfilled icons",
  // 2026-12-12 (visual QA): a phone's panel is the whole screen (ledger V25: no card inside a card)
  ".window.narrow aside.details :: box-shadow": "the panel covers the whole screen on a phone: the desktop overlay's shadow has nothing beside it to fall on",
  // 2026-12-12 (visual QA): a phone sets what a plugin or app adds as one line of words with no padding
  ".pl-main .pl-adds span :: background": "words with no padding: the desktop's chip fill would hug each one like a highlight, and its 13% tints left the state words under 4.5:1",
};

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? cssFiles(p) : n.endsWith(".css") ? [p] : [];
  });
}

/** ALLOWED keys that excused at least one look in the last phoneLooks() run */
const used = new Set<string>();

/** Every look a phone-only rule gives, as `file: selector :: property: value`. */
function phoneLooks(): string[] {
  const out: string[] = [];
  for (const file of cssFiles(SRC)) {
    const css = readFileSync(file, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const sel = m[1].trim().replace(/\s+/g, " ");
      if (!/\.narrow\b|\[data-narrow(="true")?\]/.test(sel.replace(/:not\(\.narrow\)/g, ""))) continue;
      for (const d of m[2].split(";")) {
        const i = d.indexOf(":");
        if (i < 0) continue;
        const prop = d.slice(0, i).trim();
        const value = d.slice(i + 1).trim().replace(/\s*!important$/, "");
        if (!LOOK.test(prop) || (CLEAR.test(value) && NO_SUCH_STATE.test(sel))) continue;
        // a press tint: a phone has no hover, so its touch shows the desktop's hover fill (a radius stays the desktop's)
        const press = /:active\b/.test(sel) && prop.startsWith("background");
        const hits = Object.keys(ALLOWED).filter((k) => {
          const [part, p] = k.split(" :: ");
          return sel.includes(part) && (prop === p || prop.startsWith(`${p}-`));
        });
        hits.forEach((k) => used.add(k));
        const allowed = press || hits.length > 0;
        if (!allowed) out.push(`${relative(SRC, file)}: ${sel} :: ${prop}: ${value.replace(/\s+/g, " ")}`);
      }
    }
  }
  return out;
}

describe("a phone draws the desktop's look", () => {
  it("no phone-only rule gives an element a radius, fill, rim, shadow or blur of its own, or takes the desktop's away", () => {
    expect(phoneLooks()).toEqual([]);
  });

  it("each allowed exception still names a rule that exists", () => {
    const all = cssFiles(SRC)
      .map((f) => readFileSync(f, "utf-8"))
      .join("\n");
    for (const k of Object.keys(ALLOWED)) expect(all, k).toContain(k.split(" :: ")[0]);
  });

  it("each allowed exception still excuses a phone rule's look (an entry whose rule is gone goes too)", () => {
    used.clear();
    phoneLooks();
    expect(Object.keys(ALLOWED).filter((k) => !used.has(k))).toEqual([]);
  });
});
