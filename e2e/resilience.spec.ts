// Inputs the closing verify broke (D2–D4): an offline bot, a blank away label, the bridge dying mid-turn.
import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";

test.beforeEach(() => mock("mock.reset"));

async function open(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
}

test("an offline bot shows why instead of Loading… forever", async ({ page }) => {
  await page.routeWebSocket(/127\.0\.0\.1/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.op === "chat.open" && msg.bot === "friren") {
        ws.send(JSON.stringify({ id: msg.id, ok: false, error: { code: "bot_offline", message: "gateway could not start" } }));
        return;
      }
      server.send(raw);
    });
  });
  await open(page);
  await page.getByTestId("bot-friren").click();
  const err = page.getByTestId("chat-error");
  await expect(err).toBeVisible();
  await expect(err).toContainText("gateway could not start");
  await expect(page.getByTestId("timeline").getByText("Loading…")).toHaveCount(0);
});

test("an away session with a blank label still gets a title", async ({ page }) => {
  await page.routeWebSocket(/127\.0\.0\.1/, (ws) => {
    const server = ws.connectToServer();
    const ops = new Map<string, string>();
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      ops.set(msg.id, msg.op);
      server.send(raw);
    });
    server.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (ops.get(msg.id) === "elsewhere.list" && msg.ok) {
        for (const s of msg.result.sessions) if (s.source === "slack") { s.label = ""; s.title = ""; s.last_reply = null; }
        ws.send(JSON.stringify(msg));
        return;
      }
      ws.send(raw);
    });
  });
  await open(page);
  await page.getByTestId("places").click();
  const titles = await page.getByTestId("details-panel").locator("[data-testid=where-row] .t1").allTextContents();
  expect(titles.length).toBeGreaterThan(0);
  for (const t of titles) expect(t.trim()).not.toBe("");
  expect(titles).toContain("Slack session");
});

test("bridge lost mid-turn: activity records the lost connection, Stop goes away, nothing is resent", async ({ page }) => {
  await mock("mock.manual", { bot: "kami", on: true });
  let sends = 0;
  let started = false;
  let drop: (() => void) | null = null;
  await page.routeWebSocket(/127\.0\.0\.1/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.op === "chat.send") sends++;
      server.send(raw);
    });
    server.onMessage((data) => {
      const evt = JSON.parse(String(data));
      if (evt.event === "turn.start" && evt.bot === "kami") started = true;
      ws.send(data);
    });
    drop = () => ws.close({ code: 1011, reason: "bridge died" });
  });
  await open(page);
  await page.getByTestId("composer").fill("run something long");
  await page.getByTestId("composer").press("Enter");
  await expect(page.getByTestId("stop")).toBeVisible();
  await expect.poll(() => started).toBe(true);
  await mock("mock.emit", { events: [{ event: "tool.start", bot: "kami", tool_id: "work", name: "terminal", detail: "some work" }] });
  await expect(page.getByTestId("activity").last()).toHaveAttribute("data-state", "live");
  drop!();
  // A disconnect ends local observation. It cannot confirm what the remote worker did.
  await expect(page.getByTestId("stop")).toHaveCount(0, { timeout: 1000 });
  const row = page.getByTestId("timeline").getByTestId("activity").filter({ hasText: "Lost contact after" });
  await expect(row).toHaveAttribute("data-state", "unobserved");
  await expect(row).toContainText(/Lost contact after/);
  await row.getByTestId("activity-toggle").click();
  await expect(row.getByTestId("activity-details")).toContainText("Status unknown");
  await expect(row).not.toContainText(/Stopped/);
  await page.waitForTimeout(2500); // reconnect window
  expect(sends).toBe(1);
});
