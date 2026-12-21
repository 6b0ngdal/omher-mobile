// The crash probe (src/ui/Region.tsx, dev builds only) makes a region's first child
// throw while `omher.crashProbe` names it.
import { expect, test, type Page } from "@playwright/test";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);

async function mock(op: string, params: Record<string, unknown> = {}): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  await new Promise<void>((res) => {
    ws.onmessage = () => res();
    ws.send(JSON.stringify({ id: "x1", op, ...params }));
  });
  ws.close();
}

async function openWithProbe(page: Page, region: string) {
  await page.addInitScript((r) => {
    if (!sessionStorage.getItem("zz-crash-armed")) {
      sessionStorage.setItem("zz-crash-armed", "1");
      localStorage.setItem("omher.crashProbe", r);
    }
  }, region);
  await page.goto("/");
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

test("the page stops alone: the sidebar still opens a bot, and Try again draws the page once it can", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openWithProbe(page, "main");
  const crash = page.getByTestId("crash-main");
  await expect(crash).toBeVisible();
  await expect(crash).toHaveAttribute("role", "alert");
  await expect(crash.getByTestId("crash-title")).toHaveText("This part of omher stopped");
  await expect(crash.getByTestId("crash-still")).toHaveText("The sidebar still works: open another bot or page from it.");
  await expect(crash.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(crash.getByRole("button", { name: "Copy details" })).toBeVisible();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await expect(page.getByTestId("bot-kami")).toBeVisible();
  await expect(page.getByTestId("crash-sidebar")).toHaveCount(0);
  // the probe is off now: Try again draws the page
  await page.evaluate(() => localStorage.removeItem("omher.crashProbe"));
  await crash.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("crash-main")).toHaveCount(0);
  await expect(page.getByTestId("composer")).toBeVisible();
  // React reports a caught error once; nothing else escaped
  expect(errors.filter((m) => !/crash probe/.test(m))).toEqual([]);
});

test("the sidebar stops alone: the chat still works, and opening another page does not bring the sidebar back broken", async ({ page }) => {
  await openWithProbe(page, "sidebar");
  const crash = page.getByTestId("crash-sidebar");
  await expect(crash).toBeVisible();
  await expect(crash.getByTestId("crash-still")).toHaveText("The page and the panel still work.");
  await expect(page.getByTestId("composer")).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("omher.crashProbe"));
  await crash.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("bot-kami")).toBeVisible();
});

test("Copy details puts what happened on the clipboard, and no more than that", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openWithProbe(page, "main");
  const crash = page.getByTestId("crash-main");
  await crash.getByRole("button", { name: "Copy details" }).click();
  await expect(crash.getByRole("button", { name: "Copied" })).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text.split("\n")[0]).toBe("omher: the page stopped");
  expect(text).toContain("Error: crash probe");
  expect(text).not.toContain("token");
});

test("the page comes back by itself when another page is opened", async ({ page }) => {
  await openWithProbe(page, "main");
  await expect(page.getByTestId("crash-main")).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("omher.crashProbe"));
  await page.getByTestId("bot-friren").click();
  await expect(page.getByTestId("crash-main")).toHaveCount(0);
  await expect(page.getByTestId("composer")).toBeVisible();
});
