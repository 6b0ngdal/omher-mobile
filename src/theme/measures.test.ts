// DESIGN.md's measures that only the density numbers held in aggregate (D/pins.md, section 3), each read off the rule
// that sets it, so breaking one value fails here by name. Ported from the owner's tree (5ca1d93562) onto this one: the
// desktop's own Settings row padding here is 9px 12px, the Home screen and the + menu's recall row are not in this tree,
// so those two readings are not taken. The sizes and the type are phone.test.ts; contrast is
// contrast.test.ts; the spacing grid in all three phone forms is grammar.test.ts ("spacing").
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TERM_DEFAULTS, TERM_PHONE_DEFAULTS, parseTermSettings, termDefaults } from "../sessions/term/settings";
import { termTheme } from "../sessions/term/themes";

const SRC = join(__dirname, "..");
const cssFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? cssFiles(p) : n.endsWith(".css") ? [p] : [];
  });
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
interface Rule {
  file: string;
  selector: string;
  decls: Map<string, string>;
}
const RULES: Rule[] = cssFiles(SRC).flatMap((file) =>
  [...strip(readFileSync(file, "utf-8")).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    file: relative(SRC, file),
    selector: m[1].trim().replace(/\s+/g, " "),
    decls: new Map(
      m[2]
        .split(";")
        .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim().replace(/\s*!important$/, "").replace(/\s+/g, " ")] as const)
        .filter(([p]) => p),
    ),
  })),
);
/** The one rule with this selector in this file (a second one would make the reading ambiguous: it fails too). */
function rule(file: string, selector: string): Map<string, string> {
  const found = RULES.filter((r) => r.file === file && r.selector === selector);
  expect(found.length, `${file}: ${selector}`).toBe(1);
  return found[0].decls;
}

describe("DESIGN.md, layer 2: a phone's measures", () => {
  it("a Settings row puts its control on the title's line while the words keep 200px (120px with no line under the title), 8px between lines and 12px beside; a choice of three spans the row", () => {
    const row = ".window.narrow .st-grp .st-row:not(.ap-row-col):has(> .st-v)";
    const r = rule("settings/settings.css", row);
    expect([r.get("flex-wrap"), r.get("gap")]).toEqual(["wrap", "8px 12px"]);
    expect(rule("settings/settings.css", `${row} > .st-k`).get("flex")).toBe("1 1 200px");
    expect(rule("settings/settings.css", `${row} > .st-k:not(:has(> span))`).get("flex-basis")).toBe("120px");
    expect(rule("settings/settings.css", ".window.narrow .st-grp .st-row > .st-v:has(> .mseg > button:nth-child(3))").get("flex")).toBe("1 1 100%");
  });

  it("a card or Settings row keeps the desktop's 9px 12px padding: no phone rule pads a row", () => {
    expect(rule("settings/settings.css", ".st-row").get("padding")).toBe("9px 12px");
    const padded = RULES.filter((r) => /\.window\.narrow|data-narrow/.test(r.selector) && /\.st-row(?![\w-])[^ >+~]*$/.test(r.selector) && [...r.decls.keys()].some((p) => p.startsWith("padding")));
    expect(padded.map((r) => `${r.file}: ${r.selector}`)).toEqual([]);
  });

  it("12px above a section with its caption, 4px from the caption to its group", () => {
    expect(rule("app/phone-panel.css", ".window.narrow .pn-sec").get("margin")).toBe("12px 0 4px");
  });

  it("a chat: 12px between messages, 8px of air under the header, 16px over the message bar, 12px at each side", () => {
    const thread = rule("chat/phone.css", ".window.narrow .thread");
    expect(thread.get("--msg-gap")).toBe("12px");
    expect(thread.get("padding")).toBe("calc(var(--head-h) + 8px) 0 calc(var(--bar-h) + var(--bar-air) + 16px)");
    expect(rule("chat/phone.css", ".window.narrow").get("--side-pad")).toBe("12px");
  });

  it("the page and panel bodies stand 12px from the screen's sides", () => {
    expect(rule("app/phone-panel.css", ".window.narrow .pn-body").get("padding")).toMatch(/^8px 12px /);
  });

  it("a two-line row is its two 18px lines and 6px above and below (48px): a thread row, a provider row", () => {
    expect(rule("threads/threads.css", ".window.narrow .th-open").get("padding")).toBe("6px var(--side-x) 6px 6px");
    expect(rule("threads/threads.css", ".window.narrow :is(.th-sub, .th-more .th-open)").get("line-height")).toBe("var(--lh-xs)");
    const pv = rule("app/app.css", ".window.narrow .pv-row");
    expect([pv.get("padding-top"), pv.get("padding-bottom")]).toEqual(["6px", "6px"]);
    expect(rule("settings/settings.css", ".window.narrow .pv-list .pv-row").get("line-height")).toBe("var(--lh-xs)");
  });

  it("the terminal's padding is half the Settings value (8 3 4 8px at 16), its keys 8px apart", () => {
    expect(rule("sessions/sessions.css", ":where(.window.narrow) .term-wrap").get("padding")).toBe(
      "calc(var(--term-pad) * 0.5) calc(var(--term-pad) * 0.1875) calc(var(--term-pad) * 0.25) calc(var(--term-pad) * 0.5)",
    );
    expect(rule("sessions/term/term-keys.css", ".term-keys").get("gap")).toBe("8px");
    expect(rule("sessions/term/term-keys.css", ".term-keybar").get("gap")).toBe("8px");
  });

  it("the drawer's foot is two 44px rows: the tabs (with the update pill at their end) and \"me\"", () => {
    const foot = rule("sidebar/sidebar.css", ".window.narrow .foot-row");
    expect([foot.get("min-height"), foot.get("flex-wrap")]).toEqual(["44px", "wrap"]);
    expect(rule("sidebar/sidebar.css", ".window.narrow .foot-row > .upd").get("margin")).toBe("0 -6px 0 auto");
    expect(rule("sidebar/sidebar.css", ".window.narrow .me-btn").get("min-height")).toBe("44px");
  });
});

