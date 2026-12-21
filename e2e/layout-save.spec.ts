import { expect, test } from "@playwright/test";
import { mock } from "./mock-call";

test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await page.getByTestId("nav-settings").click();
  await expect(page.getByTestId("appearance")).toBeVisible();
});

test("a palette is one tab stop with arrow navigation and the hidden preview has no active link", async ({ page }) => {
  const options = page.getByTestId("palette").getByRole("radio");
  const count = await options.count();
  expect(count).toBeGreaterThan(2);
  const tabbable = () => options.evaluateAll((els) => els.filter((el) => (el as HTMLElement).tabIndex >= 0).length);
  expect(await tabbable()).toBe(1);
  await options.first().click();
  await page.keyboard.press("ArrowLeft");
  await expect(options.last()).toBeFocused();
  await expect(options.last()).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowDown");
  await expect(options.first()).toBeFocused();
  await expect(options.first()).toHaveAttribute("aria-checked", "true");
  expect(await tabbable()).toBe(1);
  const preview = page.getByTestId("appearance-preview");
  await expect(preview.locator("a[href]")).toHaveCount(0);
});

test("layout controls wait for a slow save and recover after rejection", async ({ page }) => {
  // The host is installed after startup, only for the pending layout save.
  await page.evaluate(() => {
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: (cmd: string, args: { expected: { config: unknown }; config: unknown }) => {
          if (cmd !== "layout_write") throw new Error("Unexpected host call: " + cmd);
          if (!args.expected.config || !args.config || args.expected.config === args.config) throw new Error("Missing layout precondition");
          return new Promise((_, reject) => {
            Object.assign(window, { failSave: () => reject(new Error("storage full")) });
          });
        },
      },
    });
  });
  const a = page.getByTestId("layout-ops-bar");
  const b = page.getByTestId("layout-sidebar-compact");
  const prior = await a.getAttribute("aria-checked");
  await a.click();
  await expect.poll(() => page.evaluate(() => "failSave" in window)).toBe(true);
  await expect(a).toBeDisabled();
  await expect(b).toBeDisabled();
  await expect(page.getByTestId("layout-view-seg").getByRole("radio").first()).toBeDisabled();
  await page.evaluate(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    (window as unknown as { failSave(): void }).failSave();
  });
  await expect(page.getByText(/storage full/).first()).toBeVisible();
  await expect(a).toHaveAttribute("aria-checked", prior!);
  await expect(b).toBeEnabled();
  await a.click();
  await expect(a).toHaveAttribute("aria-checked", prior === "true" ? "false" : "true");
  await expect(page.getByText(/storage full/)).toHaveCount(0);
});
