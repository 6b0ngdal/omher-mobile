import { expect, test, type Page } from "@playwright/test";
import { mock, openApp } from "./term-find-helpers";

type Port = { port: number; wide: boolean; name: string };
type W = {
  __omherSessions: { startTerminal(agent: string, cwd?: string): string | null; ptyOf(id: string): number | null };
  __omherMockPorts?: Record<number, Port[]>;
  __opened?: unknown[][];
};

const POLL = { timeout: 12_000 };

async function startSessionRow(page: Page, cwd: string): Promise<{ id: string; pty: number }> {
  const id = (await page.evaluate((c) => (window as unknown as W).__omherSessions.startTerminal("claude", c), cwd))!;
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

for (const vp of [
  { name: "iPhone 390x844", width: 390, height: 844 },
  { name: "Android 412x915", width: 412, height: 915 },
]) {
  test(`mobile (${vp.name}): port chip opens sandboxed PreviewPane sheet and WorktreesTab supports create, open agent, and safe remove`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await openApp(page);

    await page.route("http://127.0.0.1:5173/", route =>
      route.fulfill({ contentType: "text/html", body: "<main>Local dev page</main>" }),
    );

    // 1. Mobile PortChip opens sandboxed in-app PreviewPane sheet (no allow-same-origin)
    const row = await startSessionRow(page, "/home/you/code/mobile-dev");
    await page.evaluate(
      ([p, ports]) => {
        const w = window as unknown as W;
        (w.__omherMockPorts ??= {})[p as number] = [...ports];
      },
      [row.pty, [{ port: 5173, wide: true, name: "vite" }]] as const,
    );

    await page.getByTestId("menu").click();
    const chip = page.getByTestId(`session-${row.id}`).getByTestId("term-port");
    await expect(chip).toHaveText(":5173", POLL);
    await chip.click();

    const pane = page.getByTestId("preview-pane");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-port", "5173");
    await expect(pane).toHaveAttribute("data-sandboxed", "true");
    await expect(page.getByTestId("preview-design-toggle")).toBeDisabled();
    await expect(page.getByTestId("preview-sandbox-note")).toBeVisible();

    const iframe = page.getByTestId("preview-iframe");
    await expect(iframe).toBeVisible();
    await expect(iframe.contentFrame().getByRole("main")).toHaveText("Local dev page");
    const sandboxAttr = await iframe.getAttribute("sandbox");
    expect(sandboxAttr).toBe("allow-scripts allow-forms allow-popups");
    expect(sandboxAttr).not.toContain("allow-same-origin");

    await page.getByTestId("preview-close").click();
    await expect(pane).toHaveCount(0);

    // 2. Mobile WorktreesTab: create worktree, open agent in worktree, safe remove + dirty/root refusal
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-kami").click();
    await expect(page.getByTestId("drawer-scrim")).toHaveCount(0);
    await page.getByTestId("panel-button").click();
    await page.getByTestId("panel-tab-worktrees").click();
    await expect(page.getByTestId("panel-worktrees")).toBeVisible();

    // Open creation form and create a new linked worktree
    await page.getByTestId("worktree-new-toggle").click();
    await expect(page.getByTestId("worktree-create-form")).toBeVisible();
    await page.getByTestId("worktree-branch-input").fill("feat/mobile-preview");
    await page.getByTestId("worktree-folder-input").fill("gateway-mobile");
    await page.getByTestId("worktree-create-submit").click();

    await expect(page.getByTestId("worktree-feedback")).toContainText("feat/mobile-preview");
    const createdRow = page.locator('[data-testid="panel-tree"][data-path="/w/gateway-mobile"]');
    await expect(createdRow).toBeVisible();

    // Refuses removing the main/root worktree (first seeded entry `/w/gateway-keepalive` is both repoRoot and dirty)
    const rootActions = page.locator('[data-testid="worktree-actions"][data-path="/w/gateway-keepalive"]');
    await rootActions.getByTestId("worktree-remove-btn").click();
    await rootActions.getByTestId("worktree-remove-confirm").click();
    await expect(page.getByTestId("worktree-feedback")).toContainText(/main repository root/i);

    const kept = page.locator('[data-testid="worktree-actions"][data-path="/w/gateway-mobile"]');
    for (const kind of ["dirty", "active"] as const) {
      await page.evaluate(k => {
        const w = window as unknown as { __omherMockDirtyWorktrees?: string[]; __omherMockActiveWorktrees?: string[] };
        w.__omherMockDirtyWorktrees = k === "dirty" ? ["/w/gateway-mobile"] : [];
        w.__omherMockActiveWorktrees = k === "active" ? ["/w/gateway-mobile/child"] : [];
      }, kind);
      await kept.getByTestId("worktree-remove-btn").click();
      await kept.getByTestId("worktree-remove-confirm").click();
      await expect(page.getByTestId("worktree-feedback")).toContainText(kind === "dirty" ? /uncommitted/ : /running session/);
      await expect(createdRow).toBeVisible();
    }

    // Cleanly remove a newly created clean sibling worktree
    await page.getByTestId("worktree-new-toggle").click();
    await page.getByTestId("worktree-branch-input").fill("feat/clean-rm");
    await page.getByTestId("worktree-folder-input").fill("gateway-clean");
    await page.getByTestId("worktree-create-submit").click();

    const cleanActions = page.locator('[data-testid="worktree-actions"][data-path="/w/gateway-clean"]');
    await expect(cleanActions).toBeVisible();
    await cleanActions.getByTestId("worktree-remove-btn").click();
    await cleanActions.getByTestId("worktree-remove-confirm").click();
    await expect(page.getByTestId("worktree-feedback")).toContainText("gateway-clean");
    await expect(page.locator('[data-testid="panel-tree"][data-path="/w/gateway-clean"]')).toHaveCount(0);

    // Open agent in the newly created worktree
    const createdActions = page.locator('[data-testid="worktree-actions"][data-path="/w/gateway-mobile"]');
    await createdActions.getByTestId("worktree-open-agent").click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __omherSessionCalls?: { op: string; cwd?: string }[] }).__omherSessionCalls?.some((e) => e.op === "start" && e.cwd === "/w/gateway-mobile") ?? false)).toBe(true);
  });
}

test("desktop (>=700px): port chip keeps external default OFF behavior and WorktreesTab has zero mobile-only controls", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);

  const row = await startSessionRow(page, "/home/you/code/desktop-app");
  await page.evaluate(
    ([p, ports]) => {
      const w = window as unknown as W;
      (w.__omherMockPorts ??= {})[p as number] = [...ports];
    },
    [row.pty, [{ port: 3000, wide: false, name: "node" }]] as const,
  );

  const chip = page.getByTestId(`session-${row.id}`).getByTestId("term-port");
  await expect(chip).toHaveText(":3000", POLL);
  await chip.click();
  await expect.poll(() => page.evaluate(() => ((window as unknown as W).__opened ?? []).map((a) => String(a[0])))).toEqual(["http://localhost:3000/"]);
  await expect(page.getByTestId("preview-pane")).toHaveCount(0);

  await page.getByTestId("bot-kami").click();
  await page.getByTestId("places").click();
  await page.getByTestId("panel-tab-worktrees").click();
  await expect(page.getByTestId("panel-worktrees")).toBeVisible();
  await expect(page.getByTestId("worktree-new-toggle")).toHaveCount(0);
  await expect(page.getByTestId("worktree-actions")).toHaveCount(0);
});
