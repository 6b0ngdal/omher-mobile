// A phone in remote web mode: its relay socket drops while a size tell is in flight (remote/phone.js fails it), and
// the page was fitted to a shorter box meanwhile (the address bar came back). The program kept the old size and went
// on drawing for it, so the bottom of its screen fell off xterm's: Claude Code's input box lost its lower rule and a
// chat-view send said "the input box is not on screen" until the size changed again (sessions.ts `tellSize`).
// The mock host's call log (`__omherSessionCalls`) is wrapped here so that the next size tell fails, as one lost with
// the relay does; nothing in the app is switched for the test.
import { expect, test, type Page } from "@playwright/test";
import { feed, mock, newTerminal, openApp } from "./term-find-helpers";

test.beforeEach(async () => {
  await mock("mock.reset");
});

type Call = { op: string; cols?: number; rows?: number; lost?: boolean };
type T = { element?: HTMLElement; cols: number; rows: number };

const resizes = (page: Page) => page.evaluate(() => ((window as unknown as { __omherSessionCalls?: Call[] }).__omherSessionCalls ?? []).filter((c) => c.op === "resize"));

const size = (page: Page) =>
  page.evaluate(() => {
    const host = document.querySelector('[data-testid="terminal"] .xterm');
    const t = [...(window as unknown as { __omherTerms: Set<T> }).__omherTerms].find((x) => x.element === host)!;
    return { cols: t.cols, rows: t.rows };
  });

/** The next `n` size tells fail on their way (logged with `lost: true`), as ones in flight when the relay drops. */
const loseResizes = (page: Page, n: number) =>
  page.evaluate((count) => {
    const w = window as unknown as { __omherSessionCalls?: Call[] };
    const calls = (w.__omherSessionCalls ??= []);
    const push = calls.push.bind(calls);
    let left = count;
    calls.push = (...items: Call[]) => {
      const c = items[0];
      if (items.length === 1 && c?.op === "resize" && left > 0) {
        left--;
        push({ ...c, lost: true });
        throw new Error("bridge connection lost");
      }
      return push(...items);
    };
  }, n);

/** vim/htop: alternate screen, absolute positioning, a status line on the last row. */
const altScreen = (cols: number, rows: number) => {
  const ESC = "\x1b";
  const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - [...s].length));
  let s = `${ESC}[?1049h${ESC}[H${ESC}[2J${ESC}[?25l`;
  for (let r = 1; r < rows; r++) s += `${ESC}[${r};1H${pad(`  ${r}  line of the file`, cols)}`;
  return s + `${ESC}[${rows};1H${ESC}[7m${pad(" status ", cols)}${ESC}[0m${ESC}[3;5H${ESC}[?25h`;
};

test("a size tell that never reached the program is told again, so the program ends at xterm's size", async ({ page }) => {
  await openApp(page);
  await newTerminal(page);
  const { cols, rows } = await size(page);
  await feed(page, altScreen(cols, rows));
  const sent = (await resizes(page)).length;
  await loseResizes(page, 1);
  const vp = page.viewportSize()!;
  await page.setViewportSize({ width: vp.width, height: vp.height - 80 });
  await expect.poll(async () => (await size(page)).rows).toBeLessThan(rows);
  const now = await size(page);
  await expect.poll(async () => (await resizes(page)).slice(sent).filter((c) => !c.lost).at(-1), { timeout: 5000 }).toMatchObject({ cols: now.cols, rows: now.rows });
  const told = (await resizes(page)).slice(sent);
  expect(told[0]).toMatchObject({ lost: true, cols: now.cols, rows: now.rows });
  // what size the program has is unknown after a lost tell, and a pty resized to its own size sends no SIGWINCH: one
  // size off first, then the real one, so it redraws whichever size it has
  expect(told.slice(1).map((c) => `${c.cols}x${c.rows}`)).toEqual([`${now.cols + 1}x${now.rows}`, `${now.cols}x${now.rows}`]);
});
