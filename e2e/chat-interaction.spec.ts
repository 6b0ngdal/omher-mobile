import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import { motionDone } from "./motion";
import { openApp } from "./term-find-helpers";
import type { SessionsStore } from "../src/sessions/sessions";

const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const shot = async (page: Page, name: string) => {
  if (process.env.OMHER_SHOTS) {
    await page.screenshot({ path: `${process.env.OMHER_SHOTS}/chat-${name}.png`, animations: "disabled" });
  }
};

test.beforeEach(async () => {
  await mock("mock.reset");
});

async function terminalChat(page: Page) {
  await openApp(page, { term: { gpu: "off" } });
  await page.evaluate(() => {
    const { __omherSessions } = window as Window & { __omherSessions: SessionsStore };
    __omherSessions.startTerminal("claude", "/home/you/code/web-app");
  });
  const terminal = page.getByTestId("terminal");
  await expect(terminal).toBeVisible();
  await expect(terminal.locator(".xterm-rows")).toContainText("(mock)");
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("bubble-user").first()).toContainText("login page redirects");
  await page.setViewportSize(mobile.viewport);
  await expect(page.locator(".window.narrow")).toBeVisible();
  return chat.getByTestId("composer");
}

test("a background bot stream does not postpone a terminal file lookup", async ({ page }) => {
  await page.clock.install();
  const box = await terminalChat(page);
  await page.clock.pauseAt(new Date(Date.now() + 10_000));
  await mock("mock.emit", { events: [{ event: "turn.start", bot: "kami" }] });
  await box.fill("Check @app");
  for (let i = 0; i < 6; i++) {
    await mock("mock.emit", { events: [{ event: "delta", bot: "kami", text: `part ${i} ` }] });
    await page.clock.runFor(60);
  }
  await expect(page.getByTestId("composer-mention-app.ts")).toBeVisible();
  const { calls } = await mock<{ calls: { op: string; params: { query?: string; cwd?: string } }[] }>("mock.calls");
  const lookups = calls.filter(c => c.op === "files.search" && c.params.query === "app");
  expect(lookups.map(c => c.params.cwd)).toEqual(["/home/you/code/web-app"]);
  await box.press("Tab");
  await expect(box).toHaveValue("Check @src/app.ts ");
});

test("in terminal chat plain arrows move within wrapped drafts and selections before recall", async ({ page }) => {
  const box = await terminalChat(page);
  const draft = "한글 and emoji ☕ ".repeat(18);
  await box.fill(draft);
  await box.press("ArrowUp");
  await shot(page, "wrapped");
  await expect(box).toHaveValue(draft);
  expect(await box.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBeLessThan(draft.length);
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 3));
  await box.press("ArrowUp");
  await expect(box).toHaveValue(draft);
  await box.fill("one\ntwo");
  await box.press("ArrowUp");
  await expect(box).toHaveValue("one\ntwo");
  await box.dispatchEvent("keydown", { key: "ArrowUp", isComposing: true });
  await expect(box).toHaveValue("one\ntwo");
  await box.press("ArrowUp");
  await expect(box).toHaveValue(/login page redirects/);
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1));
  await box.press("ArrowDown");
  await expect(box).toHaveValue(/login page redirects/);
  expect(await box.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBeGreaterThan(1);
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await box.press("ArrowDown");
  await expect(box).toHaveValue("one\ntwo");
  await box.fill(draft);
  await box.press("Alt+ArrowUp");
  await expect(box).toHaveValue(/login page redirects/);
  await box.press("Alt+ArrowDown");
  await expect(box).toHaveValue(draft);
});

async function phoneChat(page: Page, bot: string) {
  await page.goto("/");
  await page.getByTestId("menu").tap();
  await page.getByTestId(`bot-${bot}`).tap();
  await expect(page.getByTestId("composer")).toBeEnabled();
  await motionDone(page);
}

