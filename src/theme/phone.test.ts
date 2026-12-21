// The phone half of DESIGN.md: one size bundle in tokens.css (the desktop's type, with two floors and the chat one
// Text size step up), the iOS-only field floor, filled controls drawn at the desktop's size, and a count of the
// phone-only rules outside the bundle that only ever falls.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? cssFiles(p) : n.endsWith(".css") ? [p] : [];
  });
}

interface Rule {
  file: string;
  selector: string;
  decls: Map<string, string>;
}

const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const declsOf = (body: string) =>
  new Map(
    body
      .split(";")
      .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim().replace(/\s*!important$/, "")] as const)
      .filter(([p]) => p),
  );

/** Every innermost rule of every stylesheet, comments removed; a rule inside @media or @supports keeps its own selector. */
function rules(): Rule[] {
  return cssFiles(SRC).flatMap((file) => {
    const css = strip(readFileSync(file, "utf-8"));
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      file: relative(SRC, file),
      selector: m[1].trim().replace(/\s+/g, " "),
      decls: declsOf(m[2]),
    }));
  });
}

/** A phone rule names the window (`.window.narrow`), the page (`:root[data-narrow="true"]`, which main.tsx sets only
 *  while the window is narrow: what a portal or the gate draws is outside `.window`), or both in the reach form
 *  `:is(.window.narrow, :root[data-narrow="true"])` (DESIGN.md: the three ways to write a phone rule). */
const isPhone = (sel: string) => /\.window\.narrow\b|\[data-narrow="true"\]/.test(sel);
/** The bundle: five rules in tokens.css, each naming the phone both ways */
const OWN = `.window.narrow, :root[data-narrow="true"]`;
const DRAWING = `.window.narrow .bv, :root[data-narrow="true"] .bv`;
const CJK = ":is(:lang(ko), :lang(ja), :lang(zh))";
const TEXT_MEDIUM = `[data-text="medium"] .window.narrow, :root[data-text="medium"][data-narrow="true"]`;
const TEXT_LARGE = `[data-text="large"] .window.narrow, :root[data-text="large"][data-narrow="true"]`;
const CAPTIONS = `.window.narrow${CJK}, :root[data-narrow="true"]${CJK}`;
const BUNDLE_SELECTORS = [OWN, TEXT_MEDIUM, TEXT_LARGE, CAPTIONS, DRAWING];
const isBundle = (r: Rule) => r.file === "theme/tokens.css" && BUNDLE_SELECTORS.includes(r.selector);
const BUNDLE_TOKENS = /^--(fs|lh)-(2xs|xs|sm|md|lg|xl|2xl|msg)$|^--caption-tracking$/;
const STEPS = ["2xs", "xs", "sm", "md", "lg", "xl", "2xl"];

