// Phone Home summary view: reached via the phone drawer brand tap while keeping the default boot view unchanged.
import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";

const ev = (bot: string, event: string, extra: Record<string, unknown> = {}) => ({ event, bot, ...extra });
const emit = (...events: Record<string, unknown>[]) => mock("mock.emit", { events });

async function openHome(page: Page, draft?: string) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  if (draft) {
    await page.getByTestId("menu").tap();
    await page.getByTestId("bot-friren").tap();
    await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
    await page.locator('[data-pane="friren"]').getByTestId("composer").fill(draft);
  }
  await page.getByTestId("menu").tap();
  await expect(page.getByTestId("nav-home")).toBeVisible();
  await page.getByTestId("nav-home").tap();
  await expect(page.getByTestId("home")).toBeVisible();
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

test.describe("phone home summary view", () => {
  test.use({ viewport: { width: 412, height: 800 }, isMobile: true, hasTouch: true });

  test("opens from the phone drawer brand button, shows waiting/failed/running summaries, and jumps to targets", async ({ page }) => {
    await mock("mock.demo");
    await openHome(page);
    await expect(page.getByTestId("home-count-running")).toHaveAttribute("data-n", /^[1-9]\d*$/);
    await expect(page.getByTestId("home-summary")).toBeVisible();
    await expect(page.getByTestId("home-sec-bots")).toBeVisible();
    await expect(page.getByTestId("home-sec-terminals")).toBeVisible();

    await emit(ev("default", "turn.start"), ev("default", "turn.end", { outcome: "error", error: "gateway timeout after 30 s" }));
    await mock("mock.ask", { bot: "friren", kind: "clarify" });
    await expect(page.getByTestId("home-count-waiting")).toHaveAttribute("data-n", "1");
    await expect(page.getByTestId("home-sec-failed").locator('[data-key="default"]')).toContainText("gateway timeout");

    // Clicking a bot row opens that bot's chat cleanly
    await page.locator('[data-testid="home-bot-row"][data-bot="default"]').tap();
    await expect(page.getByTestId("home")).toHaveCount(0);
    await expect(page.getByTestId("bot-default")).toHaveAttribute("aria-current", "true");
    await expect(page.locator('[data-pane="default"]').getByTestId("composer")).toBeVisible();
  });

  test("home hands off to the run graph in one tap", async ({ page }) => {
    const { run: demo } = await mock<{ run: string }>("mock.demo");
    const { run: template } = await mock<{ run: Record<string, unknown> }>("runs.get", { bot: "kami", run: demo });
    const run = "dag:home/friren-docs";
    const title = "Friren docs preview";
    await mock("mock.runSet", { bot: "friren", run: { ...template, id: run, title, owner: { type: "bot", id: "friren" } } });
    await openHome(page);
    await expect(page.locator(`[data-key="plan:friren:${run}"]`)).toContainText(title);
    await page.getByTestId("home-jump-runs").tap();
    await expect(page.getByTestId("home")).toHaveCount(0);
    await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
    const graph = page.getByTestId("run-graph-box");
    await expect(graph).toHaveAttribute("data-run", run);
    await expect(graph.getByTestId("run-plan-title")).toHaveText(title);
    await expect(graph.getByTestId("run-graph")).toBeVisible();
    const { calls } = await mock<{ calls: { op: string; params: { bot?: string; run?: string } }[] }>("mock.calls");
    const owners = calls.filter(c => c.op === "runs.get" && c.params.run === run).map(c => c.params.bot);
    expect(new Set(owners)).toEqual(new Set(["friren"]));
  });

  test("home hands off to the board in one tap, and the board's Default takes the workspace back", async ({ page }) => {
    // the board is the workspace view that stands where a chat does
    await mock("mock.demo");
    await openHome(page, "Friren before board");
    await page.getByTestId("home-jump-board").tap();
    await expect(page.getByTestId("kanban-view")).toBeVisible();
    await page.getByTestId("kanban-default-btn").tap();
    await expect(page.getByTestId("kanban-view")).toHaveCount(0);
    await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
    const composer = page.locator('[data-pane="friren"]').getByTestId("composer");
    await expect(composer).toBeVisible();
    await expect(composer).toHaveValue("Friren before board");
  });
});
