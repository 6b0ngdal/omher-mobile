// Contrast as a phone draws it, in two colour sets: "omh", the default that everyone who never picks a set runs
// (`:root`, its light rule and the omh block), and "hermes", the one set that changes the surfaces too (navy in dark,
// grays in light). Each set takes the phone's own colour rules in app/app.css on top, because those are what a phone
// shows (DESIGN.md: Bongdal Pocket is the phone view; the desktop's colours are its own developer's). This reads both
// stylesheets itself: a value edited there is the value checked here.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sheet = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const TOKENS_CSS = sheet("./tokens.css");
const APP_CSS = sheet("../app/app.css");

/** The custom properties a rule with exactly this selector declares. */
function block(selector: string, css = TOKENS_CSS): Record<string, string> {
  const lines = css.split("\n");
  const at = lines.findIndex((line) => line.trim() === `${selector} {`);
  if (at < 0) throw new Error(`no rule "${selector}"`);
  const out: Record<string, string> = {};
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === "}") break;
    const m = /^\s*(--[\w-]+):\s*(.+?);?\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const ACCENT = block('[data-palette="hermes"]');
const SHAPE = block(':root[data-palette="hermes"]');
const DARK = block(':root[data-palette="hermes"]:not([data-theme="light"])');
const LIGHT = block(':root[data-theme="light"][data-palette="hermes"]');

// the phone's colour rules (app/app.css): OMHER Desktop 1.3.6's colours, each desktop selector under the phone's
const phone = (selector: string) => block(`:root[data-narrow="true"]${selector}`, APP_CSS);
const PHONE = {
  root: phone(""),
  light: phone('[data-theme="light"]'),
  omh: phone('[data-palette="omh"]'),
  omhLight: phone('[data-theme="light"][data-palette="omh"]'),
  hermes: phone('[data-palette="hermes"]'),
  hermesDark: phone('[data-palette="hermes"]:not([data-theme="light"])'),
  hermesLight: phone('[data-theme="light"][data-palette="hermes"]'),
};

// what a phone's <html> ends up with, in cascade order: the desktop's blocks, then the phone's in the same order
const TOKENS = {
  omh: {
    dark: { ...block(":root"), ...block('[data-palette="omh"]'), ...PHONE.root, ...PHONE.omh },
    light: {
      ...block(":root"), ...block('[data-theme="light"]'), ...block('[data-palette="omh"]'),
      ...PHONE.root, ...PHONE.light, ...PHONE.omh, ...PHONE.omhLight,
    },
  },
  hermes: {
    dark: { ...block(":root"), ...ACCENT, ...SHAPE, ...DARK, ...PHONE.root, ...PHONE.hermes, ...PHONE.hermesDark },
    light: {
      ...block(":root"), ...block('[data-theme="light"]'), ...ACCENT, ...SHAPE, ...LIGHT,
      ...PHONE.root, ...PHONE.light, ...PHONE.hermes, ...PHONE.hermesLight,
    },
  },
};
type Palette = keyof typeof TOKENS;
type Mode = "dark" | "light";
const CASES: [Palette, Mode][] = [
  ["omh", "dark"],
  ["omh", "light"],
  ["hermes", "dark"],
  ["hermes", "light"],
];

type Rgb = [number, number, number];
function rgb(set: Palette, mode: Mode, name: string): Rgb {
  const tokens: Record<string, string> = TOKENS[set][mode];
  let v = tokens[name];
  for (let hop = 0; hop < 8 && v?.startsWith("var("); hop++) v = tokens[v.slice(4, -1).trim()];
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v ?? "");
  if (!m) throw new Error(`${set} ${mode} ${name} is not a hex colour: ${v}`);
  const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}