const TOKENS = strip(readFileSync(join(SRC, "theme/tokens.css"), "utf-8"));
/** `:root`'s own value of a token (the desktop's), and the Text size rules' `[data-text="…"] { … }` */
const rootBlock = (sel: string) => declsOf(new RegExp(`(?:^|\\})\\s*${sel.replace(/[[\]"().]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(TOKENS)?.[1] ?? "");
const ROOT = rootBlock(":root");
const bundleRule = (sel: string) => rules().find((r) => r.file === "theme/tokens.css" && r.selector === sel);

describe("a phone's sizes", () => {
  it("are one bundle, in tokens.css, that sets only the size tokens DESIGN.md lists", () => {
    // no phone rule but the bundle resizes the type
    const elsewhere = rules().filter((r) => isPhone(r.selector) && !isBundle(r) && [...r.decls.keys()].some((p) => BUNDLE_TOKENS.test(p)));
    expect(elsewhere.map((r) => `${r.file}: ${r.selector}`)).toEqual([]);
    // the five rules, exactly: one that drops the page's name, or a sixth, fails
    const bundle = rules().filter((r) => r.file === "theme/tokens.css" && isPhone(r.selector));
    expect(bundle.map((r) => r.selector)).toEqual(BUNDLE_SELECTORS);
    expect(bundle.flatMap((r) => [...r.decls.keys()].filter((p) => !BUNDLE_TOKENS.test(p)))).toEqual([]);
  });

  it("step the type 12, 13, 13, 14, 16, 20, 28px: the desktop's, with a 12px mark floor and a 13px sentence floor", () => {
    const own = bundleRule(OWN);
    const steps = STEPS.map((s) => own?.decls.get(`--fs-${s}`));
    expect(steps).toEqual(["12px", "13px", "13px", "14px", "16px", "20px", "28px"]);
    // the two floors are the only sizes that differ from the desktop: each is :root's plus 1px
    const desk = STEPS.map((s) => parseFloat(ROOT.get(`--fs-${s}`) ?? "NaN"));
    expect(desk).toEqual([11, 12, 13, 14, 16, 20, 28]);
    STEPS.forEach((s, i) => expect(parseFloat(steps[i] ?? "0"), s).toBe(desk[i] + (i < 2 ? 1 : 0)));
  });

  it("keep every line height the desktop's, on the 2px grid", () => {
    const own = bundleRule(OWN);
    const lh = STEPS.map((s) => own?.decls.get(`--lh-${s}`));
    expect(lh).toEqual(["16px", "18px", "20px", "22px", "24px", "28px", "36px"]);
    STEPS.forEach((s, i) => {
      expect(lh[i], s).toBe(ROOT.get(`--lh-${s}`));
      expect(parseFloat(lh[i] ?? "1") % 2, s).toBe(0);
    });
  });

  it("read a chat one Text size step above the desktop's: 14/22, 15/24, 16/26px", () => {
    const pairs = [OWN, TEXT_MEDIUM, TEXT_LARGE].map((sel) => {
      const r = bundleRule(sel);
      return [r?.decls.get("--fs-msg"), r?.decls.get("--lh-msg")];
    });
    expect(pairs).toEqual([
      ["14px", "22px"],
      ["15px", "24px"],
      ["16px", "26px"],
    ]);
    // the desktop's small, medium and large chat sizes, each one step under the phone's
    const desk = [ROOT.get("--fs-msg"), rootBlock(`[data-text="medium"]`).get("--fs-msg"), rootBlock(`[data-text="large"]`).get("--fs-msg")];
    expect(desk.map((v) => parseFloat(v ?? "NaN") + 1)).toEqual(pairs.map(([f]) => parseFloat(f ?? "0")));
    // each line on the 2px grid, 1.55 to 1.65 times its size
    for (const [f, l] of pairs) {
      expect(parseFloat(l ?? "1") % 2).toBe(0);
      const ratio = parseFloat(l ?? "0") / parseFloat(f ?? "1");
      expect(ratio).toBeGreaterThanOrEqual(1.55);
      expect(ratio).toBeLessThanOrEqual(1.65);
    }
  });

  it("drop a caption's tracking only for a script without case (ko, ja, zh)", () => {
    expect(ROOT.get("--caption-tracking")).toBe("0.07em");
    expect([...(bundleRule(CAPTIONS)?.decls ?? new Map())]).toEqual([["--caption-tracking", "0"]]);
    // nowhere else does the phone change tracking
    expect(rules().filter((r) => isPhone(r.selector) && !isBundle(r) && r.decls.has("letter-spacing")).map((r) => `${r.file}: ${r.selector}`)).toEqual([]);
  });

  it("draw the run graph at the desktop's type, raised to 13px on an 18px line", () => {
    const drawing = bundleRule(DRAWING);
    for (const s of STEPS) {
      const fs = ROOT.get(`--fs-${s}`) ?? "";
      const raised = parseFloat(fs) < 13;
      expect(drawing?.decls.get(`--fs-${s}`), s).toBe(raised ? "13px" : fs);
      expect(drawing?.decls.get(`--lh-${s}`), s).toBe(raised ? "18px" : ROOT.get(`--lh-${s}`));
    }
  });
});

describe("a field on a phone", () => {
  // iOS zooms the page when a focused field's text is under 16px; no other phone does. So the 16px floor is iOS's
  // alone (`@supports (-webkit-touch-callout: none)`), in the reach form so it holds in every portal too.
  const APP = strip(readFileSync(join(SRC, "app/app.css"), "utf-8"));
  const REACH = `:is(.window.narrow, :root[data-narrow="true"])`;
  it("is 16px or more on iOS, in the window and in every portal, and nowhere else", () => {
    const m = /@supports\s*\(\s*-webkit-touch-callout:\s*none\s*\)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/.exec(APP);
    expect(m, "app.css holds an @supports (-webkit-touch-callout: none) block").not.toBeNull();
    const inside = [...(m?.[1] ?? "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((r) => [r[1].trim().replace(/\s+/g, " "), [...declsOf(r[2])]]);
    expect(inside).toEqual([
      [`${REACH} :is(input, textarea, select)`, [["font-size", "max(16px, var(--fs-md))"]]],
      [`${REACH} :is(.composer textarea, .cm-mirror)`, [["font-size", "max(16px, var(--fs-msg))"]]],
    ]);
    expect(/max\(16px, var\(--fs-md\)\) !important/.test(m?.[1] ?? "")).toBe(true);
    // outside that block no stylesheet sets the 16px floor: Android shows a field at its own rule's size
    const elsewhere = cssFiles(SRC).flatMap((f) => {
      const css = strip(readFileSync(f, "utf-8"));
      const rest = f.endsWith("app/app.css") ? css.replace(m?.[0] ?? "\0", "") : css;
      return (rest.match(/max\(16px[^;]*;/g) ?? []).map((v) => `${relative(SRC, f)}: ${v}`);
    });
    expect(elsewhere).toEqual([]);
  });
});

describe("a role's size on a phone", () => {
  // DESIGN.md, layer 1: "A phone rule sets font-size in three cases only: a field's 16px on iOS, the chat's --fs-msg,
  // and a sentence the desktop sets at --fs-2xs (raised to --fs-xs)". Anything else re-maps a role. A mark the desktop
  // sets off the scale (10.5 or 11.5px) takes the mark's own token, --fs-2xs, the way a sentence takes --fs-xs.
  const THREE = /^(var\(--fs-msg\)|max\(16px, var\(--fs-(md|msg)\)\)|var\(--fs-2?xs\))$/;
  // rules that set another size, present at c0784ee40c; not one of DESIGN.md's three cases (left for their owner)
  const KNOWN: Record<string, string> = {
    'app/phone-panel.css: :root[data-narrow="true"] .cm-recall': "var(--fs-md)",
  };
  // the two title roles the desktop sets off the scale, on the scale's nearest step on a phone, rounded up as a phone
  // never sets text smaller than the desktop (DESIGN.md, layer 1): a head's 13.5px title at --fs-md, the bot page's 18px
  // name at --fs-xl. These two rules and these two values only
  const TITLES: Record<string, string> = {
    'app/app.css: :root[data-narrow="true"] :where(.head-title, .kb-head-title, .upd-dlg-t)': "var(--fs-md)",
    "settings/settings.css: .window.narrow :where(.be-name b)": "var(--fs-xl)",
    // OMHER Desktop 1.3.6's 18px display wordmark, on the scale's next step up (app/phone-desktop.css)
    "app/phone-desktop.css: .window.narrow .brand b": "var(--fs-xl)",
  };
  it("is its desktop rule's token: a phone rule sets font-size only for the chat, an iOS field or a raised sentence", () => {
    const other = Object.fromEntries(
      rules()
        .filter((r) => isPhone(r.selector) && !isBundle(r) && r.decls.has("font-size") && !THREE.test(r.decls.get("font-size") ?? ""))
        .map((r) => [`${r.file}: ${r.selector}`, r.decls.get("font-size")]),
    );
    expect(other).toEqual({ ...KNOWN, ...TITLES });
  });
});

describe("a filled control on a phone", () => {
  // DESIGN.md, layer 2: drawn at the desktop's size; the 44px ring in app/phone-touch.css takes the finger
  // a text button and the message bar's two boxed buttons: an icon button (.ui-ib) has no fill, so its drawn box can
  // be a finger's without a block showing
  const FILLED = /\.(btn|send|att-plus)(?![\w-])[^ >+~]*$/;
  const DESKTOP_SIZE = /^(var\(--ctl-(sm|md|lg)\)|auto|0|none)$/;
  it("is drawn at the desktop's size: no phone rule sets its height or width", () => {
    const grown = rules().filter(
      (r) =>
        isPhone(r.selector) &&
        r.selector.split(",").some((part) => !part.includes("::") && FILLED.test(part.trim())) &&
        [...r.decls].some(([p, v]) => /^(min-)?(height|width)$/.test(p) && !DESKTOP_SIZE.test(v)),
    );
    expect(grown.map((r) => `${r.file}: ${r.selector}`)).toEqual([]);
  });
});

/**
 * The phone-only rules outside the bundle, per file, counting all three ways to name the phone (re-based on
 * 2026-12-06: before, only `.window.narrow` rules were counted). A change that removes some lowers the number here in
 * the same commit; a new one needs the reason a token, a role or an arrangement rule cannot carry it. The numbers are
 * the counts after the 2026-12-06 phone redesign; where a file's count rose over c0784ee40c (same counter) the reason
 * is beside it, from its builder's report.
 */
const BUDGET: Record<string, number> = {
  "addbot/addbot.css": 18,
  "app/app.css": 79, // +15: the phone takes OMHER Desktop 1.3.6's colours, its 25 token-only rules (each colour set and theme, in the desktop's order) replacing the 2 accent rules, held by theme/tokens.test.ts; +4: the phone's colours where a desktop one reads under 4.5:1 (since folded into the 1.3.6 rules), the Details head's marks at --fs-2xs, a placeholder in --muted; +1: the full-screen panel draws no overlay shadow; +1: a head's title on the scale's nearest step
  "app/gate.css": 14, // the gate's ssh error ends on more than one word; +13: first-run setup at 320-699px, the gate's own elements only (no token or role carries them): the install and SSH commands wrap inside the screen with Copy on its own row (5), the SSH form's grid and field fit the width (2), setup's padding and action row (2), Check again's press state, the host help's balanced lines and its Korean-only word breaks (2), and every gate button a finger's target (e2e/setup, e2e/remote-only)
  "app/phone-desktop.css": 22, // OMHER Desktop 1.3.6's looks on a phone (titles, message card, bubble rim, drawer, Settings, plan graph, pages), one rule per 1.3.6 rule
  "app/phone-panel.css": 206, // +2: the Kanban board one column at a time under column tabs (BoardView.tsx), and the ask box a textarea (kit.tsx); +1: a button the desktop rims drops only its fill; +2: the bottom shell's tab row stands the bar's height and a tab's name is drawn 44px, so every ring there is whole; +1: a worktree's folder line wraps where it does not fit; +1: a row's status word and folder name at the mark floor; -1: the Details caption names no bot; +2: a plugin or app card's state word in its status text token
  "app/phone-touch.css": 17, // +1: New terminal's agent rows 45px, stacked in a sheet whose worked-out height can put a row between two pixels
  "app/restorePicker.css": 2,
  "bots/bots.css": 9,
  "chat/chat.css": 1, // under reduced motion a phone keeps the jump pill's and the pinned question's fade
  "chat/model/model.css": 3, // +1: the sheet's section caption at the mark floor
  "chat/phone.css": 112, // +4: dock NowLine flush under the phone header above PinnedOwn with a downward 44px touch ring
  "chat/voice/voice.css": 5, // phone voice line/notice wrapping, 50% visual-viewport notice cap, 44px link target, and 0 min-height for ringed chip/buttons
  "handover/handover.css": 4,
  "harness/harness.css": 6,
  "home/home.css": 13, // Home summary view phone spacing, two-line row titles, and active press state
  "items/items.css": 1, // the waiting note in the amber text token (the desktop's light amber reads 4.42 on the page)
  "pages/pages.css": 8,
  "peers/peers.css": 2,
  "runs/runs.css": 21,
  "sessions/phone-head.css": 15,
  "sessions/sessions.css": 10, // +1: a closed terminal's undo toast under the page header, never over the message box; +1: cap TermChat's inline ask card at 45dvh on a phone without clipping desktop permission dialogs
  "sessions/term-media.css": 5,
  "sessions/term/find.css": 4,
  "settings/accounts/accounts.css": 2, // the meta lines at the sentence size; in light a pool's "Sign in again" in the red text token
  "settings/computer/computer.css": 2, // the status words in the text tokens of their dots (--ok reads 4.13 on the light group, --w4 1.9)
  "settings/memory/memory.css": 2, // phone Memory header 260px wrap measure and profile select max-width clamp
  "settings/settings.css": 32, // +1: the page list's section count at the mark floor; +1: a row's tag at the mark floor with the desktop's !important; +1: the bot page's name on the scale's nearest step
  "settings/terminal/terminal.css": 1,
  "sidebar/sidebar.css": 91, // +1: in light the usage card's warning values and states in the text tokens
  "threads/threads.css": 19,
};

describe("phone-only rules", () => {
  it("stay within each file's budget", () => {
    const count: Record<string, number> = {};
    for (const r of rules()) if (isPhone(r.selector) && !isBundle(r)) count[r.file] = (count[r.file] ?? 0) + 1;
    const over = Object.entries(count)
      .filter(([f, n]) => n > (BUDGET[f] ?? 0))
      .map(([f, n]) => `${f}: ${n} > ${BUDGET[f] ?? 0}`);
    expect(over).toEqual([]);
  });

  it("count a rule written in any of the three forms", () => {
    expect([".window.narrow .a", `:root[data-narrow="true"] .a`, `:is(.window.narrow, :root[data-narrow="true"]) .a`].map(isPhone)).toEqual([true, true, true]);
    expect([".window .a", ".window:not(.narrow) .a", `:root[data-narrow="false"] .a`].map(isPhone)).toEqual([false, false, false]);
  });

  it("do not leak phone viewport caps, bare .window descendants or phone-scoped flow rules onto the desktop", () => {
    const selectorTargets = (sel: string): string[] => {
      const rest = sel
        .replace(/^:is\(\.window\.narrow,\s*:root\[data-narrow="true"\]\)\s*/, "")
        .replace(/^:where\(\.window\.narrow\)\s*/, "")
        .replace(/^\.window\.narrow\s+/, "")
        .replace(/^:root\[data-narrow="true"\]\s+/, "")
        .replace(/^\.window\s+/, "")
        .trim();
      const group = /^:(?:is|where)\(([^()]+)\)$/.exec(rest);
      return (group ? group[1].split(",") : rest.split(",")).map((s) => s.trim()).filter(Boolean);
    };
    const PHONE_FLOW = /^(font-size|line-height|max-height|max-width|flex|flex-wrap|overflow-wrap|margin-block|overscroll-behavior)$/;
    const PHONE_ISOLATED: Record<string, readonly string[]> = {
      ".ss-termask": ["max-height", "overflow-y", "overscroll-behavior"],
      ".voice-line": ["padding-bottom", "font-size", "overflow-wrap"],
      ".voice-line .voice-link": ["min-width", "min-height"],
      ".voice-notice": ["max-height", "overflow-wrap", "overflow-y"],
      ".voice-notice .voice-btn": ["min-height", "margin-block"],
      ".voice-line .voice-tidy-chip": ["min-height", "margin-block"],
      ".mem-head": ["flex-wrap"],
      ".mem-head-id": ["flex"],
      ".mem-bot-select": ["max-width"],
      ".mem-stat span": ["overflow-wrap"],
      ".mem-badge": ["font-size"],
      ".mem-status": ["font-size"],
      ".th-ov-detail-head": ["overflow-wrap"],
      ".th-ov-detail-actions": ["flex-wrap"],
    };

    const all = rules();
    // outside a bottom sheet (`[data-sheet]`, set only on narrow screens), no shared rule caps max-height by --vv-
    const viewportCaps = all
      .filter((r) => !isPhone(r.selector) && !r.selector.includes("[data-sheet]") && /--vv-/.test(r.decls.get("max-height") ?? ""))
      .map((r) => `${r.file}: ${r.selector} :: max-height: ${r.decls.get("max-height")}`);
    expect(viewportCaps).toEqual([]);

    // `.window <descendant>` without `.narrow` (or `:not(.narrow)` / state attributes) leaks a phone rule to desktop
    const bareWindow = all
      .filter((r) => !isPhone(r.selector) && r.selector.split(",").some((p) => /^\.window\s+/.test(p.trim()) && p.trim() !== ".window .side"))
      .map((r) => `${r.file}: ${r.selector}`);
    expect(bareWindow).toEqual([]);

    // derived across every stylesheet: a size or flow value a phone rule sets on a target does not appear on that target's shared rule
    const phoneDecls = new Map<string, Map<string, string>>();
    for (const r of all) {
      if (!isPhone(r.selector) || isBundle(r)) continue;
      for (const t of selectorTargets(r.selector)) {
        const map = phoneDecls.get(t) ?? new Map<string, string>();
        for (const [p, v] of r.decls) map.set(p, v);
        phoneDecls.set(t, map);
      }
    }
    const repeatedOnShared: string[] = [];
    for (const r of all) {
      if (isPhone(r.selector)) continue;
      for (const t of selectorTargets(r.selector)) {
        const pm = phoneDecls.get(t);
        if (!pm) continue;
        for (const [p, v] of r.decls) {
          if (PHONE_FLOW.test(p) && !(p === "flex" && v === "1") && pm.get(p) === v) {
            repeatedOnShared.push(`${r.file}: ${r.selector} :: ${p}: ${v}`);
          }
        }
      }
    }
    expect(repeatedOnShared).toEqual([]);

    // bidirectional guard for phone-isolated rules: fails both when a declaration moves back to a shared rule and when an entry goes stale
    const missingOnPhone: string[] = [];
    const leakedToDesktop: string[] = [];
    for (const [sel, props] of Object.entries(PHONE_ISOLATED)) {
      const pm = phoneDecls.get(sel);
      const leaf = sel.includes(" ") && /\.[a-z0-9-]+$/.test(sel) ? sel.slice(sel.lastIndexOf(" ") + 1) : null;
      for (const p of props) {
        if (!pm?.has(p)) missingOnPhone.push(`${sel} :: ${p}`);
        const phoneVal = pm?.get(p);
        for (const r of all) {
          if (isPhone(r.selector)) continue;
          const ts = selectorTargets(r.selector);
          if (!ts.includes(sel) && !(leaf && ts.includes(leaf))) continue;
          const sv = r.decls.get(p);
          if (sv !== undefined && (phoneVal === undefined || sv === phoneVal)) {
            leakedToDesktop.push(`${r.file}: ${r.selector} :: ${p}: ${sv}`);
          }
        }
      }
    }
    expect(missingOnPhone).toEqual([]);
    expect(leakedToDesktop).toEqual([]);
  });
});
