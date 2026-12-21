// The input box of Claude Code and Codex read off the screen (inputBox.ts), on screens recorded from Claude Code 2.1.332
// and Codex 0.171: the empty box after a turn (Claude Code's `❯` between two rules; Codex's `›` with its dim
// "Ask Codex to do anything" placeholder) is empty; the same screens with a draft typed into them (the bytes a CLI
// draws when the person types, written onto the recording at its cursor), a second draft line, an attachment above
// the box, or the cursor on a dialog are not; any other program has no box read.
import { readFileSync } from "node:fs";
import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { boxScreen, inputBox, type BoxCell } from "./inputBox";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

/** The box as the app reads it after `bytes` (and then `more`, drawn at the cursor the recording left). */
async function box(name: string, agent: string, more = "") {
  const t = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  await new Promise<void>((r) => t.write(fixture(name), r));
  if (more) await new Promise<void>((r) => t.write(more, r));
  const got = inputBox(boxScreen(t), agent);
  t.dispose();
  return got;
}

describe("inputBox on recorded screens", () => {
  it("Claude Code's empty box after a turn is empty", async () => {
    expect(await box("claude-bash-answered.bin", "claude")).toEqual({ found: true, empty: true, text: "" });
  });

  it("Codex's box with its placeholder is empty", async () => {
    expect(await box("codex-exec-cancelled.bin", "codex")).toEqual({ found: true, empty: true, text: "" });
  });

  it("a draft typed into either box is not empty, and its text is what the box shows", async () => {
    expect(await box("claude-bash-answered.bin", "claude", "fix the login bug")).toEqual({ found: true, empty: false, text: "fix the login bug" });
    // Codex draws the person's text over its placeholder in the normal colour, the rest of the line cleared
    expect(await box("codex-exec-cancelled.bin", "codex", "\x1b[0mfix the login bug\x1b[K")).toEqual({ found: true, empty: false, text: "fix the login bug" });
  });

  it("a second draft line, or an attachment above the box, is a draft", async () => {
    // Claude Code: the box grows a line and the lower rule moves down; the cursor on the first line
    const two = "first line\x1b[2B\r\x1b[2K  second line\r\n" + "─".repeat(100) + "\x1b[3A\x1b[13G";
    expect((await box("claude-bash-answered.bin", "claude", two)).empty).toBe(false);
    // Codex: the line under the composer row
    expect((await box("codex-exec-cancelled.bin", "codex", "\x1b[0mone\x1b[K\r\n  two\x1b[1A\x1b[6G")).empty).toBe(false);
    // an image waiting over Claude Code's box
    expect((await box("claude-bash-answered.bin", "claude", "\x1b[18;1H[Image #1]\x1b[21;3H")).empty).toBe(false);
  });

  it("the dialog screen has no empty box with the cursor in it", async () => {
    const got = await box("claude-bash-dialog.bin", "claude");
    expect(got.empty).toBe(false);
    expect((await box("codex-exec-dialog.bin", "codex")).empty).toBe(false);
  });

  it("is never read for another program", async () => {
    expect(await box("claude-bash-answered.bin", "shell")).toEqual({ found: false, empty: false, text: "" });
    expect(await box("claude-bash-answered.bin", "codex")).toMatchObject({ empty: false });
  });
});

