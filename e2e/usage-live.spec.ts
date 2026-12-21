// The usage meters with a server's live reads (BOUNDARY rule 89): Claude's percentages from its own login and
// Antigravity's buckets, on the desktop's foot and in the phone's drawer. The mock bridge plays the server's answers
// (fixtures "claudeLive" and "live"); nothing here reads a token or the network.
import { expect, test, type Page } from "@playwright/test";
import { broken, mockOp } from "./narrow-check";

async function open(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("usage")).toBeVisible();
}

test.beforeEach(async () => {
  await mockOp("mock.reset");
});

test("desktop: Claude's live weekly % shows beside a model's own week, and the ring follows the account's", async ({ page }) => {
  await mockOp("mock.usage", { fixture: "claudeLive" });
  await open(page);
  const mark = page.getByTestId("usage-claude");
  await expect(mark).toHaveAttribute("aria-label", "Claude Code usage: 54%");
  await expect(mark.getByTestId("usage-fill")).toHaveClass(/lv-gray/);
  await mark.hover();
  const rows = page.getByTestId("usage-card").getByTestId("usage-window");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveText(/^Weekly limit\s*54% used\s*Resets in 4d 0?\dh$/);
  await expect(rows.nth(1)).toHaveText(/^Weekly Fable limit\s*72% used/);
});

test("desktop: the live login, Antigravity's named buckets and why its numbers are the last good ones", async ({ page }) => {
  await mockOp("mock.usage", { fixture: "live" });
  await open(page);
  await page.getByTestId("usage-claude").hover();
  let card = page.getByTestId("usage-card");
  await expect(card.locator(".uc-head")).toContainText("Max");
  await expect(card.locator(".uc-acct")).toHaveText("owner@example.com");
  await expect(card.getByTestId("usage-problem")).toHaveCount(0);
  await expect(card.getByTestId("usage-window").nth(0)).toHaveText(/^5-hour limit\s*12% used\s*Resets in 1h 4[67]m$/);
  const agy = page.getByTestId("usage-agy");
  await expect(agy).toHaveAttribute("aria-label", "Antigravity usage: 85%");
  await agy.hover();
  card = page.getByTestId("usage-card");
  await expect(card.locator(".uc-acct")).toHaveText("agy@example.com");
  await expect(card.getByTestId("usage-problem")).toHaveText("Sign-in needs attention — showing last reading");
  await expect(card.locator(".uc-label")).toHaveText(["5-hour limit", "Weekly limit", "Other models · 5h", "Other models · Weekly"]);
  await expect(card.getByTestId("usage-window").nth(2)).toContainText("0% used");
});

test.describe("phone", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

  test("the drawer's Claude mark shows the live % and its card fits 412px with the login and the windows", async ({ page }) => {
    await mockOp("mock.usage", { fixture: "live" });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.waitForTimeout(300);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    const mark = page.getByTestId("usage-claude");
    await expect(mark).toBeVisible();
    await expect(mark).toHaveAttribute("aria-label", "Claude Code usage: 54%");
    const side = (await page.getByTestId("side-wrap").boundingBox())!;
    const mb = (await mark.boundingBox())!;
    expect(mb.x).toBeGreaterThanOrEqual(side.x);
    expect(mb.x + mb.width).toBeLessThanOrEqual(side.x + side.width + 1);
    expect(mb.y + mb.height).toBeLessThanOrEqual(915);
    await mark.click();
    const card = page.getByTestId("usage-card");
    await expect(card).toContainText("54% used");
    await expect(card.locator(".uc-acct")).toHaveText("owner@example.com");
    const cb = (await card.boundingBox())!;
    expect(cb.x).toBeGreaterThanOrEqual(0);
    expect(cb.x + cb.width).toBeLessThanOrEqual(412);
    expect(await broken(page)).toEqual([]);
    // Antigravity's card says why its numbers are the last good ones, inside the screen too (the scrim closes a card)
    await page.locator(".usage-pop-backdrop").click({ position: { x: 5, y: 5 } });
    await expect(card).toHaveCount(0);
    const agy = page.getByTestId("usage-agy");
    await agy.focus();
    await expect(card).toHaveCount(0);
    await agy.click();
    const agyCard = page.getByTestId("usage-card");
    await expect(agyCard.getByTestId("usage-problem")).toBeVisible();
    const ab = (await agyCard.boundingBox())!;
    expect(ab.x + ab.width).toBeLessThanOrEqual(412);
    expect(await broken(page)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(agyCard).toHaveCount(0);
    await expect(agy).toBeFocused();
    await expect(page.getByTestId("side-wrap")).toBeInViewport();
    await mark.tap();
    await expect(card).toContainText("54% used");
  });
});