const mix = (a: Rgb, pct: number, b: Rgb): Rgb => a.map((c, i) => (c * pct + b[i] * (100 - pct)) / 100) as Rgb;
function lum([r, g, b]: Rgb): number {
  const f = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("the hermes colour set", () => {
  it("sets every surface and text colour in both themes, so nothing of another set's shows through", () => {
    const surfaces = ["--page", "--bg", "--side", "--raise", "--raise2", "--line", "--line-soft", "--line-strong", "--active-row", "--search-bg"];
    const text = ["--ink", "--body", "--muted", "--quiet", "--ok", "--danger", "--accent", "--bub-bot", "--user", "--scrollbar", "--shadow", "--pop-shadow"];
    for (const name of [...surfaces, ...text]) {
      expect(DARK[name], `dark ${name}`).toBeTruthy();
      expect(LIGHT[name], `light ${name}`).toBeTruthy();
    }
    // light's link, bubble and spinner are its own: the accent block's are the dark ones, and that block comes
    // after the base light rule in the file, so what light does not restate it gets from dark
    for (const name of Object.keys(ACCENT).filter((n) => !/^--a\d$/.test(n))) expect(LIGHT[name], `light ${name}`).toBeTruthy();
  });

  it("keeps the accent in the block the Settings swatch reads, and the surfaces out of it", () => {
    expect(Object.keys(ACCENT).sort()).toEqual(["--a1", "--a2", "--a3", "--bub-me", "--link", "--spin"]);
    expect(ACCENT["--a1"]).toBe("#0000f2");
  });
});

describe("contrast on a phone, in the default set and in hermes", () => {
  it.each(CASES)("%s %s: text reads at 4.5:1 on the chat, the sidebar, a raised surface, the chosen row and both bubbles", (set, mode) => {
    const surfaces = ["--bg", "--side", "--raise", "--raise2", "--active-row", "--bub-bot", "--bub-me"];
    // your bubble keeps the desktop's tint on a phone (e2e/phone-polish.spec.ts, palette parity), where the default
    // set's --muted reads 4.39 in dark: on it only --ink and --body are text
    const on = (fg: string) => (fg === "--muted" ? surfaces.filter((s) => s !== "--bub-me") : surfaces);
    for (const fg of ["--ink", "--body", "--muted"]) {
      for (const bg of on(fg)) expect(contrast(rgb(set, mode, fg), rgb(set, mode, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(CASES)("%s %s: the faintest gray carries 11px text on the sidebar and the chat", (set, mode) => {
    for (const bg of ["--side", "--bg"]) expect(contrast(rgb(set, mode, "--quiet"), rgb(set, mode, bg)), `--quiet on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(CASES)("%s %s: links and the accent ink read on the chat, and a link inside either bubble", (set, mode) => {
    for (const fg of ["--link", "--accent"]) expect(contrast(rgb(set, mode, fg), rgb(set, mode, "--bg")), fg).toBeGreaterThanOrEqual(4.5);
    for (const bg of ["--bub-bot", "--bub-me"]) expect(contrast(rgb(set, mode, "--link"), rgb(set, mode, bg)), `--link on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  // status words ("+3", "Open", "FAILURE", "✓ 4m 12s") take the text twins; the dot colours draw dots, rings and edges
  it.each(CASES)("%s %s: status text reads at 4.5:1 on every surface and tint it sits on", (set, mode) => {
    for (const fg of ["--ok-text", "--danger-text"]) {
      const ink = rgb(set, mode, fg);
      for (const bg of ["--bg", "--side", "--raise", "--grp-bg"]) expect(contrast(ink, rgb(set, mode, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      // a badge's own tint (elsewhere/diffPr.css `.pr-state`, `.pr-badge`: 12% of its ink) over the chat and the panel
      for (const bg of ["--bg", "--side"]) expect(contrast(ink, mix(ink, 12, rgb(set, mode, bg))), `${fg} on its tint over ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(CASES)("%s %s: a status dot is told from the chat and the sidebar at 3:1", (set, mode) => {
    for (const dot of ["--ok", "--danger"]) for (const bg of ["--bg", "--side"]) expect(contrast(rgb(set, mode, dot), rgb(set, mode, bg)), `${dot} on ${bg}`).toBeGreaterThanOrEqual(3);
  });

  it.each(CASES)("%s %s: a spinner, a mark a pixel or two thick, reads at 4.5:1 on the chat and the sidebar", (set, mode) => {
    for (const bg of ["--bg", "--side"]) expect(contrast(rgb(set, mode, "--spin"), rgb(set, mode, bg)), `--spin on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(CASES)("%s %s: the ink on the accent reads on every stop of its gradient", (set, mode) => {
    for (const stop of ["--a1", "--a2", "--a3"]) expect(contrast(rgb(set, mode, "--on-accent"), rgb(set, mode, stop)), stop).toBeGreaterThanOrEqual(4.5);
  });

  it.each(CASES)("%s %s: the 16 terminal colours keep 4.5:1 on the chat, a bot bubble and a code block", (set, mode) => {
    // a code block's own surface (chat.css `.md pre`)
    const code = mix(rgb(set, mode, "--ink"), 5, rgb(set, mode, "--page"));
    for (let n = 0; n < 16; n++) {
      const fg = rgb(set, mode, `--ansi-${n}`);
      expect(contrast(fg, rgb(set, mode, "--bg")), `--ansi-${n} on --bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg, rgb(set, mode, "--bub-bot")), `--ansi-${n} on --bub-bot`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg, code), `--ansi-${n} on a code block`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(["omh", "hermes"] as const)("%s dark: a live dot in the accent's lightest stop is told from the stage at 3:1", (set) => {
    expect(contrast(rgb(set, "dark", "--a3"), rgb(set, "dark", "--bg"))).toBeGreaterThanOrEqual(3);
  });
});
