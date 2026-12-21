// A touch screen (pointer: coarse): a held finger never selects the app's chrome (a row, a button, a header) or opens
// the system's copy callout on it, while what is read (a message, code, a field) still selects; and a model menu opens
// without its search taking the focus, so no keyboard rises over the list. A mouse keeps both as they are.
import { expect, test, type Page } from "@playwright/test";
import { motionDone } from "./motion";
import { mock, openApp } from "./term-find-helpers";

const select = (page: Page, sel: string) =>
  page.locator(sel).first().evaluate((e) => {
    const cs = getComputedStyle(e) as CSSStyleDeclaration & { webkitTouchCallout?: string };
    // the callout is iOS Safari's: a browser without it (Chromium) shows none to open
    const callout = CSS.supports("-webkit-touch-callout", "none") ? (cs.webkitTouchCallout ?? "default") : "none";
    return [cs.userSelect || cs.webkitUserSelect, callout];
  });

test.beforeEach(async () => {
  await mock("mock.reset");
});

async function chat(page: Page) {
  await openApp(page, { theme: "dark" });
  if (await page.locator(".window.narrow").count()) {
    await page.getByTestId("menu").tap();
    await page.getByTestId("bot-kami").tap();
  } else {
    await page.getByTestId("bot-kami").click();
  }
  await expect(page.getByTestId("bubble-bot").first()).toBeVisible();
  await motionDone(page);
}

test.describe("on a touch screen", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

  test("a held finger selects what is read, never the chrome", async ({ page }) => {
    await chat(page);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    expect(await select(page, "[data-testid=model-pill]")).toEqual(["none", "none"]);
    expect(await select(page, ".head")).toEqual(["none", "none"]);
    expect((await select(page, ".msg .b"))[0]).toBe("text");
    expect((await select(page, "[data-testid=composer]"))[0]).toBe("text");
    await page.getByTestId("menu").tap();
    await motionDone(page);
    expect(await select(page, "[data-testid=bot-friren]")).toEqual(["none", "none"]);
  });

  test("the model menu opens with the keyboard down", async ({ page }) => {
    await chat(page);
    const probe = await page.evaluateHandle(() => {
      const editable = (el: Element | null) =>
        el instanceof HTMLElement && (el.isContentEditable || el.matches("input, textarea, [role=textbox]"));
      const height = () => window.visualViewport!.height;
      const state = { focused: editable(document.activeElement), minHeight: height() };
      document.addEventListener("focusin", () => { state.focused ||= editable(document.activeElement); });
      window.visualViewport!.addEventListener("resize", () => { state.minHeight = Math.min(state.minHeight, height()); });
      return state;
    });
    const before = await probe.evaluate(state => state.minHeight);
    await page.getByTestId("model-pill").tap();
    const search = page.getByTestId("model-pop").getByRole("searchbox");
    await expect(search).toBeVisible();
    await motionDone(page);
    await expect(search).not.toBeFocused();
    expect(await probe.jsonValue()).toEqual({ focused: false, minHeight: before });
    await page.getByTestId("model-pop").locator("label", { has: page.getByRole("searchbox") }).tap();
    await expect(search).toBeFocused();
    expect(await probe.evaluate(state => state.focused)).toBe(true);
  });
});

test.describe("with a mouse", () => {
  test.use({ viewport: { width: 1280, height: 820 } });
  test("the model menu's search takes the focus, as it always has", async ({ page }) => {
    await chat(page);
    await page.getByTestId("model-pill").click();
    await expect(page.getByTestId("model-pop")).toBeVisible();
    await expect(page.locator("[data-testid=model-pop] input[type=search]")).toBeFocused();
  });
});
