import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function waiting(page: Page, sameLabel = false) {
  await mock("mock.reset");
  for (const [peer, name] of [["east", "Seoul"], ["west", "Busan"]]) {
    await mock("peers.attach", {
      peer, label: sameLabel ? "Build" : name, host: peer + ".example",
      url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
    });
  }
  await page.addInitScript(() => localStorage.setItem("omher.roster", JSON.stringify(["kami", "east:mini", "west:mini"])));
  await page.goto("/");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  await page.getByTestId("menu").tap();
  const first = await mock<{ request_id: string }>("mock.ask", { bot: "east:mini", kind: "approval" });
  await mock("mock.ask", { bot: "west:mini", kind: "approval" });
  await page.getByTestId("needs-strip").tap();
  await expect(page.getByTestId("needs-item")).toHaveCount(2);
  return first.request_id;
}

test("same-named approvals identify both computers before opening a card", async ({ page }) => {
  await waiting(page);
  const items = page.getByTestId("needs-item");
  await expect(items).toContainText(["Seoul", "Busan"]);
  await expect(page.getByTestId("needs-line")).toContainText("Busan");
  await items.filter({ hasText: "Busan" }).tap();
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /west\.example/);
  await expect(page.getByTestId("card-approval")).toBeVisible();
});

test("matching SSH labels still distinguish the computers at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await waiting(page, true);
  const names = page.getByTestId("needs-item").locator(".needs-b");
  await expect(names).toContainText(["east", "west"]);
  for (const name of await names.all()) expect(await name.evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
});

test("an approval moving under a finger never opens the wrong computer", async ({ page }) => {
  const request = await waiting(page);
  const items = page.getByTestId("needs-item");
  const box = (await items.nth(1).boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  });
  await mock("mock.emit", { events: [{
    event: "approval.request", bot: "east:mini", request_id: request, title: "Run this command?",
    command: "git status", choices: ["once", "deny"],
  }] });
  await expect(items.nth(1)).toContainText("git status");
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (await page.getByTestId("needs-list").isVisible()) await items.first().tap();
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /west\.example/);
  const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "approval.respond")).toEqual([]);
});
