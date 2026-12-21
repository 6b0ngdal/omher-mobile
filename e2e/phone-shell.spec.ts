// The phone's shell (audit 2026-12-06): what stands at the screen's foot on a phone keeps out of the soft keyboard and
// the home indicator, and a bottom sheet keeps its size however often the window resizes.
import { expect, test, type Page } from "@playwright/test";
import { mockOp } from "./narrow-check";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
test.afterEach(() => mockOp("mock.reset"));

async function openDrawer(page: Page) {
  await page.getByTestId("menu").click();
  await page.waitForTimeout(350);
}

// SWC-304: the Add-bot list, a sheet on a phone, lost 16px on every resize (address bar, keyboard, turning) down to
// 160px: the cap the desktop popover takes from its own top edge stayed on it as an inline max-height.
test("the Add-bot list sheet keeps its height across resizes", async ({ page }) => {
  await mockOp("mock.manyBots", { n: 24 });
  await page.goto("/");
  await openDrawer(page);
  await page.getByTestId("bot-add").click();
  await page.getByTestId("addbot-tab-here").click();
  const pop = page.locator(".ab-pop");
  await expect(pop).toHaveAttribute("data-sheet", "");
  await page.waitForTimeout(400); // its entrance
  const first = (await pop.boundingBox())!.height;
  expect(first).toBeGreaterThan(915 / 2);
  for (let i = 0; i < 6; i++) {
    await page.setViewportSize({ width: 412, height: i % 2 ? 915 : 860 });
    await page.waitForTimeout(60);
  }
  await page.setViewportSize({ width: 412, height: 915 });
  await page.waitForTimeout(100);
  expect(await pop.evaluate((e) => e.style.maxHeight)).toBe("");
  expect(Math.abs((await pop.boundingBox())!.height - first)).toBeLessThan(1);
});

// SWB-102: the bottom terminal panel (GitHub's "sign in to another account" opens one) stayed at the page's foot under
// the soft keyboard, its prompt hidden.
test("the bottom terminal panel stands on the soft keyboard", async ({ page }) => {
  // a stand-in visual viewport the test shrinks as a soft keyboard does (narrow-touch.spec.ts)
  await page.addInitScript(() => {
    const t = new EventTarget();
    const vv = Object.assign(t, { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  });
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
  await page.evaluate(async () => (await import("/src/terminal/state.ts")).toggleTerminal());
  const panel = page.getByTestId("termpanel");
  await expect(panel).toBeVisible();
  const bottom = async () => {
    const b = (await panel.boundingBox())!;
    return b.y + b.height;
  };
  expect(await bottom()).toBeGreaterThan(900);
  const keyboard = (h: number) =>
    page.evaluate((k) => {
      const vv = window.visualViewport as unknown as EventTarget & { height: number };
      vv.height = innerHeight - k;
      vv.dispatchEvent(new Event("resize"));
    }, h);
  await keyboard(320);
  await expect.poll(bottom).toBeLessThanOrEqual(915 - 320 + 1);
  // the whole panel is on screen above it, its tab bar too
  expect((await panel.boundingBox())!.y).toBeGreaterThanOrEqual(0);
  await keyboard(0);
  await expect.poll(bottom).toBeGreaterThan(900);
});

// SWB-112: on an iPhone with a home indicator the drawer took the 34px inset twice (the drawer and its foot), its last
// row standing 68px up. (The usage card it also named sits above the foot already: Usage.tsx places it from the foot's
// measured top, checked here too.)
test("the drawer's foot takes the home indicator's inset once", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  const lastRow = async (inset: number) => {
    await cdp.send("Emulation.setSafeAreaInsetsOverride" as never, { insets: { top: 0, bottom: inset, left: 0, right: 0 } } as never);
    await page.goto("/");
    await openDrawer(page);
    const me = (await page.locator(".side-wrap .side-foot > :last-child").boundingBox())!;
    return me.y + me.height;
  };
  const flat = await lastRow(0);
  expect(Math.round(flat - (await lastRow(34)))).toBe(34);
  await page.locator(".side-wrap .usage-m").first().click();
  const card = (await page.getByTestId("usage-card").boundingBox())!;
  const row = (await page.locator(".side-wrap .foot-row").boundingBox())!;
  expect(card.y + card.height).toBeLessThanOrEqual(row.y);
});

test("a hidden desktop sidebar never collapses the phone chat or its drawer across 699/700px", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 820 });
  await page.goto("/");
  const win = page.getByTestId("window");
  await expect(page.getByTestId("bot-kami")).toBeVisible();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+b" : "Control+Shift+b");
  await expect(win).toHaveAttribute("data-sidebar-hidden", "true");
  for (const width of [699, 375, 320]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(page.getByTestId("menu")).toBeVisible();
    await expect.poll(() => page.locator("main").evaluate(e => Math.round(e.getBoundingClientRect().width))).toBe(width);
    await page.getByTestId("menu").tap();
    const bot = page.getByTestId("bot-kami");
    await expect(bot).toBeInViewport();
    await expect(page.locator(".side-wrap .side")).toHaveCSS("opacity", "1");
    await bot.tap();
    await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("who")).toBeInViewport();
  }
  await page.setViewportSize({ width: 700, height: 820 });
  await expect(page.getByTestId("menu")).toHaveCount(0);
  await expect(win).toHaveAttribute("data-sidebar-hidden", "true");
  await expect(page.locator(".side-wrap .side")).toHaveCSS("opacity", "0");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+b" : "Control+Shift+b");
  await expect(page.locator(".side-wrap .side")).toHaveCSS("opacity", "1");
});

test("switching bots keeps the model readable and the current effort in its picker at 412px", async ({ page }) => {
  await mockOp("bots.rename", { bot: "friren", name: "프리렌 리서치 담당" });
  await page.goto("/");
  await page.getByTestId("menu").tap();
  await page.getByTestId("bot-friren").tap();
  const who = page.getByTestId("who");
  const places = who.getByTestId("places");
  await expect(places).toBeVisible();
  await expect(who.locator("button")).toHaveCount(0);
  await expect(who).toHaveAccessibleName(/프리렌 리서치 담당/);
  await expect(page.getByTestId("reasoning-label")).toHaveCount(0);
  const text = [who.locator(".head-title"), page.getByTestId("model-label")];
  for (const label of text) {
    await expect(label).toBeVisible();
    expect(await label.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.getByTestId("model-pill").tap();
  const level = page.getByTestId("reasoning-seg").getByRole("radio", { checked: true });
  await expect(level).toBeInViewport();
  expect(await level.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await places.tap();
  await expect(page.getByTestId("panel-bot-head")).toContainText("프리렌 리서치 담당");
  await page.getByTestId("panel-close-head").tap();
  await expect(who).toBeInViewport();
});
