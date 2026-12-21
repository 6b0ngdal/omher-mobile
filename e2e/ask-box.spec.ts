// The ask box on Plugins, Apps and Automations: a one-line field on a desktop window (Enter adds nothing, sends when
// there is something to send; one row tall), and on a phone a textarea that wraps a long hint or message instead of
// cutting it while keeping one line's keys (Enter adds no line, a pasted newline becomes a space).
// From the owner's tree (b3cd8e97d5, 14d95d266a); the desktop half is unchanged from before the phone textarea.
import { expect, test } from "@playwright/test";

test("the ask box keeps one line: Enter adds nothing, one row on a desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await page.getByTestId("nav-plugins").click();
  const box = page.getByTestId("ask-input");
  await expect(box).toBeVisible();
  // the desktop keeps its one-line input
  expect(await box.evaluate((e) => e.tagName)).toBe("INPUT");
  await box.focus();
  await page.keyboard.press("Enter");
  await expect(box).toHaveValue("");
  await box.fill("first line\nsecond line");
  await expect(box).toHaveValue("first line second line");
  const h = await box.evaluate((e) => e.getBoundingClientRect().height);
  expect(h).toBeLessThanOrEqual(30);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });

  test("the ask box wraps its whole hint, and keeps one line's keys", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.getByTestId("nav-plugins").click();
    const box = page.getByTestId("ask-input");
    await expect(box).toBeVisible();
    expect(await box.evaluate((e) => e.tagName)).toBe("TEXTAREA");
    // the hint reads whole: on more than one line where it is longer than the box is wide, nothing cut or scrolled
    const fit = await box.evaluate((e) => {
      const el = e as HTMLTextAreaElement;
      const cs = getComputedStyle(el);
      return { h: el.getBoundingClientRect().height, sh: el.scrollHeight, ch: el.clientHeight, ws: cs.whiteSpace, resize: cs.resize, family: cs.fontFamily === getComputedStyle(document.body).fontFamily };
    });
    expect(fit.ws).toBe("pre-wrap");
    expect(fit.sh).toBeLessThanOrEqual(fit.ch + 1);
    expect(fit.resize).toBe("none");
    expect(fit.family).toBe(true);
    // a long message grows the box rather than scrolling inside it
    await box.fill("Find me a plugin that reads my calendar and tells the bot what is on today and tomorrow, please");
    const grown = await box.evaluate((e) => ({ h: e.getBoundingClientRect().height, sh: e.scrollHeight, ch: e.clientHeight }));
    expect(grown.h).toBeGreaterThan(40);
    expect(grown.sh).toBeLessThanOrEqual(grown.ch + 1);
    // one line's keys
    await box.fill("");
    await box.focus();
    await page.keyboard.press("Enter");
    await expect(box).toHaveValue("");
    await box.fill("first line\nsecond line");
    await expect(box).toHaveValue("first line second line");
  });
});
