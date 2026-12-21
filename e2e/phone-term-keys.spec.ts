// A phone's terminal: the find button in its head, and the key row's Ctrl latch wherever the next letter is typed.
//  FE-1: the find button opens the find bar (also while a full-screen program has the alternate screen).
//  SWA-204: Ctrl lit, a letter typed in the key row's own input field goes as Ctrl+letter, and Ctrl lets go.
//  FE-2: in a split, the one key row under the split takes Ctrl+letter typed in the pane it types at.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mock, openApp } from "./term-find-helpers";

const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } as const;

type W = { __omherSessions: { startTerminal(agent: string, cwd?: string): string | null; ptyOf(id: string): number | null } };
type Call = { op: string; id?: number; data?: string };
type KW = W & { __omherMockOut(id: number, d: string): boolean };

async function terminal(page: Page) {
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
  await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}
const ptyOf = (page: Page, id: string) => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id);
const writes = (page: Page, pty: number) =>
  page.evaluate((p) => ((window as unknown as { __omherSessionCalls?: Call[] }).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""), pty);
/** What `go` typed at the program, taken from the writes after it. */
async function typedBy(page: Page, pty: number, go: () => Promise<void>) {
  const before = (await writes(page, pty)).length;
  await go();
  await expect.poll(async () => (await writes(page, pty)).length).toBeGreaterThan(before);
  return (await writes(page, pty)).slice(before).join("");
}
const key = (page: Page, name: string) => page.getByTestId(`tkey-${name}`);
const centre = async (loc: Locator) => {
  const b = (await loc.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
/** A finger held still on the screen at (x, y) for `ms`, then lifted. */
async function hold(page: Page, at: { x: number; y: number }, ms = 700) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
  await page.waitForTimeout(ms);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

test.describe("a phone's terminal", () => {
  test.use(phone);
  test.beforeEach(() => mock("mock.reset"));

  test("FE-1: the find key at the end of the key row opens the find bar, at a prompt and in a full-screen program", async ({ page }) => {
    const { pty } = await terminal(page);
    const find = page.getByTestId("session-term-find");
    await expect(find).toBeVisible();
    await find.tap();
    await expect(page.getByTestId("term-find")).toBeVisible();
    await page.getByTestId("term-find-input").press("Escape");
    await expect(page.getByTestId("term-find")).toHaveCount(0);
    // a full-screen program (alternate screen) keeps its Ctrl+F; the button is not a key, so it finds all the same
    await page.evaluate((p) => (window as unknown as KW).__omherMockOut(p, "\x1b[?1049h"), pty);
    await find.tap();
    await expect(page.getByTestId("term-find")).toBeVisible();
  });

  test("SWA-204: Ctrl, then a letter typed in the key row's own field, is Ctrl+letter, and Ctrl lets go", async ({ page }) => {
    const { pty } = await terminal(page);
    const field = page.getByTestId("term-ime-input");
    // 2026-12-06: the line field shows on demand; the Keyboard key at the row's start opens and focuses it
    await expect(field).toBeHidden();
    await page.getByTestId("term-ime-toggle").tap();
    await expect(field).toBeFocused();
    await key(page, "ctrl").tap();
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "true");
    expect(await typedBy(page, pty, () => page.keyboard.press("c"))).toBe("\x03");
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "false");
    await expect(field).toHaveValue("");
    await expect(field).toBeFocused();
    // the soft keyboard's way (beforeinput insertText, no key code)
    await key(page, "ctrl").tap();
    expect(await typedBy(page, pty, () => page.keyboard.insertText("a"))).toBe("\x01");
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "false");
    await expect(field).toHaveValue("");
    // Ctrl let go: the next letter is plain and stays in the field until it is sent
    await page.keyboard.press("x");
    await expect(field).toHaveValue("x");
    expect(await typedBy(page, pty, () => key(page, "up").tap())).toBe("\x1b[A");
  });

  test("FE-2: in a split, Ctrl on the key row under it, then a letter typed in the pane, is Ctrl+letter", async ({ page }) => {
    const { id, pty } = await terminal(page);
    await hold(page, await centre(page.locator('[data-testid="terminal"] .xterm-screen')));
    await page.getByTestId("term-menu-splitDown").tap();
    await expect(page.getByTestId("terminal")).toHaveCount(2);
    await expect(page.getByTestId("term-keys")).toHaveCount(1);
    // the first pane takes the keyboard back: a tap on it, and the row under the split types at its program
    const frame = page.locator(`[data-testid="terminal"][data-session="${id}"]`);
    await frame.locator(".xterm-screen").tap();
    await expect.poll(() => page.evaluate(() => document.activeElement?.className ?? "")).toContain("xterm-helper-textarea");
    expect(await frame.evaluate((f) => f.contains(document.activeElement))).toBe(true);
    expect(await typedBy(page, pty, () => key(page, "esc").tap())).toBe("\x1b");
    await key(page, "ctrl").tap();
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "true");
    expect(await typedBy(page, pty, () => page.keyboard.press("c"))).toBe("\x03");
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "false");
    // the soft keyboard's way too
    await key(page, "ctrl").tap();
    expect(await typedBy(page, pty, () => page.keyboard.insertText("a"))).toBe("\x01");
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "false");
    // Ctrl let go: the next letter is the program's plain letter
    expect(await typedBy(page, pty, () => page.keyboard.press("c"))).toBe("c");
  });
});
