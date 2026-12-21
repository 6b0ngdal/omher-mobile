import { expect, test } from "@playwright/test";
import { expectMockPrompt, feed, mock, openApp, typed } from "./term-find-helpers";

test.use({ isMobile: true, hasTouch: true });
test.beforeEach(() => mock("mock.reset"));

for (const theme of ["light", "dark"] as const) {
  for (const width of [320, 390, 430]) {
    test(`${theme} ${width} terminal and input`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      await openApp(page, { theme });
      const id = await page.evaluate(() => (window as unknown as {
        __omherSessions: { startTerminal(agent: string, cwd: string): string }
      }).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
      await expectMockPrompt(page, id);
      const terminal = page.getByTestId("terminal");
      await expect(terminal).toHaveCSS("background-color", "rgb(0, 0, 0)");
      await feed(page, "\r\n\x1b[1m제주 여행 일정  /  Day 01\x1b[0m\r\n" +
        "┌────────┬──────────────────┐\r\n│ 14:00  │ 바닷길 산책      │\r\n└────────┴──────────────────┘\r\n" +
        "\x1b[32m✓ 완료\x1b[0m  12 files  1.08s\r\n\x1b[33m! 대기\x1b[0m  2 tasks\r\n\x1b[31m× 오류\x1b[0m  retry later\r\n" +
        "\x1b[36m~/work\x1b[0m  git:main  0O 1lI [] {}\r\n$ ");
      await expect(terminal).toContainText("바닷길");
      const grid = await terminal.locator(".xterm-rows").evaluate(rows => ({
        rows: rows.children.length, line: rows.firstElementChild?.getBoundingClientRect().height,
        font: getComputedStyle(rows).fontFamily, size: getComputedStyle(rows).fontSize,
        spacing: getComputedStyle(rows).letterSpacing,
      }));
      console.log(width, theme, grid);
      const shots = process.env.OMHER_SHOTS;
      if (shots) await page.screenshot({ path: `${shots}/${theme}-${width}.png` });
      await page.getByTestId("term-ime-toggle").tap();
      const input = page.getByTestId("term-ime-input");
      await input.fill("첫날은 오후부터 잡아 줘");
      await page.getByTestId("tkey-ctrl").tap();
      await expect(page.getByTestId("term-keys")).toHaveAttribute("data-ctrl", "on");
      await expect(input).toHaveValue("첫날은 오후부터 잡아 줘");
      const key = page.getByTestId("tkey-ctrl");
      const plain = await page.getByTestId("tkey-tab").evaluate(el => getComputedStyle(el).backgroundColor);
      await expect(key).not.toHaveCSS("background-color", plain);
      if (shots) await page.screenshot({ path: `${shots}/${theme}-${width}-input.png` });
    });
  }
}

for (const term of [
  { fontSize: 14, lineHeight: 1.1, fontFamily: "" },
  { fontSize: 13, lineHeight: 1.2, fontFamily: "monospace" },
]) {
  test(`saved type ${term.fontSize}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, { theme: "light", term });
    const id = await page.evaluate(() => (window as unknown as {
      __omherSessions: { startTerminal(agent: string, cwd: string): string }
    }).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
    await expectMockPrompt(page, id);
    await feed(page, "\r\n제주 여행 일정  /  Day 01\r\n┌────────┬──────────────────┐\r\n│ 14:00  │ 바닷길 산책      │\r\n└────────┴──────────────────┘\r\n0O 1lI [] {}\r\n$ ");
    const rows = page.getByTestId("terminal").locator(".xterm-rows");
    await expect(rows).toContainText("바닷길");
    await expect(rows).toHaveCSS("font-size", `${term.fontSize}px`);
    console.log(term, await rows.evaluate(el => [el.children.length, getComputedStyle(el).fontFamily, el.firstElementChild?.getBoundingClientRect().height]));
    if (process.env.OMHER_SHOTS) await page.screenshot({path: `${process.env.OMHER_SHOTS}/saved-${term.fontSize}.png`});
  });
}

test("saved light and dark theme choices are preserved on phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, { theme: "light", term: { themeLight: "omher-light", themeDark: "dracula" } });
  const id = await page.evaluate(() => (window as unknown as {
    __omherSessions: { startTerminal(agent: string, cwd: string): string }
  }).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
  await expectMockPrompt(page, id);
  await expect(page.getByTestId("terminal")).toHaveCSS("background-color", "rgb(255, 255, 255)");
});

test("long output scrollback jump-to-bottom and unwrapped selection with load-more work on phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, { theme: "dark" });
  const id = await page.evaluate(() => (window as unknown as {
    __omherSessions: { startTerminal(agent: string, cwd: string): string }
  }).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
  await expectMockPrompt(page, id);
  const longUrl = "https://example.test/mobile/terminal/long-wrapped-path/segment-alpha/segment-beta/final-token-999";
  const burst = Array.from({ length: 85 }, (_, i) => `LOG-${String(i + 1).padStart(3, "0")} output line`).join("\r\n");
  await feed(page, `\r\n${burst}\r\n${longUrl}\r\n$ `);
  // Scroll up far into scrollback and verify Jump to bottom button appears and works
  await page.evaluate(() => {
    const terms = (window as unknown as { __omherTerms?: Set<{ scrollToTop(): void }> }).__omherTerms;
    for (const t of terms ?? []) t.scrollToTop();
  });
  const jump = page.getByTestId("term-scroll-bottom");
  await expect(jump).toBeVisible();
  await jump.tap();
  await expect(jump).toHaveCount(0);
  // Open touch selection overlay: long wrapped URL stays intact as one logical line and scrollback can expand
  await page.getByTestId("tkey-select").tap();
  await expect(page.getByTestId("term-select-lines")).toContainText(longUrl);
  const more = page.getByTestId("term-select-more");
  await expect(more).toBeVisible();
  await feed(page, "\r\nLATE-OUTPUT\r\n");
  await more.tap();
  await expect(page.getByTestId("term-select-lines")).toContainText("LOG-001");
  await expect(page.getByTestId("term-select-lines")).not.toContainText("LATE-OUTPUT");
  await expect(more).toHaveCount(0);
  await page.getByTestId("term-select-close").tap();
});

test("tapping Send while IME is composing commits the text, and multiline uses bracketed paste when active", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, { theme: "dark" });
  const id = await page.evaluate(() => (window as unknown as {
    __omherSessions: { startTerminal(agent: string, cwd: string): string }
  }).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
  await expectMockPrompt(page, id);
  // Simulate Korean IME still composing when the user taps the Send button
  await page.getByTestId("term-ime-toggle").tap();
  const input = page.getByTestId("term-ime-input");
  await input.fill("안녕");
  const beforeCompose = await typed(page);
  await input.evaluate((el: HTMLInputElement) => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "녕" }));
    el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "녕" }));
  });
  await page.getByTestId("term-ime-send").tap();
  await expect.poll(() => typed(page)).toBe(beforeCompose + "안녕\r");
  // Enable bracketed paste on the terminal and send a multiline draft from the still-open phone line editor
  await feed(page, "\x1b[?2004h");
  await page.getByTestId("term-ime-expand").tap();
  const area = page.getByTestId("term-ime-textarea");
  await area.fill("첫째 줄\n둘째 줄");
  const beforeMulti = await typed(page);
  await page.getByTestId("term-ime-send").tap();
  await expect.poll(() => typed(page)).toBe(beforeMulti + "\x1b[200~첫째 줄\n둘째 줄\x1b[201~\r");
});
