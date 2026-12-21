import { expect, test, type Page } from "@playwright/test";
import { expectMockPrompt, mock, openApp } from "./term-find-helpers";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

type Host = {
  __omherSessions: {
    startTerminal(agent: string, cwd: string): string;
    startRemote(on: string, label: string, moved: undefined, title: string, launch: { cwd: string }): string;
    rename(id: string, title: string): void;
    ptyOf(id: string): number;
  };
  __omherMockOut(pty: number, data: string): boolean;
};

async function pair(page: Page, cwd: string) {
  const start = async (name: string) => {
    const id = await page.evaluate(({ cwd, name }) => {
      const sessions = (window as unknown as Host).__omherSessions;
      if (cwd.startsWith("~")) return sessions.startRemote("mini", "Mini", undefined, name, { cwd });
      const id = sessions.startTerminal("shell", cwd);
      sessions.rename(id, name);
      return id;
    }, { cwd, name });
    await expectMockPrompt(page, id);
    return id;
  };
  return { older: await start("Alpha"), newer: await start("Zulu") };
}

async function emitLine(page: Page, ids: string[], line: string) {
  await page.evaluate(({ ids, line }) => {
    const w = window as unknown as Host;
    for (const id of ids) {
      if (!w.__omherMockOut(w.__omherSessions.ptyOf(id), "\r\n" + line)) throw Error("terminal has no PTY");
    }
  }, { ids, line });
}

async function printLine(page: Page, ids: string[], line: string) {
  // Move past the mock prompts' output timestamps even on a fast machine.
  await page.clock.setFixedTime((await page.evaluate(() => Date.now())) + 2_000);
  await emitLine(page, ids, line);
  for (const id of ids) await expect(page.getByTestId("session-" + id).getByTestId("term-line")).toHaveText(line);
}

test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await page.addInitScript(() => localStorage.setItem("omher.mockPeers", JSON.stringify([{ id: "mini", label: "Mini", host: "mini.example" }])));
  await openApp(page);
});

test("phone sorts names and activity inside each local, worktree and remote folder", async ({ page }) => {
  await pair(page, "/w/app");
  await pair(page, "/w/app/.worktrees/fix");
  await pair(page, "~/remote");
  await page.getByTestId("menu").click();
  const local = page.getByTestId("term-group");
  const worktree = local.getByTestId("term-worktree-group");
  const remote = page.getByTestId("term-remote-folder");
  const order = async (first: string, second: string) => {
    await expect(local.getByTestId("session-name")).toHaveText([first, second, first, second]);
    await expect(worktree.getByTestId("session-name")).toHaveText([first, second]);
    await expect(remote.getByTestId("session-name")).toHaveText([first, second]);
  };
  await order("Zulu", "Alpha");
  await page.getByTestId("session-sort-name").tap();
  await order("Alpha", "Zulu");
  await page.getByTestId("session-sort-activity").tap();
  await order("Zulu", "Alpha");
});

for (const timing of ["while closed", "just before closing"]) {
  test(`terminal output ${timing} reorders rows only when the drawer opens`, async ({ page }) => {
    const { older, newer } = await pair(page, "/w/app");
    const menu = page.getByTestId("menu");
    const names = page.getByTestId("session-list").getByTestId("session-name");
    if (timing === "just before closing") await menu.click();
    await expect(names).toHaveText(["Zulu", "Alpha"]);
    await page.clock.install();
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 2_000);
    await emitLine(page, [older], "recent output");
    if (timing === "just before closing") await page.getByTestId("drawer-close").click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await page.clock.runFor(1_000);
    await expect(page.getByTestId("session-" + older).getByTestId("term-line")).toHaveText("recent output");
    await expect(names).toHaveText(["Zulu", "Alpha"]);

    // Read the order as the drawer opens, before a later render could correct it.
    const firstOrder = await menu.evaluate((button: HTMLButtonElement) => new Promise<string[]>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve(Array.from(document.querySelectorAll('[data-testid="session-name"]'), (el) => el.textContent ?? ""));
      });
      observer.observe(button, { attributeFilter: ["aria-expanded"] });
      button.click();
    }));
    expect(firstOrder).toEqual(["Alpha", "Zulu"]);
    await expect(page.getByTestId("session-" + newer).locator("button[aria-current]")).toHaveAttribute("aria-current", "true");
  });
}

