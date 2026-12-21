// The input box of a Claude Code or Codex in a terminal, read off the screen: whether it is visibly empty (a bot's
// prompt may be pasted into it without merging with the person's draft) and what it shows (whether a paste reached
// it). Pure: the caller hands it the visible rows as cells and where the cursor is. Rules from 2rami/kasaterm's tell
// delivery (`prompt_empty_with_particles`), written fresh for xterm's buffer:
//
// - Claude Code draws its box between two solid rules (`────`); the first row in it starts with `❯`. Codex draws its
//   composer as a row starting with `›` (or `»`), its wrapped and further lines under it, then its
//   footer. The cursor must be in that box.
// - Empty: nothing after the marker on the cursor's row but a placeholder, and nothing on the box's other rows. A
//   placeholder is not the person's text: it starts at the cursor, is drawn muted (dim, or a grey) in a style other than
//   the marker's, and every character of it has that one style, none bold or inverse.
// - An attachment the person added waits just above the box (`[Image #1]`, `[Pasted text #1 +3 lines]`, an object
//   placeholder): that is a draft too.
// A screen where no such box is found is not empty: the caller holds the prompt instead of guessing.
import type { Terminal } from "@xterm/xterm";

export interface BoxCell {
  ch: string;
  dim: boolean;
  /** -1: the default colour; 0..255: a palette colour; 0x1000000 | rgb: a true colour */
  fg: number;
  bg?: number;
  bold: boolean;
  inverse: boolean;
  /** the right half of a wide character: a column, no text of its own */
  half?: boolean;
}

export interface BoxScreen {
  rows: BoxCell[][];
  /** A physical row wrapping the preceding one has no newline in the actual input. */
  wrapped?: boolean[];
  cursorY: number;
  cursorX: number;
}

export interface InputBox {
  /** the box was found on screen with the cursor in it */
  found: boolean;
  /** found and visibly empty */
  empty: boolean;
  /** the text in the box (its rows, the marker and placeholder left out), for seeing a paste land */
  text: string;
}

/** The programs whose input box is read. */
export const BOX_AGENTS: readonly string[] = ["claude", "codex"];

