import { devices, expect, test } from "@playwright/test";
import { mockOp, panelTab } from "./narrow-check";

const PHONE_UA = devices["Pixel 7"].userAgent;

test.describe("RC shell regressions", () => {
  test.beforeEach(async () => { await mockOp("mock.reset"); });
  test("offline secondary routes stay available without extra chunk fetches", async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      userAgent: PHONE_UA,
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
      localStorage.setItem("omher.roster", JSON.stringify(["kami", "friren", "default", "omh-tui"]));
      localStorage.setItem("omher.lang", "en");
      localStorage.setItem("omher.theme", "dark");
    });
    await page.goto("/");
    await expect(page.locator(".window.narrow")).toBeVisible();
    await expect(page.getByTestId("menu")).toBeEnabled();

    // Cut network completely before visiting secondary pages for the first time
    const failedChunkUrls: string[] = [];
    page.on("requestfailed", (req) => {
      const url = req.url();
      if (/\.(tsx?|jsx?|mjs)(\?|$)/.test(url)) failedChunkUrls.push(url);
    });
    await context.setOffline(true);

    const openDrawer = async () => {
      if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") {
        await page.getByTestId("menu").tap();
      }
      await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "true");
    };

    for (const navId of ["nav-automations", "nav-plugins", "nav-apps"] as const) {
      await openDrawer();
      await page.getByTestId(navId).tap();
      await expect(page.getByTestId("drawer-scrim")).toBeHidden();
      await expect(page.getByTestId("crash-main")).toHaveCount(0);
      await expect(page.getByTestId(navId.slice("nav-".length))).toBeVisible({ timeout: 5000 });
    }

    expect(failedChunkUrls).toEqual([]);
    await context.close();
  });

  test("narrow Details panel preserves open sub-tool and selected worktree diffPath across close and reopen", async ({ browser }) => {
    // Live work intentionally takes precedence over the last selected tab.
    const { runs } = await mockOp<{ runs: { id: string; state: string }[] }>("runs.list", { bot: "kami" });
    for (const run of runs.filter(r => r.state === "running")) {
      await mockOp("mock.runSet", { bot: "kami", run: { ...run, state: "done", nodes: [] } });
    }
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      userAgent: PHONE_UA,
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
      localStorage.setItem("omher.roster", JSON.stringify(["kami", "friren", "default", "omh-tui"]));
      localStorage.setItem("omher.lang", "en");
      localStorage.setItem("omher.theme", "dark");
    });
    await page.goto("/");
    await expect(page.locator(".window.narrow")).toBeVisible();

    // Enter kami chat from home if needed
    const openKami = page.getByTestId("menu");
    await openKami.tap();
    await page.getByTestId("bot-kami").tap();
    const panel = page.getByTestId("panel-button");
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute("data-working", "0");

    // 1. Open right panel -> open Subagents tool -> close -> reopen -> still expanded
    await panel.tap();
    await expect(page.getByTestId("details")).toHaveAttribute("aria-hidden", "false");
    await panelTab(page, "details");
    const subBtn = page.getByTestId("details-tool-subagents");
    await expect(subBtn).toBeVisible();
    await subBtn.tap();
    await expect(subBtn).toHaveAttribute("aria-expanded", "true");

    await page.getByTestId("panel-close-head").tap();
    await expect(page.getByTestId("details")).toHaveAttribute("aria-hidden", "true");

    await panel.tap();
    await expect(page.getByTestId("details")).toHaveAttribute("aria-hidden", "false");
    await expect(page.getByTestId("details-tool-subagents")).toHaveAttribute("aria-expanded", "true");

    // 2. Switch to Worktrees -> pick a non-default worktree to open Diff -> close -> reopen -> same diffPath
    await panelTab(page, "worktrees");
    const trees = page.getByTestId("panel-tree");
    await expect(trees.first()).toBeVisible();
    await expect(trees).toHaveCount(2);
    await trees.nth(1).tap();
    const picker = page.getByTestId("panel-diff-pick");
    await expect(picker).toBeVisible();
    const pickedPath = await picker.inputValue();
    expect(pickedPath).toBe("/w/gateway");

    await page.getByTestId("panel-close-head").tap();
    await expect(page.getByTestId("details")).toHaveAttribute("aria-hidden", "true");

    await panel.tap();
    await expect(page.getByTestId("panel-diff-pick")).toBeVisible();
    await expect(page.getByTestId("panel-diff-pick")).toHaveValue(pickedPath);
    await context.close();
  });

  test("a phone worktree handover reveals the new thread instead of leaving it behind Details", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-kami").click();
    await page.getByTestId("panel-button").click();
    await page.getByTestId("panel-tab-worktrees").click();
    await page.getByTestId("panel-tree").first().click({ button: "right" });
    await page.getByTestId("session-hand").click();
    const goal = "재연결할 때 작성하던 메시지를 확인해 주세요.";
    await page.getByTestId("handover-goal").fill(goal);
    await expect(page.getByTestId("handover-preview")).toContainText(goal);
    await page.getByTestId("handover-send").click();
    await expect(page.getByTestId("handover")).toHaveCount(0);
    await expect(page.getByTestId("bubble-user").last()).toContainText(goal);
    await expect(page.getByTestId("details")).toHaveAttribute("aria-hidden", "true");
    await page.getByTestId("menu").click({ trial: true });
  });

  test("narrow chat preserves nested markdown text size while excluding inline code from !important body override", async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      userAgent: PHONE_UA,
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
      localStorage.setItem("omher.roster", JSON.stringify(["kami", "friren", "default", "omh-tui"]));
      localStorage.setItem("omher.lang", "en");
      localStorage.setItem("omher.theme", "dark");
    });
    await page.goto("/");
    await expect(page.locator(".window.narrow")).toBeVisible();
    await page.getByTestId("menu").tap();
    await page.getByTestId("bot-kami").tap();
    await expect(page.getByTestId("bubble-user").first()).toBeVisible();
    await mockOp("mock.answer", { bot: "kami", text: "> Nested quote paragraph with `inline_code_token` inside.\n\nPlain body with `body_code`." });
    await page.getByTestId("composer").fill("Show nested quote and inline code");
    await page.getByTestId("send").tap();

    const quoteP = page.locator(".msg .b blockquote p").last();
    const inlineCode = page.locator(".msg .b blockquote code").last();
    await expect(quoteP).toBeVisible();
    await expect(inlineCode).toBeVisible();

    await expect(inlineCode).toHaveText("inline_code_token");
    const body = page.locator(".msg .b p").filter({ hasText: "Plain body with" });
    // Default prose is compact (phone.css); larger text uses the chosen message size.
    for (const [mode, size] of [["small", 13], ["medium", 15], ["large", 16]] as const) {
      await page.evaluate(value => { document.documentElement.dataset.text = value; }, mode);
      await expect(body).toHaveCSS("font-size", `${size}px`);
      await expect(quoteP).toHaveCSS("font-size", `${size}px`);
      expect(await inlineCode.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeLessThan(size);
    }
    await context.close();
  });

  test("switching back to a previously visited bot refreshes options without opening the picker", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
      localStorage.setItem("omher.roster", JSON.stringify(["kami", "friren", "default", "omh-tui"]));
      localStorage.setItem("omher.lang", "en");
      localStorage.setItem("omher.theme", "dark");
    });
    await page.goto("/");
    await expect(page.getByTestId("model-pill")).toBeVisible();

    const reads = async (bot: string) => {
      const { calls } = await mockOp<{ calls: { op: string; params: { bot?: string } }[] }>("mock.calls");
      return calls.filter(c => c.op === "models.options" && c.params.bot === bot).length;
    };
    await expect.poll(() => reads("kami")).toBeGreaterThan(0);
    await page.getByTestId("bot-friren").click();
    await expect.poll(() => reads("friren")).toBeGreaterThan(0);
    const before = await reads("kami");
    await mockOp("mock.codex", { bot: "kami", reasoning: "ultra" });

    await page.getByTestId("bot-kami").click();
    await expect.poll(() => reads("kami")).toBeGreaterThan(before);
    await expect(page.getByTestId("model-pop")).toHaveCount(0);
  });

  test("phone toolbar matches the main chat after another client changes its model", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const pill = page.getByTestId("model-pill");
    await expect(pill).toHaveAttribute("data-chat", "kami");
    await expect(page.getByTestId("bubble-user").first()).toBeVisible();
    const label = pill.getByTestId("model-label");
    const initial = await label.getAttribute("title");
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-friren").click();
    await expect(pill).toHaveAttribute("data-chat", "friren");
    const current = await mockOp<{ model: string }>("mock.codex", { bot: "kami", reasoning: "ultra" });
    expect(current.model).not.toBe(initial);
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-kami").click();
    await expect(pill).toHaveAttribute("data-chat", "kami");
    await expect(label).toHaveAttribute("title", current.model);
    await expect(label).toBeVisible();
  });
});