test("older terminals with fresh output move first, except while touching the list", async ({ page }) => {
  const local = await pair(page, "/w/app");
  const remote = await pair(page, "~/remote");
  await page.getByTestId("menu").click();
  const list = page.getByTestId("session-list");
  const names = list.getByTestId("session-name");
  await expect(names).toHaveText(["Zulu", "Alpha", "Zulu", "Alpha"]);
  await printLine(page, [local.older, remote.older], "recent output");
  await expect(names).toHaveText(["Alpha", "Zulu", "Alpha", "Zulu"]);
  await list.dispatchEvent("touchstart");
  await printLine(page, [local.newer, remote.newer], "next output");
  await expect(names).toHaveText(["Alpha", "Zulu", "Alpha", "Zulu"]);
  await list.dispatchEvent("touchend");
  await expect(names).toHaveText(["Zulu", "Alpha", "Zulu", "Alpha"]);
});

test("sort waits for the last finger on the list and desktop keeps its original order", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await pair(page, "/w/app");
  await pair(page, "~/remote");
  await page.getByTestId("menu").click();
  const list = page.getByTestId("session-list");
  const names = list.getByTestId("session-name");
  const endTouch = (inside: boolean) => list.evaluate((el, inside) => {
    const event = new Event(inside ? "touchend" : "touchcancel", { bubbles: true });
    Object.defineProperty(event, "touches", { value: [{ target: inside ? el : document.body }] });
    el.dispatchEvent(event);
  }, inside);
  await list.dispatchEvent("touchstart");
  await page.getByTestId("session-sort-name").dispatchEvent("touchstart");
  await page.getByTestId("session-sort-name").click();
  await endTouch(true);
  await page.clock.fastForward(1_000);
  await expect(names).toHaveText(["Zulu", "Alpha", "Zulu", "Alpha"]);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  await endTouch(false);
  await page.clock.runFor(599);
  await expect(names).toHaveText(["Zulu", "Alpha", "Zulu", "Alpha"]);
  await page.clock.runFor(1);
  await expect(names).toHaveText(["Alpha", "Zulu", "Alpha", "Zulu"]);
  await page.clock.resume();
  await page.getByTestId("drawer-close").click();
  await page.getByTestId("menu").click();
  await expect(page.getByTestId("session-sort-name")).toHaveAttribute("aria-pressed", "true");
  await expect(names).toHaveText(["Alpha", "Zulu", "Alpha", "Zulu"]);
  await page.setViewportSize({ width: 700, height: 915 });
  await expect(page.getByTestId("session-mobile-tools")).toHaveCount(0);
  await expect(names).toHaveText(["Zulu", "Alpha", "Zulu", "Alpha"]);
});

test("keyboard focus stays on its row through output and releases the order when leaving the list", async ({ page }) => {
  const { older, newer } = await pair(page, "/w/app");
  const names = page.getByTestId("session-list").getByTestId("session-name");
  await page.getByTestId("menu").click();
  await expect(names).toHaveText(["Zulu", "Alpha"]);
  const row = page.getByTestId("session-" + newer).locator("button.ss-open");
  await page.keyboard.press("Tab");
  await row.focus();
  await expect(row).toBeFocused();
  await page.clock.install();
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 2_000);
  await emitLine(page, [older], "new output");
  await page.clock.runFor(1_000);
  await expect(page.getByTestId("session-" + older).getByTestId("term-line")).toHaveText("new output");
  await expect(row).toBeFocused();
  await expect(names).toHaveText(["Zulu", "Alpha"]);
  await page.getByTestId("drawer-close").focus();
  await page.clock.runFor(1_000);
  await expect(names).toHaveText(["Alpha", "Zulu"]);
});
