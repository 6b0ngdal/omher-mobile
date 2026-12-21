import { expect, test, type Page } from "@playwright/test";
import { mock } from "./term-find-helpers";
import { chatFromHome } from "./phone-chat";

async function navigate(page: Page, panel = "terminal") {
  await page.evaluate(async (panel) => (await import("/src/state/store.ts" as string)).getStore().actions.openSettings(panel), panel);
  await expect(page.getByTestId("settings-page-" + panel)).toBeVisible();
}

async function start(page: Page, phone = false) {
  await page.goto("/");
  if (phone) await chatFromHome(page);
  await expect(page.getByTestId("composer")).toBeEnabled();
}

test.beforeEach(async () => mock("mock.reset"));

test.describe("phone terminal settings", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 360, height: 800 } });
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" }));
    await start(page, true);
    await navigate(page);
  });

  test("the server's local daemon cannot be switched on from the phone", async ({ page }) => {
    await expect(page.getByTestId("term-agent-cli-row")).toHaveCount(0);
    await page.getByTestId("settings-search").fill("local pty daemon");
    await expect(page.getByTestId("settings-result")).toHaveCount(0);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.getByTestId("term-agent-cli-row")).toHaveCount(0);
  });

  test("a failed save stays visible and a later font change cannot enable resume again", async ({ page }) => {
    const resume = page.getByTestId("term-program-resume");
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      localStorage.setItem("omher.term", JSON.stringify({ programResume: true, keepHistory: true }));
      Storage.prototype.setItem = function (key, value) {
        if (key === "omher.term") throw new DOMException("Full", "QuotaExceededError");
        return set.call(this, key, value);
      };
      Object.assign(window, { restoreStore: () => { Storage.prototype.setItem = set; } });
    });
    await resume.getByRole("radio", { name: "Off", exact: true }).click();
    await expect(resume.getByRole("radio", { name: "Off", exact: true })).toBeChecked();
    await page.getByTestId("term-font").fill("Mono");
    await expect(resume.getByRole("radio", { name: "Off", exact: true })).toBeChecked();
    const warning = page.getByTestId("term-save-error");
    await expect(warning).toBeInViewport();
    await navigate(page, "general");
    await navigate(page);
    await expect(warning).toBeInViewport();
    if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + "/save-failed.png" });
    await page.evaluate(() => Reflect.get(window, "restoreStore")());
    await page.getByTestId("term-save-retry").click();
    await expect(warning).toHaveCount(0);
    await expect(page.getByTestId("storage-notice")).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("omher.term")!))).toMatchObject({ programResume: false, fontFamily: "Mono" });
    await page.reload();
    await chatFromHome(page);
    await expect(page.getByTestId("composer")).toBeEnabled();
    await navigate(page);
    await expect(resume.getByRole("radio", { name: "Off", exact: true })).toBeChecked();
  });

  test("another tab's privacy choice wins when a blocked font write finally commits", async ({ page }) => {
    await page.evaluate(async () => {
      const { writeTermSettings } = await import("/src/sessions/term/settings.ts" as string);
      const old = { programResume: true, keepHistory: true };
      localStorage.setItem("omher.term", JSON.stringify(old));
      let release!: () => void;
      const gate = new Promise<void>((done) => { release = done; });
      const obtain = navigator.locks.request.bind(navigator.locks);
      Object.defineProperty(navigator.locks, "request", {
        value: async (name: string, opts: LockOptions, run: LockGrantedCallback) => { await gate; return obtain(name, opts, run); },
      });
      writeTermSettings({ fontSize: 17 });
      localStorage.setItem("omher.term", JSON.stringify({ ...old, programResume: false, keepHistory: false, historyThrough: 700 }));
      release();
    });
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.term")!))).toMatchObject({
      fontSize: 17, keepHistory: false, programResume: false, historyThrough: 700,
    });
  });
});

test("Tab visits the whole theme list once and arrows select a filtered theme", async ({ page }) => {
  await start(page);
  await navigate(page);
  const list = page.getByTestId("term-themes");
  const count = () => list.getByRole("radio").evaluateAll((buttons) => buttons.filter((b) => b.tabIndex === 0).length);
  expect(await count()).toBe(1);
  const text = page.getByTestId("term-search");
  await text.fill("solarized");
  expect(await count()).toBe(1);
  await list.locator('[role="radio"][tabindex="0"]').focus();
  await page.keyboard.press("ArrowDown");
  await expect(list.getByRole("radio").nth(1)).toBeFocused();
  await expect(list.getByRole("radio").nth(1)).toBeChecked();
  await page.keyboard.press("Home");
  await expect(list.getByRole("radio").first()).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(list.locator(":focus")).toHaveCount(0);
});

test("the native daemon switch waits for confirmation across page changes and a rejected write", async ({ page }) => {
  await start(page);
  const calls: string[] = [];
  let release!: (v: boolean) => void;
  await page.exposeFunction("simulateInvoke", (op: string) => {
    if (op.endsWith("_agent_cli_enabled")) {
      calls.push(op);
      return new Promise<boolean>((resolve) => { release = resolve; });
    }
    return null;
  });
  await page.evaluate(() => {
    Object.assign(window, { __TAURI_INTERNALS__: {
      invoke: async (op: string) => {
        const answer = await Reflect.get(window, "simulateInvoke")(op);
        if (op.startsWith("set_") && answer === false) throw new Error("Cannot write");
        return answer;
      },
    } });
  });
  await navigate(page);
  const sw = page.getByTestId("term-agent-cli");
  const on = sw.getByRole("radio", { name: "On", exact: true });
  const off = sw.getByRole("radio", { name: "Off", exact: true });
  await expect.poll(() => calls.length).toBe(1);
  await expect(on).toBeDisabled();
  release(false);
  await expect(off).toBeChecked();
  await on.click();
  await expect.poll(() => calls.length).toBe(2);
  await expect(off).toBeDisabled();
  await expect(on).not.toBeChecked();
  await navigate(page, "general");
  await navigate(page);
  await expect(on).toBeDisabled();
  expect(calls).toEqual(["get_agent_cli_enabled", "set_agent_cli_enabled"]);
  release(true);
  await expect.poll(() => calls.length).toBe(3);
  release(true);
  await expect(on).toBeChecked();
  await off.click();
  await expect.poll(() => calls.length).toBe(4);
  release(false);
  await expect(page.getByTestId("agent-cli-error")).toBeVisible();
  await expect(on).toBeChecked();
  await page.getByTestId("agent-cli-error").getByRole("button").click();
  await expect.poll(() => calls.length).toBe(5);
  release(true);
  await expect(on).toBeEnabled();
  await expect(page.getByTestId("agent-cli-error")).toHaveCount(0);
});
