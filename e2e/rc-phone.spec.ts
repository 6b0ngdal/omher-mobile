import { devices, expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { mockOp } from "./narrow-check";
import { motionDone, popupReady } from "./motion";

async function shot(page: Page, name: string) {
  const dir = process.env.OMHER_SHOTS;
  if (!dir) return;
  await motionDone(page);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: join(dir, `${name}.png`) });
  console.log(name, JSON.stringify(await page.evaluate(() => {
    const el = document.activeElement!;
    const style = getComputedStyle(el);
    return { width: innerWidth, height: innerHeight, doc: document.documentElement.scrollWidth,
      focus: el.getAttribute("data-testid") ?? el.tagName, outline: style.outline,
      animations: [...document.querySelectorAll('[aria-modal=true]')].map(e => getComputedStyle(e).animation),
      text: [...document.querySelectorAll('[aria-current=page], [data-testid=model-label], [data-testid=settings-search], [data-testid=model-search]')].map(e => {
        const s = getComputedStyle(e);
        let bg: Element | null = e;
        while (bg && getComputedStyle(bg).backgroundColor === "rgba(0, 0, 0, 0)") bg = bg.parentElement;
        return [e.getAttribute('data-testid'), s.fontSize, s.lineHeight, s.color, bg && getComputedStyle(bg).backgroundColor];
      }) };
  })));
}

for (const [lang, width, height, theme, reducedMotion] of [
  ["ko", 320, 568, "light", "reduce"], ["en", 390, 844, "dark", "no-preference"],
  ["ja", 360, 740, "dark", "reduce"], ["zh", 412, 915, "light", "no-preference"],
] as const) test.describe(`${lang} ${width} ${theme}`, () => {
  test.use({ viewport: { width, height }, userAgent: devices["Pixel 5"].userAgent, isMobile: true, hasTouch: true, colorScheme: theme, reducedMotion });
  test.beforeEach(async ({ page }, testInfo) => {
    page.on("pageerror", e => console.error(e.message));
    page.on("console", m => { if (m.type() === "error") console.error(m.text()); });
    page.on("response", r => { if (r.status() >= 400) console.error(r.status(), new URL(r.url()).pathname); });
    await mockOp("mock.reset");
    if (testInfo.title === watchCase) {
      await mockOp("mock.clearHistory", { bot: "omh-tui" });
      await mockOp("mock.watchQueued", { bot: "omh-tui", name: "업데이트 확인 결과 ".repeat(12) });
    }
    await page.addInitScript(([l, t]) => {
      localStorage.setItem("omher.lang", l);
      localStorage.setItem("omher.theme", t);
    }, [lang, theme]);
    await page.goto("/");
    await expect(page.getByTestId("bot-kami")).toBeAttached();
    const menu = page.getByTestId("menu");
    if (await menu.getAttribute("aria-expanded") !== "true") await menu.tap();
    await motionDone(page);
  });

  const watchCase = "long watch names leave time and feedback reachable";
  test(watchCase, async ({ page }) => {
    await page.getByTestId("bot-omh-tui").tap();
    const line = page.getByTestId("watch-line").last();
    const action = line.getByTestId("watch-not-useful");
    await expect(action).toBeVisible();
    const label = line.locator(".routine-t");
    await expect(label).toContainText(/\d\d:\d\d/);
    expect(await label.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const box = await action.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await action.tap();
    await expect(action).toBeDisabled();
  });

  test("drawer routes, settings navigation and empty search recovery", async ({ page }) => {
    test.setTimeout(100_000);
    for (const [link, target] of [["nav-home", "home"], ["nav-automations", "automations"], ["nav-plugins", "plugins"],
      ["nav-apps", "apps"], ["tasks-open", "tasks-page"], ["nav-settings", "settings-view"]]) {
      const menu = page.getByTestId("menu");
      if (await menu.getAttribute("aria-expanded") !== "true") await menu.tap();
      await motionDone(page);
      await page.getByTestId(link).tap();
      await expect(menu).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByTestId(target)).toBeVisible();
      await motionDone(page);
      await shot(page, `${lang}-${target}`);
      if (target === "plugins") {
        for (const tab of await page.getByTestId("plug-tabs").getByRole("tab").all()) {
          await tab.tap();
          await expect(tab).toHaveAttribute("aria-selected", "true");
          await shot(page, `${lang}-${await tab.getAttribute("data-testid")}`);
        }
      }
    }
    const search = page.getByTestId("settings-search");
    await search.fill("zzzz-absent-9988");
    await expect(page.getByTestId("settings-results-none")).toBeVisible();
    await shot(page, `${lang}-empty`);
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    for (const id of ["general", "appearance", "usage", "terminal", "agents", "providers", "memory", "computer", "accounts", "bots", "bot-kami"]) {
      const item = page.getByTestId(`settings-nav-${id}`);
      await item.tap();
      await expect(item).toHaveAttribute("aria-current", "page");
      await expect(page.getByTestId(`settings-page-${id}`)).toBeVisible();
      await shot(page, `${lang}-settings-${id}`);
    }
  });

  test("model sheet keeps keyboard navigation inside and returns focus on Escape", async ({ page }) => {
    await shot(page, `${lang}-drawer`);
    await page.getByTestId("bot-kami").tap();
    await motionDone(page);
    const trigger = page.getByTestId("model-pill");
    await trigger.press("Enter");
    const dialog = page.getByRole("dialog").filter({ has: page.getByTestId("model-search") });
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await popupReady(dialog);
    const grip = dialog.getByRole("separator");
    await expect(grip).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await shot(page, `${lang}-reverse`);
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Tab");
    await expect(grip).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("model-search")).toBeFocused();
    await page.getByTestId("model-search").dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});