/** How far above and below the cursor the box's edges are looked for. */
const EDGE_MAX = 24;
const RULE = /^[╭╰┌└]?[─━]{8,}[╮╯┐┘]?$/;
const ATTACHED = /\[image|\[attachment|\[pasted text|image #/i;
const RGB = 0x1000000;

const blank = (c: BoxCell | undefined) => !c || !c.ch || !c.ch.trim();
const rowText = (r: BoxCell[]) => r.map((c) => (c.half ? "" : c.ch || " ")).join("");
const isRule = (r: BoxCell[] | undefined) => !!r && RULE.test(rowText(r).trim());
const marker = (agent: string, ch: string) => (agent === "claude" ? ch === "❯" : ch === "›" || ch === "»");

/** A grey or dim colour, as CLIs draw a placeholder. */
function muted(c: BoxCell): boolean {
  if (c.dim) return true;
  if (c.fg === 8 || (c.fg >= 240 && c.fg <= 247)) return true;
  if (c.fg >= RGB) {
    const v = c.fg - RGB;
    const r = (v >> 16) & 255;
    const g = (v >> 8) & 255;
    const b = v & 255;
    const hi = Math.max(r, g, b);
    const lo = Math.min(r, g, b);
    const avg = (r + g + b) / 3;
    return hi - lo <= 32 && avg >= 60 && avg <= 210;
  }
  return false;
}
const sameStyle = (a: BoxCell, b: BoxCell) => a.dim === b.dim && a.fg === b.fg;

function codexInputEnd(rows: BoxCell[][], mark: number, cursorY: number): number | null {
  const top = rows[mark - 1];
  if (!top) return null;
  const bg = top[0]?.bg;
  const shadedPadding = (r: BoxCell[]) => bg !== undefined && bg !== -1 && r.every((c) => blank(c) && c.bg === bg);
  const mutedDivider = (r: BoxCell[]) => r.length >= 8 && r.every((c) => c.ch === "─" && muted(c));
  for (let model = rows.length - 1; model >= rows.length - 2 && model > cursorY + 1; model--) {
    if (!/^(?:GPT-[0-9]|o[0-9]).*·/i.test(rowText(rows[model]!).trim())) continue;
    const edge = model - 1;
    const bottom = rows[edge]!;
    if (bottom.length !== top.length) continue;
    if (shadedPadding(top) && shadedPadding(bottom) && rows[mark]![0]?.bg === bg) return edge - 1;
    if (mutedDivider(top) && mutedDivider(bottom)) return edge - 1;
  }
  return null;
}

/** The rows the box spans, with the row its marker is on; null when there is no box with the cursor in it. */
function boxRows(s: BoxScreen, agent: string): { top: number; end: number; mark: number } | null {
  const { rows, cursorY } = s;
  if (cursorY < 0 || cursorY >= rows.length) return null;
  if (agent === "claude") {
    let top = -1;
    for (let y = cursorY - 1; y >= Math.max(0, cursorY - EDGE_MAX); y--) {
      if (isRule(rows[y])) {
        top = y;
        break;
      }
    }
    let end = -1;
    for (let y = cursorY + 1; y < Math.min(rows.length, cursorY + EDGE_MAX); y++) {
      if (isRule(rows[y])) {
        end = y;
        break;
      }
    }
    if (top < 0 || end < 0) return null;
    return { top: top + 1, end: end - 1, mark: top + 1 };
  }
  // Codex draws a marker at or above the cursor.
  let mark = -1;
  for (let y = cursorY; y >= Math.max(0, cursorY - EDGE_MAX); y--) {
    const r = rows[y]!;
    const first = r.findIndex((c) => !blank(c));
    if (first >= 0 && marker(agent, r[first]!.ch)) {
      mark = y;
      break;
    }
    if (first < 0) return null; // a blank row between the cursor and any marker: not the composer
  }
  if (mark < 0) return null;
  const framed = codexInputEnd(rows, mark, cursorY);
  if (framed !== null) return { top: mark, end: framed, mark };
  // Count every row except the known footer. A blank row or a horizontal rule can be part of a draft.
  let end = rows.length - 1;
  const line = (y: number) => rowText(rows[y]!).trim();
  while (end > mark && !line(end)) end--;
  if (end > mark && /^(?:← for agents\s*·\s*)?\? for shortcuts\b/i.test(line(end))) {
    end--;
    if (end > mark && /^(?:GPT-[0-9]|o[0-9]).*·/i.test(line(end))) end--;
    if (end > mark && line(end)) return null;
  }
  if (cursorY > end) return null;
  return { top: mark, end, mark };
}

/** The input box of `agent` ("claude", "codex") on this screen. Any other program: not found. */
export function inputBox(s: BoxScreen, agent: string | null | undefined): InputBox {
  const none: InputBox = { found: false, empty: false, text: "" };
  if (!agent || !BOX_AGENTS.includes(agent)) return none;
  const at = boxRows(s, agent);
  if (!at) return none;
  const { rows, cursorY, cursorX } = s;
  const markRow = rows[at.mark]!;
  const m = markRow.findIndex((c) => !blank(c));
  if (m < 0 || !marker(agent, markRow[m]!.ch)) return none;
  // Keep the newlines and indentation of the actual paste. Discard only xterm's empty
  // padding cells at the end of each row. A printed space at a soft wrap belongs to the text.
  let visible = "";
  for (let y = at.top; y <= at.end; y++) {
    const r = rows[y]!;
    let end = r.length;
    while (end && !r[end - 1]!.ch) end--;
    if (y > at.top && !s.wrapped?.[y]) visible += "\n";
    visible += rowText(r.slice(y === at.mark ? m + 1 : 0, end));
  }
  const text = visible.trim();
  let empty = cursorY === at.mark && cursorX === m + 2;
  // after the marker: nothing, or a placeholder that starts at the cursor (which may wrap onto subsequent lines on narrow phones)
  const first = markRow.findIndex((c, x) => x > m && !blank(c));
  const hint = first >= 0 ? markRow[first]! : null;
  if (empty && hint) {
    empty =
      first === cursorX &&
      muted(hint) &&
      !sameStyle(hint, markRow[m]!) &&
      markRow.slice(first).every((c) => blank(c) || (sameStyle(c, hint) && !c.bold && !c.inverse));
  }
  // the box's other rows are blank, or continue the exact same muted placeholder wrapped on a narrow screen
  let gap = false;
  for (let y = at.top; empty && y <= at.end; y++) {
    if (y === at.mark) continue;
    const row = rows[y]!;
    if (!row.some((c) => !blank(c))) {
      gap = true;
      continue;
    }
    if (gap || !hint || !row.every((c) => blank(c) || (sameStyle(c, hint) && !c.bold && !c.inverse))) empty = false;
  }
  // an attachment waiting above the box
  for (let y = Math.max(0, at.top - (agent === "claude" ? 4 : 3)); empty && y < at.top; y++) {
    const line = rowText(rows[y]!);
    if (ATTACHED.test(line) || line.includes("￼")) empty = false;
  }
  return { found: true, empty, text: first >= 0 && empty ? "" : text };
}

/** The visible screen of `term` as `inputBox` reads it (omher's own buffer: nothing is asked of the program). */
export function boxScreen(term: Terminal): BoxScreen {
  const b = term.buffer.active;
  const rows: BoxCell[][] = [];
  const wrapped: boolean[] = [];
  const cell = b.getNullCell();
  for (let y = 0; y < term.rows; y++) {
    const line = b.getLine(b.baseY + y);
    wrapped.push(!!line?.isWrapped);
    const row: BoxCell[] = [];
    for (let x = 0; line && x < term.cols; x++) {
      const c = line.getCell(x, cell);
      if (!c) break;
      if (c.getWidth() === 0) {
        row.push({ ch: "", dim: false, fg: -1, bold: false, inverse: false, half: true });
        continue;
      }
      const fg = c.isFgDefault() ? -1 : c.isFgRGB() ? RGB | c.getFgColor() : c.getFgColor();
      const bg = c.isBgDefault() ? -1 : c.isBgRGB() ? RGB | c.getBgColor() : c.getBgColor();
      row.push({ ch: c.getChars(), dim: !!c.isDim(), fg, bg, bold: !!c.isBold(), inverse: !!c.isInverse() });
    }
    rows.push(row);
  }
  return { rows, wrapped, cursorY: b.cursorY, cursorX: b.cursorX };
}
