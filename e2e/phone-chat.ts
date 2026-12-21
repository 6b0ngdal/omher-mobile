import { expect, type Page } from "@playwright/test";

/** A narrow relay launch lands on Home, even after a reload. */
export async function chatFromHome(page: Page, bot = "kami") {
  await expect(page.getByTestId("home-summary")).toBeVisible();
  await page.locator(`[data-testid="home-bot-row"][data-bot="${bot}"]`).click();
  await expect(page.getByTestId("bot-" + bot)).toHaveAttribute("aria-current", "true");
}