test.describe("phone chat controls", () => {
  test.use(mobile);

  test("a changed file query immediately retires the previous keyboard choice", async ({ page }) => {
    await page.clock.install();
    await phoneChat(page, "friren");
    const box = page.getByTestId("composer");
    await box.fill("Check @app");
    await expect(page.getByTestId("composer-mention-app.ts")).toBeVisible();
    await page.clock.pauseAt(new Date(Date.now() + 10_000));
    await box.fill("Check @read");
    await box.press("Enter");
    await expect(box).toHaveValue("Check @read\n");
    await page.clock.runFor(200);
    await expect(page.getByTestId("composer-file-mention")).toHaveCount(0);
    await box.fill("Check @read");
    await page.clock.runFor(200);
    await expect(page.getByTestId("composer-mention-README.md")).toBeVisible();
    await box.press("Enter");
    await expect(box).toHaveValue("Check @README.md ");
  });

  test("clipboard denial and a missing API each leave a manual copy path, then retry works", async ({ page }) => {
    await phoneChat(page, "default");
    const copy = page.getByTestId("bubble-bot").filter({ hasText: "Here they are." }).getByTestId("copy-answer");
    for (const disabled of [false, true]) {
      await page.evaluate(missing => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: missing ? undefined : { writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); } },
        });
      }, disabled);
      await copy.tap();
      const manual = page.getByRole("alertdialog", { name: /could not copy/i });
      await expect(manual).toBeVisible();
      const raw = manual.getByRole("textbox");
      await expect(raw).toHaveValue("Here they are.");
      await expect(raw).toBeFocused();
      expect(await raw.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe("Here they are.");
      if (disabled) await page.goBack();
      else {
        await shot(page, "copy-denied");
        await manual.getByRole("button", { name: "Close" }).tap();
      }
      await expect(manual).toHaveCount(0);
    }
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } });
    });
    await copy.tap();
    await expect(copy).toHaveAccessibleName("Copied");
  });

  test("file download is visible before a tap and stays usable after a failed read", async ({ page }) => {
    await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" }));
    await phoneChat(page, "default");
    const card = page.getByTestId("bubble-bot").filter({ hasText: "Here they are." }).getByTestId("media-file");
    const download = card.getByTestId("media-download");
    await expect(download).toBeVisible();
    await shot(page, "download");
    const visibleAction = async () => {
      const area = await download.evaluate(el => {
        let opacity = 1;
        for (let n: Element | null = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
        const { width, height } = el.getBoundingClientRect();
        return { opacity, width, height };
      });
      expect(area.opacity).toBe(1);
      expect(Math.min(area.width, area.height)).toBeGreaterThanOrEqual(44);
    };
    await visibleAction();
    await mock("mock.mediaFail", { n: 1 });
    await download.tap();
    await expect(download).toHaveText("Couldn't load file");
    await shot(page, "download-failed");
    await visibleAction();
    const saved = page.waitForEvent("download");
    await download.tap();
    expect((await saved).suggestedFilename()).toBe("report.zip");
  });

  test("Plugins stays in the viewport, supports keyboard and Back, and inserts into the draft", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await phoneChat(page, "friren");
    const box = page.getByTestId("composer");
    const plugin = page.getByTestId("attach-plugins");
    const first = page.getByTestId("attach-plugin").first();
    await box.fill("a cover");
    await page.getByTestId("attach").tap();
    await plugin.tap();
    await expect(first).toHaveText(/Fal/);
    await expect(page.getByRole("menu", { name: "Plugins" })).toHaveCount(1);
    await shot(page, "plugins");
    await expect(first).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("attach-manage")).toBeInViewport({ ratio: 1 });
    await page.goBack();
    await expect(plugin).toBeFocused();
    await plugin.press("ArrowRight");
    await expect(first).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(plugin).toBeFocused();
    await page.setViewportSize(mobile.viewport);
    await plugin.tap();
    await page.getByRole("menuitem", { name: "Back" }).tap();
    await plugin.tap();
    await first.tap();
    await expect(box).toHaveValue("Use Fal: a cover");
    await expect(box).toBeFocused();
  });

  test("attachment actions stay reachable above a tall Korean draft in landscape", async ({ page }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
    await phoneChat(page, "friren");
    const box = page.getByTestId("composer");
    const draft = "긴 초안에는 줄이 많아요.\n".repeat(12);
    await box.fill(draft);
    await page.getByTestId("attach").tap();
    const files = page.getByTestId("attach-files");
    await expect(files).toBeVisible();
    await shot(page, "files-landscape-ko");
    await expect.soft(files).toBeInViewport({ ratio: 1 });
    await page.getByTestId("attach-plugins").tap();
    const back = page.getByRole("menuitem", { name: "뒤로" });
    await expect(back).toBeVisible();
    await shot(page, "plugins-landscape-ko");
    await expect(back).toBeInViewport({ ratio: 1 });
    await back.tap();
    await files.tap({ trial: true });
    await page.keyboard.press("Escape");
    await expect(box).toHaveValue(draft);
  });

  test("image dialog traps keyboard focus, has a close button and returns focus", async ({ page }) => {
    await phoneChat(page, "default");
    const image = page.getByTestId("timeline").getByTestId("media-image").first();
    await image.press("Enter");
    const dialog = page.getByTestId("lightbox");
    await expect(dialog).toBeVisible();
    await shot(page, "image");
    const close = dialog.getByRole("button", { name: "Close" });
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(image).toBeFocused();
    await image.tap();
    await close.tap();
    await expect(dialog).toHaveCount(0);
  });

  test("a zoomed picture can be dragged to either edge without closing or scrolling chat", async ({ page, browserName }) => {
    await phoneChat(page, "default");
    await page.getByTestId("timeline").getByTestId("media-image").first().tap();
    const photo = page.getByTestId("lightbox").locator("img");
    const rect = () => photo.evaluate(el => el.getBoundingClientRect().toJSON());
    const initial = await rect();
    const scrollTop = () => page.getByTestId("timeline").evaluate(el => el.scrollTop);
    const scroll = await scrollTop();
    await photo.dblclick();
    await motionDone(page);
    const before = await rect();
    expect(before.width).toBeGreaterThan(mobile.viewport.width);
    const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
    const drag = async (x: number, to: number) => {
      if (cdp) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: 420 }] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: to, y: 420 }] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        const touches = (clientX: number) => [{ identifier: 1, clientX, clientY: 420 }];
        await photo.dispatchEvent("touchstart", { touches: touches(x) });
        await photo.dispatchEvent("touchmove", { touches: touches(to) });
        await photo.dispatchEvent("touchend", { touches: [] });
      }
      await motionDone(page);
    };
    await drag(10, 370);
    await shot(page, "image-left");
    expect(Math.abs((await rect()).left)).toBeLessThan(1);
    await drag(366, 16);
    await drag(366, 16);
    expect(Math.abs((await rect()).right - mobile.viewport.width)).toBeLessThan(1);
    await photo.dblclick();
    await motionDone(page);
    const reset = await rect();
    expect(reset.width).toBeLessThanOrEqual(mobile.viewport.width);
    expect(reset).toEqual(initial);
    expect(await scrollTop()).toBe(scroll);
    await expect(page.getByTestId("window")).not.toHaveClass(/drawer-open/);
  });
});

test("desktop mouse keeps the image clear and keyboard focus returns to its opener", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("bot-default").click();
  const tile = page.getByTestId("timeline").getByTestId("media-image").first();
  await tile.click();
  const dialog = page.getByTestId("lightbox");
  await expect(dialog.locator("img")).toBeVisible();
  await motionDone(page);
  await shot(page, "image-desktop");
  await dialog.locator("img").click();
  await expect(dialog).toHaveCount(0);
  await tile.press("Enter");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tile).toBeFocused();
});
