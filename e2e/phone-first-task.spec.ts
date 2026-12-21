// The README's "Run a coding agent or a shell yourself", followed literally on a 390px phone: New terminal opens a
// sheet whose top line is the folder the terminal will run in (the home folder when nothing was used yet), tapping it
// lists the folders to pick from, and tapping an agent starts it right away in the folder picked. Every control on the
// way is a 44px target. On the relay page the same launcher runs on the server, so the server's folders are listed.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { motionDone, popupReady } from "./motion";
import { audit, failures } from "./narrow-audit";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const shots = process.env.OMHER_SHOTS;

async function shot(page: Page, name: string) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
}

async function tall(target: Locator) {
  const box = (await target.boundingBox())!;
  expect(box.height, await target.getAttribute("data-testid") ?? "").toBeGreaterThanOrEqual(44);
}

async function openDrawer(page: Page) {
  if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
  await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "true");
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("omher.lang", "ko");
    localStorage.setItem("omher.theme", "light");
    localStorage.removeItem("omher.sessions.recent");
    localStorage.removeItem("omher.sessions.open");
    (window as unknown as { __omherMockAgents?: string[] }).__omherMockAgents = ["claude", "codex"];
  });
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
});

test("New terminal shows where it will run, lets the folder change, and starts the tapped agent there", async ({ page }) => {
  await openDrawer(page);
  await tall(page.getByTestId("session-start"));
  await page.getByTestId("session-start").click();
  const sheet = page.locator(".ss-pop");
  await expect(sheet).toBeVisible();
  await page.waitForTimeout(400); // its entrance, for the picture only
  await shot(page, "first-task-ko-390-open");
  // a bottom sheet: its foot is the screen's foot once its entrance ends
  await expect.poll(async () => { const b = (await sheet.boundingBox())!; return Math.round(b.y + b.height); }).toBe(844);

  // the top line names the folder it will run in: the home folder before any folder was used
  const folder = page.getByTestId("session-folder");
  await expect(folder).toBeVisible();
  await expect(folder).not.toContainText("…");
  const home = (await folder.innerText()).trim();
  expect(home.length).toBeGreaterThan(0);
  for (const id of ["session-agent-claude", "session-agent-codex", "session-agent-shell"]) await expect(page.getByTestId(id)).toBeVisible();
  // no keyboard shortcut hints on a touch phone
  await expect(sheet.locator(".ss-launch-foot")).toBeHidden();
  // every control of the sheet: a finger's 44px where a tap lands, no overlap, nothing cut off (probed once it stands still)
  await popupReady(folder);
  await motionDone(page);
  const inSheet = failures(await audit(page)).filter((f) => /ss-|session-/.test(f.sel));
  expect(inSheet, JSON.stringify(inSheet, null, 1)).toEqual([]);
  await shot(page, "first-task-ko-390-sheet");

  // tapping the folder lists the folders to pick from, with Choose for any other one
  await folder.click();
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  const picks = page.getByTestId("session-folder-pick");
  await expect(picks.first()).toBeVisible();
  await expect(page.getByTestId("session-choose")).toBeVisible();
  await motionDone(page);
  const inFolders = failures(await audit(page)).filter((f) => /ss-|session-/.test(f.sel));
  expect(inFolders, JSON.stringify(inFolders, null, 1)).toEqual([]);
  await shot(page, "first-task-ko-390-folders");
  const cwd = (await picks.first().getAttribute("title"))!;
  await picks.first().click();
  await expect(folder).toHaveAttribute("aria-expanded", "false");

  // the agent starts at once: the sheet closes and a row runs in the folder picked
  await page.getByTestId("session-agent-claude").click();
  await expect(sheet).toHaveCount(0);
  await openDrawer(page);
  await expect(page.locator(`[data-testid="term-group"][data-cwd="${cwd}"]`)).toBeVisible();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
  await shot(page, "first-task-ko-390-started");
});
