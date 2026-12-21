// A phone's Back (Android's back button, a browser's back) closes the drawer, the panel's full view, the panel, a
// page, or a terminal session view, and leaves only from the base chat view. A desktop keeps no entries of its own.
import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import { showRunGraph } from "./narrow-check";

const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } as const;

const entries = (page: Page) => page.evaluate(() => history.length);
const drawerOpen = (page: Page) => page.getByTestId("window").evaluate((w) => w.classList.contains("drawer-open"));
/** How many of the app's own history entries are at and under the current one (phoneBack.ts). */
const depth = (page: Page) => page.evaluate(() => (history.state as { omherScreens?: number } | null)?.omherScreens ?? 0);
const panelOpen = (page: Page) => page.getByTestId("window").evaluate((w) => w.classList.contains("panel-open"));

const botAdd = (page: Page) => page.getByTestId("bot-add");

/** The app on a phone, on a page of its own behind it in this tab's history: it opens directly on the base chat view. */
async function openOnPhone(page: Page) {
  await page.goto("about:blank");
  await page.goto("/");
  await expect(page.getByTestId("composer")).toBeVisible();
  await expect.poll(() => drawerOpen(page)).toBe(false);
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

test.describe("on a phone", () => {
  test.use(phone);

  test("Back closes the drawer, and only then leaves the app from the base chat view", async ({ page }) => {
    await openOnPhone(page);
    await page.getByTestId("menu").click();
    await expect.poll(() => drawerOpen(page)).toBe(true);
    await page.goBack();
    await expect.poll(() => drawerOpen(page)).toBe(false);
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });

  test("the panel and its full view are a step each", async ({ page }) => {
    await openOnPhone(page);
    await page.getByTestId("places").click();
    await expect.poll(() => panelOpen(page)).toBe(true);
    await page.getByTestId("panel-tab-runs").click();
    await page.keyboard.press("Control+Shift+G");
    await expect(page.getByTestId("window")).toHaveClass(/\bpanel-max\b/);
    await page.goBack();
    await expect(page.getByTestId("window")).not.toHaveClass(/\bpanel-max\b/);
    await expect.poll(() => panelOpen(page)).toBe(true);
    await page.goBack();
    await expect.poll(() => panelOpen(page)).toBe(false);
    await expect(page.getByTestId("composer")).toBeVisible();
  });

  test("a jump back over several steps closes every screen over where it lands, in one go", async ({ page }) => {
    await openOnPhone(page);
    await page.getByTestId("places").click();
    await expect.poll(() => panelOpen(page)).toBe(true);
    await page.getByTestId("panel-tab-runs").click();
    await page.keyboard.press("Control+Shift+G");
    await expect(page.getByTestId("window")).toHaveClass(/\bpanel-max\b/);
    // a browser's long-press on Back picks an entry two steps down: the full view and the panel close back to chat
    await page.evaluate(() => history.go(-2));
    await expect(page.getByTestId("composer")).toBeVisible();
    await expect(page.getByTestId("window")).not.toHaveClass(/\bpanel-max\b/);
    await expect.poll(() => panelOpen(page)).toBe(false);
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });

  test("Settings opened from the drawer goes back to the chat it was opened over", async ({ page }) => {
    await openOnPhone(page);
    await page.getByTestId("menu").click();
    await page.getByTestId("nav-settings").click();
    await expect(page.locator("[data-testid^='settings-page-']")).toBeVisible();
    await page.goBack();
    await expect(page.locator("[data-testid^='settings-page-']")).toHaveCount(0);
    await expect(page.getByTestId("composer")).toBeVisible();
    await expect.poll(() => drawerOpen(page)).toBe(false);
  });

  test("a screen closed with its own button takes its entry with it", async ({ page }) => {
    await openOnPhone(page);
    const before = await entries(page);
    await page.getByTestId("menu").click();
    await expect.poll(() => entries(page)).toBe(before + 1);
    await page.getByTestId("drawer-scrim").click({ position: { x: 400, y: 400 } });
    await expect.poll(() => drawerOpen(page)).toBe(false);
    // the drawer's entry is gone: the next Back leaves the app from chat, not a step that does nothing
    await expect.poll(() => depth(page)).toBe(0);
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });

  test("a reload resets the open overlay steps over chat, and their entries go with them", async ({ page }) => {
    await openOnPhone(page);
    await page.getByTestId("menu").click();
    await expect.poll(() => drawerOpen(page)).toBe(true);
    // after reload the drawer is closed, so Back leaves directly from the base chat view
    await page.reload();
    await expect(page.getByTestId("composer")).toBeVisible();
    await expect.poll(() => drawerOpen(page)).toBe(false);
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });

  // FE-5: a full-screen overlay drawn by a component (not one of the store's screens) is a Back of its own: Back closes
  // it and leaves the screen under it, and only the next Back takes that screen off.
  test("Back closes a picture opened from the chat, and leaves the chat", async ({ page }) => {
    await page.goto("about:blank");
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-default").click();
    await expect(page.getByTestId("composer")).toBeVisible();
    await expect.poll(() => drawerOpen(page)).toBe(false);
    await page.getByTestId("timeline").getByTestId("media-image").first().click();
    await expect(page.getByTestId("lightbox")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("lightbox")).toHaveCount(0);
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });

  test("Back closes the terminal media viewer, and leaves the chat; its own Close takes its step with it", async ({ page }) => {
    await openOnPhone(page);
    await page.evaluate(() => { (window as any).__OMHER_RELAY__ = "wss://omher.example/relay"; });
    // the viewer as a file link in a terminal opens it (the same module instance the app uses)
    const open = () =>
      page.evaluate(async () => {
        // a dynamic import the spec's own transform leaves alone: the dev server's module, as the app loaded it
        const m = await (new Function("return import('/src/lib/termMedia.ts')")() as Promise<{ openDirectTermMediaViewer(b: Blob, n: string, k: string, s?: number): void }>);
        const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), (c) => c.charCodeAt(0));
        m.openDirectTermMediaViewer(new Blob([png], { type: "image/png" }), "dot.png", "image", png.length);
      });
    await open();
    const viewer = page.getByTestId("term-media-viewer");
    await expect(viewer).toBeFocused();
    const download = viewer.getByTestId("term-media-download");
    await expect(download).toHaveAttribute("download", "dot.png");
    await page.keyboard.press("Tab");
    await expect(download).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(viewer.getByTestId("term-media-close")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(download).toBeFocused();
    await download.dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await expect(viewer).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("term-media-viewer")).toHaveCount(0);
    await expect(page.getByTestId("composer")).toBeVisible();
    await open();
    await expect(page.getByTestId("term-media-viewer")).toBeVisible();
    await page.getByTestId("term-media-close").click();
    await expect(page.getByTestId("term-media-viewer")).toHaveCount(0);
    // the viewer's entry went with it: depth returns to 0 and the next Back leaves the app
    await expect.poll(() => depth(page)).toBe(0);
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });

  test("Back closes a subagent's session sheet, and leaves the chat", async ({ page }) => {
    await openOnPhone(page);
    await page.getByTestId("composer").fill("/delegate two lookups");
    await page.getByTestId("send").click();
    const card = page.getByTestId("fanout-card");
    await expect(card.getByTestId("subagent-row")).toHaveCount(2);
    await card.getByTestId("subagent-chat").first().click();
    await expect(page.getByTestId("subagent-chat-view")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("subagent-chat-view")).toHaveCount(0);
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });

  test("Back takes a plan node's session out of full screen, and leaves the node's detail in the panel", async ({ page }) => {
    await mock("mock.demo");
    await openOnPhone(page);
    await page.getByTestId("panel-button").click();
    await expect.poll(() => panelOpen(page)).toBe(true);
    if ((await page.getByTestId("panel-tab-runs").getAttribute("aria-selected")) !== "true") await page.getByTestId("panel-tab-runs").dispatchEvent("click");
    await showRunGraph(page);
    await page.locator('[data-testid="run-node"][data-node="code-colors"]').first().click();
    const session = page.getByTestId("run-session");
    await session.getByTestId("agent-chat-full").click();
    await expect(session).toHaveClass(/\bfull\b/);
    await page.goBack();
    await expect(session).not.toHaveClass(/\bfull\b/);
    await expect(page.getByTestId("run-drawer")).toBeVisible();
    expect(await panelOpen(page)).toBe(true);
    await page.goBack();
    await expect.poll(() => panelOpen(page)).toBe(false);
    await expect(page.getByTestId("composer")).toBeVisible();
  });

  test("Back closes the New bot sheet, and leaves the drawer it was opened from", async ({ page }) => {
    await page.goto("about:blank");
    await page.goto("/");
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.getByTestId("menu").click();
    await expect.poll(() => drawerOpen(page)).toBe(true);
    await botAdd(page).click();
    await expect(page.getByTestId("addbot-new")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("addbot-new")).toHaveCount(0);
    expect(await drawerOpen(page)).toBe(true);
    await page.goBack();
    await expect.poll(() => drawerOpen(page)).toBe(false);
    await expect(page.getByTestId("composer")).toBeVisible();
  });

  test("Back closes the Add bot list opened from the New bot sheet, and leaves the drawer it was opened from", async ({ page }) => {
    await page.goto("about:blank");
    await page.goto("/");
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.getByTestId("menu").click();
    await expect.poll(() => drawerOpen(page)).toBe(true);
    const drawerDepth = await depth(page);
    await botAdd(page).click();
    await expect(page.getByTestId("addbot-new")).toBeVisible();
    await expect.poll(() => depth(page)).toBe(drawerDepth + 1);
    await page.getByTestId("addbot-tab-here").click();
    await expect(page.getByTestId("addbot-list")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("addbot-list")).toHaveCount(0);
    expect(await drawerOpen(page)).toBe(true);
    await expect.poll(() => depth(page)).toBe(drawerDepth);
  });

  test("switching the Add bot surface between its views keeps its one entry", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.getByTestId("menu").click();
    await expect.poll(() => drawerOpen(page)).toBe(true);
    await botAdd(page).click();
    await expect(page.getByTestId("addbot-new")).toBeVisible();
    await expect.poll(() => depth(page)).toBeGreaterThan(0);
    const one = await depth(page);
    const length = await entries(page);
    await page.getByTestId("addbot-tab-here").click();
    await expect(page.getByTestId("addbot-list")).toBeVisible();
    await page.waitForTimeout(300);
    expect(await depth(page)).toBe(one);
    await page.getByTestId("addbot-new-open").click();
    await expect(page.getByTestId("addbot-new")).toBeVisible();
    // let any pop and push from the swap land before reading the history
    await page.waitForTimeout(300);
    expect(await depth(page)).toBe(one);
    expect(await entries(page)).toBe(length);
    await page.goBack();
    await expect(page.getByTestId("addbot-new")).toHaveCount(0);
    expect(await drawerOpen(page)).toBe(true);
  });
});

