// A phone reads a chat at 14px on a 22px line (one Text size step above the desktop's 13px, DESIGN.md layer 1, since
// 2026-12-06), and an answer is written on the page (the bubble style "open"), as a reading app does. The desktop
// keeps its 13px. A bot's name never lies under its face.
import { expect, test, type Page } from "@playwright/test";
import { mockOp } from "./narrow-check";

async function thread(page: Page, look?: { text?: "medium" | "large"; bubbles?: "open" | "soft" | "solid" }) {
  await mockOp("mock.threads", { bot: "kami", threads: [{ title: "점검", ago: 60, messages: [["user", "서버 상태 점검해 줘"], ["assistant", "서버는 정상입니다. 디스크 사용량은 62%이고 메모리는 여유가 있습니다."]] }] });
  await page.addInitScript((val) => {
    localStorage.removeItem("omher.look");
    if (val) localStorage.setItem("omher.look", JSON.stringify(val));
  }, look ?? null);
  await page.goto("/");
  await page.waitForTimeout(700);
  if (await page.locator(".window.narrow").count()) {
    await page.getByTestId("menu").click();
    await page.waitForTimeout(400);
  }
  await page.locator('[data-testid^="thread-row-"]').first().click();
  await expect(page.locator(".msg.a .b").first()).toBeVisible();
  await page.waitForTimeout(300);
}
const answer = (page: Page) =>
  page.locator(".msg.a .b").first().evaluate((e) => {
    const cs = getComputedStyle(e);
    return { size: cs.fontSize, line: cs.lineHeight, fill: cs.backgroundColor, bubbles: e.closest("[data-bubbles]")?.getAttribute("data-bubbles") };
  });

test.describe("on a phone", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  test.afterEach(() => mockOp("mock.reset"));

  test("an answer reads at 14px on a 22px line, and open bubbles draw on the page", async ({ page }) => {
    await thread(page);
    const soft = await answer(page);
    expect([soft.size, soft.line, soft.bubbles]).toEqual(["14px", "22px", "soft"]);
    await thread(page, { bubbles: "open" });
    expect(await answer(page)).toEqual({ size: "14px", line: "22px", fill: "rgba(0, 0, 0, 0)", bubbles: "open" });
  });

  test("the text size setting steps up from 14px: large is 16px", async ({ page }) => {
    await thread(page, { text: "large" });
    expect((await answer(page)).size).toBe("16px");
  });

  test("the bot's name starts after its face", async ({ page }) => {
    await thread(page);
    const [face, name] = await Promise.all([
      page.locator(".msg.a.face > .msg-face").first().evaluate((e) => {
        const r = [e, ...e.querySelectorAll("*")].map((n) => n.getBoundingClientRect().right);
        return Math.max(...r);
      }),
      page.getByTestId("msg-author").first().evaluate((e) => e.getBoundingClientRect().left),
    ]);
    expect(name).toBeGreaterThanOrEqual(face);
  });
});

test.describe("on the desktop", () => {
  test.use({ viewport: { width: 1280, height: 820 } });
  test.afterEach(() => mockOp("mock.reset"));
  test("an answer keeps the desktop's 13px and upstream 1.2.8 default bubbles", async ({ page }) => {
    await thread(page);
    const a = await answer(page);
    expect([a.size, a.bubbles]).toEqual(["13px", "soft"]);
  });
});
