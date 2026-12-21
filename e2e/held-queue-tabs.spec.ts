import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import { delivered, installGate, release } from "./queue-helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const text = "/review 대기 중인 변경";
const held = (page: Page) => page.locator('[data-testid="bubble-user"][data-held]', { hasText: text });
const saved = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("omher.heldQueue")!).kami);

test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await mock("mock.manual", { bot: "kami" });
  await page.goto("/");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  for (const value of ["First turn", text]) {
    await page.getByTestId("composer").fill(value);
    await page.getByTestId("send").click();
    await expect(page.getByTestId("stop")).toBeVisible();
  }
  await expect(held(page)).toBeVisible();
  expect(await saved(page)).toEqual([expect.objectContaining({ text, target: expect.any(String) })]);
});

for (const mode of ["original reload", "copy", "copy reloaded before bots.list returns", "copy cannot save before reload"] as const) {
  test(`only the original tab submits its waiting message on turn.end (${mode})`, async ({ page }) => {
    let copy: Page | undefined;
    if (mode === "original reload") {
      await page.reload();
    } else {
      const popup = page.waitForEvent("popup");
      await page.evaluate(() => { window.open("about:blank"); });
      copy = await popup;
      const [{ target, ...recovery }] = await saved(copy);
      expect(target).toEqual(expect.any(String));
      expect(recovery.text).toBe(text);
      // The original may update afterId as its first turn reaches the transcript.
      expect(await saved(page)).toMatchObject([{ text, target }]);
      if (mode === "copy") {
        await copy.goto("/");
      } else {
        const writeFailed = mode === "copy cannot save before reload";
        if (writeFailed) await copy.addInitScript(() => {
          if ((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)?.type === "reload") return;
          const original = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (this === sessionStorage && key === "omher.heldQueue") throw new DOMException("full", "QuotaExceededError");
            original.call(this, key, value);
          };
        });
        await installGate(copy, "bots.list");
        await copy.goto("/");
        await copy.waitForFunction(() => !!window.queueGate.release);
        if (!writeFailed) expect(await saved(copy)).toEqual([recovery]);
        expect(await saved(page)).toMatchObject([{ text, target }]);
        await copy.reload();
        await copy.waitForFunction(() => !!window.queueGate.release);
        await release(copy);
      }
      await expect(held(copy)).toBeVisible();
    }
    await expect(held(page)).toBeVisible();
    expect(await delivered()).toEqual([["kami", "First turn"]]);
    await mock("mock.endTurn", { bot: "kami", answer: "First answer" });
    await expect(held(page)).toHaveCount(0);
    if (copy) await expect(copy.getByTestId("timeline").getByText("First answer", { exact: true })).toBeVisible();
    await expect.poll(delivered).toEqual([["kami", "First turn"], ["kami", text]]);
    const { calls } = await mock<{ calls: { op: string; params: { text: string } }[] }>("mock.calls");
    expect(calls.filter(c => c.op === "chat.send").map(c => c.params.text)).toEqual(["First turn", text]);
    if (copy) await expect(held(copy).getByTestId("bubble-target-changed")).toBeVisible();
  });
}
