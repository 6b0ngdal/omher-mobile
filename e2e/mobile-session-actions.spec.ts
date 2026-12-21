import { expect, test, type Page } from "@playwright/test";
import { mock, openApp } from "./term-find-helpers";

test.use({ viewport: { width: 360, height: 800 }, hasTouch: true });

type W = {
  __omherSessions: {
    startTerminal(agent: string, cwd: string): string;
    startRemote(on: string, label: string, moved?: undefined, title?: string, launch?: { cwd: string }): string;
    ptyOf(id: string): number | null;
    getState(): { list: { id: string; status: string }[] };
  };
};

async function sessions(page: Page, nested = false) {
  await mock("mock.reset");
  if (nested) await page.addInitScript(() => localStorage.setItem("omher.mockPeers", JSON.stringify([{ id: "mini", label: "Mac mini", host: "demo@mini" }])));
  await openApp(page);
  const local = async (path: string) => {
    const id = await page.evaluate((dir) => (window as unknown as W).__omherSessions.startTerminal("claude", dir), path);
    await expect(page.locator('[data-session="' + id + '"][data-testid="terminal"] .xterm-rows')).toContainText("(mock)");
    return id;
  };
  const a = await local("/w/app");
  const b = await local(nested ? "/w/app/.worktrees/feature" : "/w/api");
  const c = nested ? await page.evaluate(() => (window as unknown as W).__omherSessions.startRemote("mini", "Mac mini", undefined, "Remote build", { cwd: "~/remote" })) : null;
  await expect.poll(() => page.evaluate(() => (window as unknown as W).__omherSessions.getState().list.filter((r) => r.status === "running").length)).toBe(nested ? 3 : 2);
  await page.getByTestId("menu").click();
  await expect(page.getByTestId("session-mobile-tools")).toBeVisible();
  return { a, b, c };
}

async function confirm(page: Page, ...ids: string[]) {
  await page.getByTestId("session-select-toggle").click();
  for (const id of ids) await page.getByTestId("session-select-check-" + id).check({ timeout: 3500 });
  await page.getByTestId("session-bulk-close").click();
  return page.getByTestId("session-bulk-confirm-yes").elementHandle();
}

test("changing a selection withdraws the previous close decision", async ({ page }) => {
  const { a, b } = await sessions(page);
  const yes = await confirm(page, a);
  await page.getByTestId("session-select-check-" + b).check();
  await yes.evaluate((button) => button.click());
  await expect(page.getByTestId("session-bulk-confirm")).toHaveCount(0);
  for (const id of [a, b]) await expect(page.getByTestId("session-" + id)).toHaveCount(1);
});

test("replacing one selected process cancels the entire pending close", async ({ page }) => {
  const { a, b } = await sessions(page);
  const yes = await confirm(page, a, b);
  const first = await page.evaluate(async (id) => {
    const pty = (window as unknown as W).__omherSessions.ptyOf(id);
    const { getHost } = await import("/src/sessions/host.ts" as string);
    await getHost().write(pty, "/exit\r");
    return pty;
  }, b);
  await expect.poll(() => page.evaluate((id) => (window as unknown as W).__omherSessions.ptyOf(id) ?? null, b)).not.toBe(first);
  await expect.poll(() => page.evaluate((id) => (window as unknown as W).__omherSessions.ptyOf(id), b)).not.toBeNull();
  await yes.evaluate((button) => button.click());
  for (const id of [a, b]) await expect(page.getByTestId("session-" + id)).toHaveCount(1);
  await expect(page.getByTestId("session-bulk-changed")).toBeVisible();
});

test("nested and remote targets have distinct paths, safe focus and a cancellable confirmation", async ({ page }) => {
  const { a, b, c } = await sessions(page, true);
  await confirm(page, b, c!);
  const dialog = page.getByTestId("session-bulk-confirm");
  await expect(dialog).toHaveAccessibleName(/.+/);
  await expect(dialog).toContainText("/w/app/.worktrees/feature");
  await expect(dialog).toContainText("Mac mini");
  await expect(dialog).toContainText("~/remote");
  await expect(dialog).toContainText("Remote build");
  await expect(page.getByTestId("session-bulk-cancel")).toBeFocused();
  if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + "/bulk-targets.png" });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("session-bulk-close")).toBeFocused();
  await page.getByTestId("session-bulk-close").click();
  await page.getByTestId("session-bulk-confirm-yes").click();
  await expect.poll(() => page.evaluate(() => (window as unknown as W).__omherSessions.getState().list.map((r) => r.id))).toEqual([a]);
});

test("phone folder actions are visible and usable by touch", async ({ page }) => {
  await sessions(page, true);
  for (const selector of [".tg-wt-plus", ".tg-rfolder-plus", ".tg-plus"]) {
    const button = page.locator(selector).first();
    await expect(button).toHaveCSS("opacity", "1");
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  expect(await page.locator(".ss-mob-bar").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a cancelled folder drag ignores the end of another touch", async ({ page }) => {
  await sessions(page);
  const order = () => page.getByTestId("term-group-toggle").allTextContents();
  const before = await order();
  expect(before).toHaveLength(2);
  await page.getByTestId("term-group-toggle").evaluateAll(([first, last]) => {
    const emit = (target: Element, type: string, id: number, at: Element) => {
      const b = at.getBoundingClientRect();
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: id, pointerType: "touch", buttons: 1, clientX: b.left + 5, clientY: b.top + 5 }));
    };
    emit(first, "pointerdown", 11, first);
    emit(first, "pointermove", 11, last);
    if (!first.closest(".lifted")) throw Error("drag did not start");
    emit(first, "pointercancel", 11, last);
    emit(last, "pointerup", 12, last);
  });
  await expect(page.locator(".tg-h.lifted, .tg-h.drop")).toHaveCount(0);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await order()).toEqual(before);
});

test("status updates keep menu focus and composing Escape leaves the name editor open", async ({ page }) => {
  const { a } = await sessions(page);
  await page.getByTestId("session-" + a).getByTestId("session-more").click();
  const menu = page.getByTestId("session-row-menu");
  const items = menu.getByRole("menuitem");
  await items.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.evaluate(async (id) => {
    const { getSessions } = await import("/src/sessions/sessions.ts" as string);
    getSessions().rename(id, "Updated");
  }, a);
  await expect(menu).toHaveAccessibleName(/Updated/);
  await expect.soft(items.nth(1)).toBeFocused({ timeout: 500 });
  await menu.getByTestId("session-rename").click();
  const input = page.getByTestId("session-rename-input");
  await input.dispatchEvent("keydown", { key: "Escape", isComposing: true });
  await expect(input).toBeFocused();
  await input.press("Escape");
  await expect(input).toHaveCount(0);
});

test("each phone pane offers visible zoom and close without a hidden tap target", async ({ page }) => {
  const { b } = await sessions(page);
  await page.keyboard.press("Escape");
  await page.evaluate(async (id) => {
    const { splitNewShell } = await import("/src/sessions/SplitView.tsx" as string);
    splitNewShell(id, "down");
  }, b);
  const grips = page.getByTestId("split-grip");
  await expect(grips).toHaveCount(2);
  await expect(page.getByTestId("split-tools").first()).toBeHidden();
  for (const grip of await grips.all()) {
    await expect(grip).toHaveCSS("opacity", "1");
    await grip.tap();
    await expect(page.getByTestId("split-menu-zoom")).toBeVisible();
    await expect(page.getByTestId("split-menu-close")).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await page.getByTestId("menu").click();
  await page.getByTestId("session-select-toggle").click();
  await expect(page.getByRole("checkbox", { name: /Select/ })).toHaveCount(3);
});