test("a desktop's New bot dialog keeps no entry of its own", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(botAdd(page)).toBeVisible();
  const before = await entries(page);
  await botAdd(page).click();
  await expect(page.getByTestId("addbot-new")).toBeVisible();
  expect(await entries(page)).toBe(before);
});

test("a desktop's Add bot list keeps no entry of its own", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(botAdd(page)).toBeVisible();
  const before = await entries(page);
  await botAdd(page).click();
  await page.getByTestId("addbot-tab-here").click();
  await expect(page.getByTestId("addbot-list")).toBeVisible();
  expect(await entries(page)).toBe(before);
});

test("a desktop's picture keeps no entry of its own", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByTestId("bot-default").click();
  const before = await entries(page);
  await page.getByTestId("timeline").getByTestId("media-image").first().click();
  await expect(page.getByTestId("lightbox")).toBeVisible();
  expect(await entries(page)).toBe(before);
});

test("a desktop keeps no entries of its own", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("composer")).toBeVisible();
  const before = await entries(page);
  await page.getByTestId("places").click();
  await expect.poll(() => panelOpen(page)).toBe(true);
  await page.getByTestId("nav-settings").click();
  await expect(page.locator("[data-testid^='settings-page-']")).toBeVisible();
  expect(await entries(page)).toBe(before);
});
