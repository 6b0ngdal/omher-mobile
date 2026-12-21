import { expect, test, type Page } from "@playwright/test";
import type { SessionsStore } from "../src/sessions/sessions";
import { mock } from "./mock-call";
import { chatFromHome } from "./phone-chat";

const cwd = "/work/example";

async function signedOut(page: Page, phone = false) {
  await mock("mock.reset");
  await page.addInitScript(() => Object.assign(window, { __omherMockAgents: ["gemini"] }));
  await page.goto("/");
  if (phone) await chatFromHome(page);
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  // The current + menu offers only terminals. Exercise the retained ACP error path via the session store.
  await page.evaluate(async folder => {
    const sessions = (await import("/src/sessions/sessions.ts" as string)).getSessions() as SessionsStore;
    await sessions.loadAgents();
    const id = sessions.draft("gemini");
    sessions.setDraft(id, { cwd: folder });
    await sessions.start(id);
  }, cwd);
  const ended = page.getByTestId("session-ended");
  await expect(ended).toContainText("Gemini CLI is not signed in. Run gemini in a terminal and sign in.");
  await expect(ended.locator("code")).toHaveText("gemini");
  await expect(ended.getByTestId("session-restart")).toBeVisible();
  return ended;
}

const folders = (page: Page, op: string) => page.evaluate(name => {
  const calls = (window as unknown as { __omherSessionCalls: { op: string; cwd?: string }[] }).__omherSessionCalls;
  return calls.filter(c => c.op === name).map(c => c.cwd);
}, op);

test.describe("remote phone", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

  test("signed-out ACP keeps sign-in advice and Restart without offering a system terminal", async ({ page }) => {
    await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "mock" }));
    const ended = await signedOut(page, true);
    for (const [width, height] of [[412, 915], [320, 568]]) {
      await page.setViewportSize({ width, height });
      await expect(ended.getByTestId("session-signin-terminal")).toHaveCount(0);
      await expect(ended.locator("code")).toBeInViewport({ ratio: 1 });
      const advice = ended.locator("span").filter({ has: page.locator("code") });
      expect(await advice.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const field = page.getByTestId("session-chat").getByTestId("composer");
      expect(await field.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      const restart = ended.getByRole("button", { name: "Restart" });
      expect(await restart.evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return [-21, 21].every(dy => el.contains(document.elementFromPoint(x + width / 2, y + height / 2 + dy)));
      })).toBe(true);
      await restart.tap();
      await expect(ended.locator("code")).toHaveText("gemini");
    }
    await expect.poll(() => folders(page, "chat.start")).toEqual([cwd, cwd, cwd]);
    await page.setViewportSize({ width: 915, height: 412 });
    await expect(page.locator(".window.narrow")).toHaveCount(0);
    await expect(ended.locator("code")).toHaveText("gemini");
    await expect(ended.getByTestId("session-signin-terminal")).toHaveCount(0);
    expect(await folders(page, "terminal")).toEqual([]);
  });
});

test("signed-out ACP on desktop opens the system terminal in the session folder", async ({ page }) => {
  const ended = await signedOut(page);
  await ended.getByTestId("session-signin-terminal").click();
  expect(await folders(page, "terminal")).toEqual([cwd]);
});
