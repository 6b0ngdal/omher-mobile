import { expect, test } from "@playwright/test";
import { mockOp, setup, toChat } from "./narrow-check";

test.describe("mobile extended diff, turn files summary & PR review/merge panel", () => {
  test("supports diff modes, split view, context expand, hide tests, viewed toggle, turn summary & PR panel on 390x844 and 412x915", async ({ page }) => {
    await mockOp("mock.reset");
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page);
    await toChat(page);

    // Switch to an idle bot (Friren) so the post-turn changed-files summary bar renders
    await page.getByRole("button", { name: /메뉴|Menu/ }).click();
    await page.getByTestId("bot-friren").click();

    const summaryBar = page.getByTestId("turn-files-summary");
    await expect(summaryBar).toBeVisible();
    await page.getByTestId("turn-files-toggle").click();
    await expect(page.getByTestId("turn-files-list")).toBeVisible();
    await page.getByTestId("turn-files-item").first().click();

    // Switch back to Kami (which has mock worktrees) and open Diff tab
    await page.getByTestId("panel-close-head").click();
    await page.getByRole("button", { name: /메뉴|Menu/ }).click();
    await page.getByTestId("bot-kami").click();
    await page.getByTestId("panel-button").click();
    await page.getByTestId("panel-tab-diff").click();

    await expect(page.getByTestId("panel-diff")).toBeVisible();
    await expect(page.getByTestId("diff-ext-toolbar")).toBeVisible();
    await expect(page.getByTestId("diff-file-toc")).toBeVisible();

    // Verify untracked file preview is rendered in working mode
    await expect(page.getByTestId("panel-diff-patch")).toContainText("hello untracked preview");

    // Hide tests filter removes src/app.test.ts
    await expect(page.getByTestId("panel-diff-patch")).toContainText("src/app.test.ts");
    await page.getByTestId("diff-hide-tests").click();
    await expect(page.getByTestId("panel-diff-patch")).not.toContainText("src/app.test.ts");
    await page.getByTestId("diff-hide-tests").click();

    // Expand context loads larger context lines
    await page.getByTestId("diff-expand-ctx").click();
    await expect(page.getByTestId("panel-diff-patch")).toContainText("extra context line A");

    // Switch to Split view and mark file as viewed
    await page.getByTestId("diff-view-toggle").click();
    await expect(page.getByTestId("diff-split-view").first()).toBeVisible();
    const viewedBtn = page.getByTestId("diff-file-viewed").first();
    await viewedBtn.click();
    await expect(viewedBtn).toHaveAttribute("aria-pressed", "true");
    await viewedBtn.click();
    await page.getByTestId("diff-view-toggle").click();

    // Switch to Staged and Commits modes
    await page.getByTestId("diff-mode-staged").click();
    await expect(page.getByTestId("panel-diff-patch")).toContainText("count = 2");
    await page.getByTestId("diff-mode-commit").click();
    await expect(page.getByTestId("diff-commit-list")).toBeVisible();
    await page.getByTestId("diff-commit-item").first().click();
    await expect(page.getByTestId("panel-diff-patch")).toContainText("commit-1111111");

    // Switch to PR tab, inspect failed CI log, add to draft, add review thread to draft, and run confirmed merge
    await page.getByTestId("panel-tab-pr").click();
    await expect(page.getByTestId("panel-pr")).toBeVisible();
    await expect(page.getByTestId("pr-title")).toContainText("#108");
    await expect(page.getByTestId("pr-state")).toHaveText(/Open|열림/);

    await page.getByTestId("pr-check-log-btn").click();
    await expect(page.getByTestId("pr-check-log-text")).toContainText("AssertionError");
    await page.getByTestId("pr-add-log-draft").click();
    await expect(page.getByTestId("pr-notice")).toBeVisible();

    await page.getByTestId("pr-add-thread-draft").first().click();
    await expect(page.getByTestId("pr-notice")).toBeVisible();

    // Two-step merge confirmation pinned to headRefOid
    await page.getByTestId("pr-merge-open").click();
    await expect(page.getByTestId("pr-merge-confirm-dialog")).toBeVisible();
    await page.getByTestId("pr-merge-confirm").click();
    await expect(page.getByTestId("pr-state")).toHaveText(/Merged|병합됨/);

    // Verify zero horizontal overflow on 390x844
    const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow390).toBe(false);

    // Close panel and confirm failure log / thread text was inserted into composer draft (unsent)
    await page.getByTestId("panel-close-head").click();
    await expect(page.getByTestId("composer")).toHaveValue(/CI failure log/);
    await expect(page.getByTestId("composer")).toHaveValue(/PR review from @reviewer/);

    // Verify 412x915 Android viewport has zero horizontal overflow
    await page.setViewportSize({ width: 412, height: 915 });
    await page.getByTestId("panel-button").click();
    await expect(page.getByTestId("panel-tab-pr")).toBeVisible();
    const overflow412 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow412).toBe(false);
  });

  test("desktop viewport (>=700px) keeps panel tabs and diff layout untouched (zero regression)", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByTestId("bot-kami").click();
    await page.getByTestId("panel-button").click();
    const panel = page.getByTestId("details-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("panel-tab-pr")).toHaveCount(0);
    await expect(page.getByTestId("turn-files-summary")).toHaveCount(0);
    await page.getByTestId("panel-tab-diff").click();
    await expect(page.getByTestId("panel-diff")).toBeVisible();
    await expect(page.getByTestId("diff-ext-toolbar")).toHaveCount(0);
  });
});