describe("DESIGN.md, layer 1: the terminal on a phone", () => {
  const phone = (on: boolean) => vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: on && q === "(max-width: 699px)" }) });
  afterEach(() => vi.unstubAllGlobals());

  it("starts from the desktop's 13px with xterm's line height 1 in place of 1.2; a desktop keeps 1.2", () => {
    expect(TERM_PHONE_DEFAULTS).toEqual({ lineHeight: 1, themeLight: "tango-dark", themeDark: "tango-dark" });
    phone(true);
    expect(termDefaults()).toMatchObject({ fontSize: 13, lineHeight: 1 });
    phone(false);
    expect(termDefaults()).toMatchObject({ fontSize: 13, lineHeight: 1.2 });
    expect(TERM_DEFAULTS.fontSize).toBe(13);
  });

  it("starts phones on black in either mode, keeping saved colours and desktop defaults", () => {
    phone(true);
    for (const mode of ["light", "dark"] as const) {
      expect(termTheme(mode, parseTermSettings(null)).background).toBe("#000000");
    }
    const saved = parseTermSettings({ themeLight: "omher-light", themeDark: "dracula" });
    expect(termTheme("light", saved).background).toBe("#ffffff");
    expect(termTheme("dark", saved).background).toBe("#282a36");
    phone(false);
    expect(termDefaults()).toMatchObject({ themeLight: "omher-light", themeDark: "omher-dark" });
  });
});

describe("DESIGN.md, layer 3: what a phone moves", () => {
  it("a thread's header: the bot's name at most 28% of the row, the title on up to two lines", () => {
    expect(rule("threads/threads.css", ".window.narrow .th-head.head .who-btn").get("max-width")).toBe("28%");
    expect(rule("threads/threads.css", ".window.narrow .th-head .th-head-bot").get("text-overflow")).toBe("ellipsis");
    const title = rule("threads/threads.css", ".window.narrow .th-head .th-head-title");
    expect([title.get("-webkit-line-clamp"), title.get("line-clamp"), title.get("overflow")]).toEqual(["2", "2", "hidden"]);
  });

  it("a thread's model stands on a strip over the bar only while the bar has the focus", () => {
    expect(rule("chat/phone.css", ".window.narrow .cm-bar").get("display")).toBe("none");
    const bar = rule("chat/phone.css", ".window.narrow .composer:focus-within > .cm-bar");
    expect([bar.get("display"), bar.get("min-height")]).toEqual(["flex", "44px"]);
  });

  it("a Tasks switch wraps its segments whole and never scrolls; the header's scope switch takes a row of its own where it would wrap", () => {
    const seg = rule("app/phone-panel.css", ".window.narrow :is(.tk-chrome, .tk-head, .tk-dash-bar) > .tk-seg");
    expect(seg.get("flex-wrap")).toBe("wrap");
    for (const p of ["overflow-x", "overflow", "scroll-snap-type"]) expect(seg.has(p), p).toBe(false);
    const button = rule("app/phone-panel.css", ".window.narrow :is(.tk-chrome, .tk-head, .tk-dash-bar) > .tk-seg > button");
    expect([button.get("flex"), button.get("white-space")]).toEqual(["1 1 auto", "nowrap"]);
    expect(rule("app/phone-panel.css", ".window.narrow .tk-head[data-fold] > .tk-scope").get("grid-area")).toBe("2 / 1 / 3 / -1");
    expect(rule("app/phone-panel.css", ".window.narrow .tk-head[data-fold] > .head-right").get("grid-area")).toBe("1 / 3");
    expect(rule("app/phone-panel.css", ".window.narrow .main .tk-head").get("grid-template-rows")).toBe("minmax(48px, auto)");
  });
});
