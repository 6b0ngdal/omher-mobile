// Every page and tab at a phone's width (412px), filled with data: nothing breaks text into a letter or two a line,
// nothing is cut short with an ellipsis or a line limit, and nothing runs past the screen's right edge outside
// something that scrolls sideways. The pages were made for a
// desktop window; this sweep is what keeps them usable on a phone (the remote web page, a drawer for the sidebar).
// Shots (OMHER_SHOTS=<dir>): narrow-<page>.png for each.
import { expect, test, type Page } from "@playwright/test";
import { broken, check, go, setup, SHOTS, toChat } from "./narrow-check";
import { join } from "node:path";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

test("the chat at a phone's width", async ({ page }) => {
  await setup(page);
  await toChat(page);
  await check(page, "chat");
});

for (const scope of ["repo", "me", "gh"] as const) {
  test(`Tasks › ${scope} at a phone's width`, async ({ page }) => {
    await setup(page);
    await go(page, "tasks-open");
    await page.getByTestId(`tasks-scope-${scope}`).click();
    await check(page, `tasks-${scope}`);
  });
}

test("Tasks › GitHub on a phone: one column at a time, each one whole, a repository picked goes on to its pull requests", async ({ page }) => {
  await setup(page);
  await go(page, "tasks-open");
  await page.getByTestId("tasks-scope-gh").click();
  for (const pane of ["prs", "repos", "side"] as const) {
    await page.getByTestId(`dash-pane-${pane}`).click();
    await check(page, `tasks-gh-${pane}`);
  }
  await page.getByTestId("dash-pane-repos").click();
  await page.getByTestId("dash-repo-all").click();
  await expect(page.getByTestId("dash-prs")).toBeVisible();
  await expect(page.getByTestId("dash-repos")).toBeHidden();
});

for (const nav of ["automations", "plugins", "apps"] as const) {
  test(`${nav} at a phone's width`, async ({ page }) => {
    await setup(page);
    await go(page, `nav-${nav}`);
    await check(page, nav);
  });
}

test("the details panel at a phone's width: every tab, and its close button inside the screen", async ({ page }) => {
  test.setTimeout(60_000);
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await expect(page.getByTestId("details")).toBeVisible();
  const tabs = await page.locator('[data-testid^="panel-tab-"]').evaluateAll((es) => es.map((e) => e.getAttribute("data-testid") as string));
  expect(tabs.length).toBeGreaterThan(1);
  for (const tab of tabs) {
    // the Plans tab's idle mascot animates beside the tabs, so they never read as "stable" to Playwright
    await page.getByTestId(tab).click({ force: true });
    await check(page, tab);
  }
});

test("every Plugins tab at a phone's width", async ({ page }) => {
  await setup(page);
  await go(page, "nav-plugins");
  const tabs = page.getByTestId("plug-tabs").locator("[role='tab']");
  const n = await tabs.count();
  for (let i = 0; i < n; i++) {
    await tabs.nth(i).click();
    await check(page, `plugins-tab-${i}`);
  }
});

test("every Settings section at a phone's width", async ({ page }) => {
  test.setTimeout(90_000);
  await setup(page);
  await go(page, "nav-settings");
  const sections = await page.locator('[data-testid^="settings-nav-"]').evaluateAll((es) => es.map((e) => e.getAttribute("data-testid") as string));
  expect(sections.length).toBeGreaterThan(3);
  const bad: Record<string, string[]> = {};
  for (const s of sections) {
    await page.getByTestId(s).click();
    await page.waitForTimeout(600);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `narrow-${s}.png`) });
    const b = await broken(page);
    if (b.length) bad[s] = b;
  }
  expect(bad).toEqual({});
});