describe("inputBox rules", () => {
  const c = (ch: string, o: Partial<BoxCell> = {}): BoxCell => ({ ch, dim: false, fg: -1, bold: false, inverse: false, ...o });
  const row = (s: string, o: Partial<BoxCell> = {}) => [...s].map((ch) => c(ch, o));
  const rule = row("─".repeat(40));

  it("does not cut off a Codex draft at a lone line or a model-like continuation", () => {
    const model = row("  GPT-6.3-Astra persistent · /work");
    const bar = row("─".repeat(40), { dim: true });
    for (const rows of [
      [row("› "), bar, model],
      [bar, row("› "), rule, model],
      [bar, row("› "), bar, row("  still editing")],
      [row("› "), [], model, row("  ← for agents")],
    ]) {
      expect(inputBox({ rows, cursorY: rows[0] === bar ? 1 : 0, cursorX: 2 }, "codex").empty).toBe(false);
    }
  });

  it("a placeholder must start at the cursor, be muted and in one style", () => {
    const hint = [c("❯"), c(" "), ...row('Try "fix lint errors"', { dim: true })];
    expect(inputBox({ rows: [rule, hint, rule], cursorY: 1, cursorX: 2 }, "claude").empty).toBe(true);
    // the cursor after it: the person typed it
    expect(inputBox({ rows: [rule, hint, rule], cursorY: 1, cursorX: 22 }, "claude").empty).toBe(false);
    // drawn in the normal colour: text
    expect(inputBox({ rows: [rule, [c("❯"), c(" "), ...row("Try this")], rule], cursorY: 1, cursorX: 2 }, "claude").empty).toBe(false);
    // in a style of its own that is not muted (the marker coloured, the text plain): text
    expect(inputBox({ rows: [rule, [c("❯", { fg: 153 }), c(" "), ...row("Try this")], rule], cursorY: 1, cursorX: 2 }, "claude").empty).toBe(false);
    // two styles in it: not one placeholder
    expect(inputBox({ rows: [rule, [c("❯"), c(" "), ...row("Try", { dim: true }), c(" "), ...row("this", { bold: true })], rule], cursorY: 1, cursorX: 2 }, "claude").empty).toBe(false);
    // a grey true colour counts as muted
    expect(inputBox({ rows: [rule, [c("❯"), c(" "), ...row("Try this", { fg: 0x1000000 | 0x808080 })], rule], cursorY: 1, cursorX: 2 }, "claude").empty).toBe(true);
    // slate/cool grey RGB true colour placeholder wrapped across two lines on narrow phones (40-50 cols)
    const slate = 0x1000000 | (132 << 16) | (139 << 8) | 150;
    expect(
      inputBox(
        {
          rows: [
            rule,
            [c("❯"), c(" "), ...row('Try "write a test for fact-ledger', { fg: slate })],
            row('  .mjs"', { fg: slate }),
            rule,
          ],
          cursorY: 1,
          cursorX: 2,
        },
        "claude",
      ),
    ).toEqual({ found: true, empty: true, text: "" });
  });

  it("a box without both rules, or the cursor outside it, is not found", () => {
    expect(inputBox({ rows: [rule, [c("❯")]], cursorY: 1, cursorX: 2 }, "claude").found).toBe(false);
    expect(inputBox({ rows: [rule, [c("❯")], rule, row("footer")], cursorY: 3, cursorX: 0 }, "claude").found).toBe(false);
    expect(inputBox({ rows: [row("› hi"), [], row("footer")], cursorY: 2, cursorX: 0 }, "codex").found).toBe(false);
  });
});

describe("a draft must never be treated as an empty composer", () => {
  it("Codex keeps content after blank rows and horizontal rules in the recorded composer", async () => {
    for (const gap of ["", "─".repeat(12), "   "]) {
      const typed = "\x1b[0m\x1b[K\r\n" + gap + "\x1b[K\r\n  draft\x1b[K\x1b[2A\x1b[3G";
      expect(await box("codex-exec-cancelled.bin", "codex", typed), gap).toMatchObject({ empty: false });
    }
  });

  for (const [agent, fixture] of [["codex", "codex-exec-cancelled.bin"], ["claude", "claude-bash-answered.bin"]] as const) {
    it(`${agent} keeps a whitespace-only draft when the cursor has moved`, async () => {
      expect((await box(fixture, agent, "\x1b[0m    \x1b[K")).empty).toBe(false);
    });
  }
});

it("reads the complete visible attachment with its blank separator, indentation and soft-wrapped path", async () => {
  const t = new Terminal({ cols: 24, rows: 14, allowProposedApi: true });
  const rule = "─".repeat(t.cols);
  const text = "please check\n\nAttached file (a copy omher saved; open it with your tools):\n- /work/demo/files/note.txt\n  indented";
  try {
    await new Promise<void>(resolve => t.write(rule + "\r\n❯ " + text.replace(/\n/g, "\r\n") + "\r\n" + rule + "\x1b[1A", resolve));
    expect(inputBox(boxScreen(t), "claude")).toEqual({ found: true, empty: false, text });
  } finally { t.dispose(); }
});

it("does not claim to see a paste that overran the lower rule on a narrow phone", async () => {
  const t = new Terminal({ cols: 45, rows: 14, allowProposedApi: true });
  const rule = "─".repeat(24);
  const idle = rule + "\r\n❯ " + "\r\n".repeat(5) + rule + "\x1b[2;3H";
  const text = "please check this\r\n\r\n" + "a".repeat(60) + "\r\n" + "b".repeat(51);
  try {
    await new Promise<void>(resolve => t.write(idle, resolve));
    expect(inputBox(boxScreen(t), "claude")).toMatchObject({ found: true, empty: true });
    await new Promise<void>(resolve => t.write(text, resolve));
    expect(inputBox(boxScreen(t), "claude")).toEqual({ found: false, empty: false, text: "" });
  } finally { t.dispose(); }
});