test("the worktree and file picker share a phone row without overlapping taps", async ({ page }) => {
  await mockOp("mock.reset");
  await page.setViewportSize({ width: 320, height: 640 });
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-diff").click();
  const files = page.getByTestId("diff-toc-toggle");
  await expect(files).toBeVisible();
  for (const width of [320, 360, 390, 699]) {
    await page.setViewportSize({ width, height: 640 });
    const row = await page.getByTestId("panel-diff").locator(".pn-pick").evaluate(root => {
      const items = [...root.querySelectorAll<HTMLElement>("select, .pn-ref, .dx-toc-head")];
      return items.map(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        const cx = x + width / 2, cy = y + height / 2;
        const hits = [[-21, 0], [21, 0], [0, -21], [0, 21]].every(([dx, dy]) => {
          const hit = document.elementFromPoint(cx + dx, cy + dy);
          return hit === el || el.contains(hit);
        });
        return { cy, hits, fits: x >= 0 && x + width <= innerWidth && el.scrollWidth <= el.clientWidth + 1 };
      });
    });
    expect(row).toHaveLength(3);
    for (const item of row) {
      expect(item.cy).toBeCloseTo(row[0].cy, 0);
      expect(item.hits, JSON.stringify(row)).toBe(true);
      expect(item.fits, JSON.stringify(row)).toBe(true);
    }
  }
  await files.click();
  const list = page.getByTestId("diff-toc-list");
  await expect(list).toBeVisible();
  await list.getByTestId("diff-toc-item").filter({ hasText: "notes.txt" }).click();
  await expect(list).toHaveCount(0);
  await expect(page.locator('[data-diff-file="notes.txt"]').first()).toBeInViewport();
});

test("partial changes cannot be marked viewed and only an unsupported read falls back", async ({ page }) => {
  await mockOp("mock.reset");
  await page.setViewportSize({ width: 390, height: 844 });
  let response = "complete";
  let legacyReads = 0;
  await page.routeWebSocket(/127\.0\.0\.1/, ws => {
    const server = ws.connectToServer();
    const partial = new Set<string>();
    ws.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (msg.op === "panel.diff") legacyReads++;
      if (msg.op === "panel.diff_ext") {
        if (response === "partial") partial.add(msg.id);
        else if (response !== "complete") {
          ws.send(JSON.stringify({ id: msg.id, ok: false, error: { code: response, message: "Diff read failed" } }));
          return;
        }
      }
      server.send(raw);
    });
    server.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (!partial.delete(msg.id)) return ws.send(raw);
      msg.result.truncated = true;
      msg.result.files[0].content_digest = "";
      ws.send(JSON.stringify(msg));
    });
  });
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-diff").click();
  const panel = page.getByTestId("panel-diff");
  const button = panel.getByTestId("diff-file-viewed").first();
  const refresh = panel.locator(".pn-ref").first();
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  response = "partial";
  await refresh.click();
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(button).toHaveAccessibleName(/미리보기|Preview only/);
  response = "complete";
  await refresh.click();
  await expect(button).toBeEnabled();
  await expect(button).toHaveAttribute("aria-pressed", "false");
  response = "unavailable";
  await refresh.click();
  await expect(panel).toContainText("Diff read failed");
  expect(legacyReads).toBe(0);
  response = "unknown_op";
  await refresh.click();
  await expect.poll(() => legacyReads).toBe(1);
  await expect(panel.getByTestId("panel-diff-patch")).toBeVisible();
  // Legacy replies have no content digest or Viewed controls.
  await expect(button).toHaveCount(0);
});
