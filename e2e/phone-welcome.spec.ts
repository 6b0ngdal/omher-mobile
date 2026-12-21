// First visit to the phone page after a normal install: a short connection summary with the server's bots, one button
// into the app (adding an icon stays a choice, e2e/phone-install-help.spec.ts), and nothing on later visits. People who already used omher on this browser, links that open a bot or a
// notification, and desktop widths skip it. `__OMHER_RELAY__` marks the relay page (`phonePage()`); the bridge stays
// the e2e mock, so the summary lists the mock's profiles.
import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import { motionDone, popupReady } from "./motion";

const SHOTS = process.env.OMHER_SHOTS || "";
const shot = (page: Page, name: string) => SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : Promise.resolve();
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

test.use({ storageState: { cookies: [], origins: [] }, locale: "ko-KR" });

test.beforeEach(async () => {
  await mock("mock.reset");
});

async function relayPage(page: Page, path = "/"): Promise<void> {
  await page.addInitScript(() => {
    Object.assign(window, { __OMHER_RELAY__: "ws://127.0.0.1:1/relay" });
  });
  await page.goto(path);
}

test.describe("phone page", () => {
  test.use(PHONE);

  test("first visit shows the connection summary once, then opens the app", async ({ page }) => {
    await relayPage(page);
    const welcome = page.getByTestId("phone-welcome");
    await expect(welcome).toBeVisible();
    await expect(welcome.getByRole("status")).toHaveText("서버 연결됨");
    await expect(welcome.locator(".hm-profile").first()).toBeVisible();
    const open = page.getByTestId("phone-open");
    const box = await open.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await shot(page, "welcome-ko-390");
    await welcome.locator("summary").tap();
    await expect(welcome.locator("details")).toHaveAttribute("open", "");
    // the press leaves nothing selected or tinted once the finger is up
    expect(await page.evaluate(() => String(getSelection() ?? ""))).toBe("");
    await expect(welcome.locator("summary")).toHaveCSS("-webkit-tap-highlight-color", "rgba(0, 0, 0, 0)");
    await motionDone(page);
    await shot(page, "welcome-ko-390-details");
    await open.tap();
    await expect(welcome).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("omher.onboarded"))).toBe("1");
    await page.reload();
    await expect(page.getByTestId("home-jump-board")).toBeVisible();
    await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
    await shot(page, "home-ko-390-revisit");
  });

  test("a server with no bots still says it is connected and lets the person in", async ({ page }) => {
    await mock("mock.noBots");
    await relayPage(page);
    const welcome = page.getByTestId("phone-welcome");
    await expect(welcome.getByRole("status")).toHaveText("연결됨 · 봇 없음");
    await expect(welcome.locator(".hm-profile")).toHaveCount(0);
    await shot(page, "welcome-ko-390-nobots");
    await page.getByTestId("phone-open").tap();
    await expect(welcome).toHaveCount(0);
    // the hint names what a phone shows: the ☰ menu at the top left, then + inside it
    await expect(page.getByTestId("home-nobots")).toHaveText("Hermes에 아직 봇이 없어요. 왼쪽 위 ☰ 메뉴를 열고 +를 눌러 연결하세요.");
    await shot(page, "home-ko-390-nobots");
    const menu = page.getByTestId("menu");
    const menuBox = await menu.boundingBox();
    expect(menuBox?.x ?? 999).toBeLessThan(60);
    await menu.tap();
    const add = page.getByTestId("bot-add");
    await expect(add).toBeVisible();
    await add.tap();
    await expect(add).toHaveAttribute("aria-expanded", "true");
    const sheet = page.getByTestId("addbot");
    await expect(sheet).toBeVisible();
    await popupReady(sheet);
    await motionDone(page);
    await shot(page, "home-ko-390-nobots-add");
  });

  test.describe("in English at 320px", () => {
    test.use({ locale: "en-US", viewport: { width: 320, height: 568 } });
    test("the summary fits", async ({ page }) => {
      await relayPage(page);
      const welcome = page.getByTestId("phone-welcome");
      await expect(welcome.getByRole("status")).toHaveText(/connected/i);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await shot(page, "welcome-en-320");
    });
  });

  test("a returning browser skips the summary", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("omher.roster", JSON.stringify(["kami"])));
    await relayPage(page);
    await expect(page.getByTestId("home-jump-board")).toBeVisible();
    await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
  });

  test("a link that opens a page skips the summary", async ({ page }) => {
    await relayPage(page, "/?omherPage=settings");
    await expect(page.locator(".window")).toBeVisible();
    await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
  });
});

test("desktop width never shows the phone summary", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await relayPage(page);
  await expect(page.locator(".window")).toBeVisible();
  await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
});
