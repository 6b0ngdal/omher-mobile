// A phone's bridge sockets drop whenever the screen goes off or another app comes up, and a read out on one is lost
// with it ("bridge connection lost"). The sockets come back by themselves; each screen here then reads again on its
// own, with no click, Refresh or reload: the thread list under a bot, a bot's picture, the panel's plans, Terminal,
// Worktrees and Diff tabs, a bot page's facts and Tasks › Linear. Drops: e2e/bridge-drop.ts.
import { expect, test, type Page } from "@playwright/test";
import { bridgeDrop } from "./bridge-drop";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);
// 1×1 PNG
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function mock(op: string, params: Record<string, unknown> = {}): Promise<any> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  const reply = await new Promise<any>((res) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === "x1") res(msg);
    };
    ws.send(JSON.stringify({ id: "x1", op, ...params }));
  });
  ws.close();
  expect(reply.ok, JSON.stringify(reply)).toBe(true);
  return reply.result;
}

async function open(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
}

async function panel(page: Page) {
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  await page.getByTestId("places").click();
  await expect(page.getByTestId("details-panel")).toHaveAttribute("data-tab", "details");
}

const BACK = { timeout: 15_000 };

test.beforeEach(async () => {
  await mock("mock.reset");
});

test("a bot's thread list lost at start is listed again once the socket is back", async ({ page }) => {
  await mock("mock.threads", { bot: "kami", threads: [{ title: "Release notes", ago: 60 }] });
  const drop = await bridgeDrop(page, "thread.list");
  await open(page);
  await expect.poll(drop.dropped).toBe(true);
  await expect(page.locator('[role="treeitem"][aria-level="2"]', { hasText: "Release notes" }).first()).toBeVisible(BACK);
});

test("a bot's picture lost with the socket shows once the socket is back", async ({ page }) => {
  await mock("bots.set_avatar", { bot: "kami", data: PNG });
  const drop = await bridgeDrop(page, "bots.avatar");
  await open(page);
  await expect.poll(drop.dropped).toBe(true);
  await expect(page.getByTestId("bot-kami").locator("img.ui-av")).toHaveAttribute("data-own", "1", BACK);
});

test("the panel's plans lost with the socket are listed once the socket is back", async ({ page }) => {
  const drop = await bridgeDrop(page, "runs.list");
  await open(page);
  await expect.poll(drop.dropped).toBe(true);
  await panel(page);
  await page.getByTestId("panel-tab-runs").click();
  await expect(page.getByTestId("run-graph-box")).toBeVisible(BACK);
  await expect(page.getByTestId("details-panel")).not.toContainText("bridge connection");
});

// [tab, its read, what the tab shows once read]
for (const [tab, op, shown] of [
  ["terminal", "panel.terminal", "[data-testid=panel-run]"],
  ["worktrees", "panel.worktrees", "[data-testid=panel-tree]"],
  ["diff", "panel.diff", "[data-testid=panel-diff] .pn-sec"],
] as const) {
  test(`the panel's ${tab} tab read lost with the socket reads again once the socket is back`, async ({ page }) => {
    const drop = await bridgeDrop(page);
    await open(page);
    await panel(page);
    await drop.dropNext(op);
    await page.getByTestId(`panel-tab-${tab}`).click();
    await expect.poll(drop.dropped).toBe(true);
    await expect(page.locator(shown).first()).toBeVisible(BACK);
    await expect(page.getByTestId("details-panel")).not.toContainText("bridge connection");
  });
}

test("a bot page's facts lost with the socket are read again once the socket is back", async ({ page }) => {
  const drop = await bridgeDrop(page);
  await open(page);
  await drop.dropNext("bots.info");
  await page.getByTestId("bot-kami").click({ button: "right" });
  await page.getByTestId("row-menu").getByRole("menuitem", { name: "Edit bot" }).click();
  await expect(page.getByTestId("settings-page-bot-kami")).toBeVisible();
  await expect.poll(drop.dropped).toBe(true);
  await expect(page.getByTestId("bot-facts").locator(".be-stats")).toBeVisible(BACK);
});

test("Tasks › Linear lost with the socket is asked again once the socket is back", async ({ page }) => {
  await mock("mock.linear", { bot: "kami", server: "linear" });
  const drop = await bridgeDrop(page);
  await open(page);
  await drop.dropNext("tasks.linear");
  await page.getByTestId("tasks-bar").hover();
  await page.getByTestId("tasks-bar-linear").click();
  await expect(page.getByTestId("tasks-page")).toBeVisible();
  await expect.poll(drop.dropped).toBe(true);
  await expect(page.getByTestId("tasks-linear-on")).toContainText("Kami has Linear (linear)", BACK);
});
