import { expect, test } from "@playwright/test";
import { feed, mock, newTerminal, platformIsMac, typed } from "./term-find-helpers";

for (const platform of ["Win32", "MacIntel"] as const) {
  test(`a terminal program that enabled modern key encoding still receives Ctrl+period (${platform})`, async ({ page }) => {
    await mock("mock.reset");
    await page.addInitScript((platform) => {
      Object.defineProperty(navigator, "platform", { value: platform });
      localStorage.setItem("omher.term", JSON.stringify({ kittyKeys: true }));
      Object.assign(window, { __omherPickFolder: "/home/you/code/web-app", __omherMockAgents: ["claude"] });
    }, platform);
    await page.goto("/");
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    expect(await platformIsMac(page)).toBe(platform === "MacIntel");
    const id = await newTerminal(page);
    await feed(page, "\x1b[>1u");
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("Control+,");
    await expect.poll(() => typed(page)).toBe("\x1b[44;5u");
    await page.keyboard.press("Control+.");
    const wire = "\x1b[44;5u\x1b[46;5u";
    await expect.poll(() => typed(page), { timeout: 1800 }).toBe(wire);
    const panel = page.getByTestId("session-details");
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("details-panel")).toHaveCount(0);
    if (platform === "MacIntel") {
      await page.keyboard.press("Meta+.");
      await expect(panel).toHaveAttribute("data-session", id);
      await expect(panel).toBeVisible();
      await page.keyboard.press("Meta+.");
      await expect(panel).toHaveCount(0);
      expect(await typed(page)).toBe(wire);
    }
  });
}
