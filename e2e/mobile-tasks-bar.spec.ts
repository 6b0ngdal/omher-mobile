import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { mockOp, SHOTS } from "./narrow-check";
import { audit } from "./narrow-audit";
import { motionDone } from "./motion";

test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

async function openDrawer(page: Page) {
  await page.getByTestId("menu").tap();
  await expect(page.getByTestId("drawer-scrim")).toBeVisible();
  await motionDone(page);
}

async function start(page: Page, lang: string, reviews: number) {
  await mockOp("mock.reset");
  await page.addInitScript(({ lang, reviews }) => {
    localStorage.setItem("omher.lang", lang);
    if (!reviews) return;
    const account = { host: "github.com", login: "example", color: "#4c8dff" };
    localStorage.setItem("omher.tasks", JSON.stringify({ scope: "repo", accounts: [account] }));
    const rows = Array.from({ length: reviews }, (_, i) => ({
      repo: "example/app", number: i + 1, title: "Review", url: "", labels: [], author: "example", asked: true, pr: true,
      created: 1, updated: 1, requested: 1, state: "open", draft: false, ci: "", review: "", conflict: false,
    }));
    Object.assign(window, { __omherTasks: { gh: { me: { "example@github.com:review": rows } } } });
  }, { lang, reviews });
  await page.goto("/");
  await openDrawer(page);
  if (reviews) await expect(page.getByTestId("tasks-badge")).toHaveText(String(reviews));
  await expect(page.getByTestId("tasks-bar-rooms")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

for (const [lang, reviews] of [["en", 0], ["ko", 1], ["ja", 0], ["zh", 12]] as const) {
  test(`the drawer's Tasks label and each shortcut have separate touch targets (${lang}, ${reviews} reviews)`, async ({ page, browserName }) => {
    await start(page, lang, reviews);
    const bar = page.getByTestId("tasks-bar");
    const label = page.getByTestId("tasks-open").locator("span");
    await expect(bar.getByRole("button")).toHaveCount(reviews ? 7 : 6);
    for (const width of [360, 390, 699, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      await motionDone(page);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `tasks-drawer-${browserName}-${lang}-${width}.png`) });
      const findings = (await audit(page)).findings.filter(f => f.sel.includes('data-testid="tasks-'));
      expect.soft(findings, `${width}px`).toEqual([]);
      expect.soft(await bar.evaluate(b => b.scrollWidth - b.clientWidth), `${width}px bar overflow`).toBe(0);
      const text = await label.boundingBox();
      const main = await page.getByTestId("tasks-open").boundingBox();
      expect.soft(text!.x + text!.width, `${width}px label end`).toBeLessThanOrEqual(main!.x + main!.width);
    }
    if (reviews) {
      const badge = page.getByTestId("tasks-badge");
      expect(await badge.evaluate(b => parseFloat(getComputedStyle(b).fontSize))).toBeGreaterThanOrEqual(12);
    }
    const text = await label.boundingBox();
    await page.touchscreen.tap(text!.x + text!.width - 2, text!.y + text!.height / 2);
    await expect(page.getByTestId("drawer-scrim")).toBeHidden();
    await expect(page.getByTestId("threads-overview")).toHaveCount(0);
    await expect(page.getByTestId("tasks-page")).toBeVisible();
  });
}

test("the review count opens Me and closes the drawer even from Tasks", async ({ page }) => {
  await start(page, "en", 1);
  await page.getByTestId("tasks-bar-github").tap();
  await expect(page.getByTestId("tasks-scope-repo")).toHaveAttribute("aria-pressed", "true");
  await openDrawer(page);
  await page.getByTestId("tasks-badge").tap();
  await expect(page.getByTestId("tasks-scope-me")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("drawer-scrim")).toBeHidden();
});
