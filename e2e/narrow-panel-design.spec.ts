// The phone's right panel and pages as one design (app/phone-panel.css): a finger-sized tab row with every word,
// one row of another app's session that opens its actions instead of a button on every row, a node's session
// without boxes inside boxes, and a bot's facts that stay inside their group.
import { expect, test } from "@playwright/test";
import { go, setup, showRunGraph, toChat } from "./narrow-check";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

test("the panel's tabs are 44px tall and each says its word", async ({ page }) => {
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await expect(page.getByTestId("details")).toBeVisible();
  const tabs = await page.locator('[data-testid^="panel-tab-"]').evaluateAll((es) =>
    es.map((e) => ({ h: e.getBoundingClientRect().height, word: (e.textContent ?? "").trim() })),
  );
  expect(tabs.length).toBeGreaterThan(4);
  for (const t of tabs) {
    expect(t.h).toBeGreaterThanOrEqual(44);
    expect(t.word.length).toBeGreaterThan(0);
  }
});

test("no 'Reply there' button on every row: a tap on the row opens its actions", async ({ page }) => {
  await setup(page);
  await toChat(page);
  await page.getByTestId("places").click();
  const rows = page.getByTestId("details-panel").getByTestId("where-row");
  await expect(rows).toHaveCount(4);
  await expect(page.getByTestId("where-reply")).toHaveCount(0);
  await rows.nth(1).locator("button.ew-ss").click();
  await expect(page.getByTestId("where-reply")).toHaveCount(1);
  await expect(page.getByTestId("where-open")).toHaveCount(1);
  const b = (await page.getByTestId("where-reply").boundingBox())!;
  expect(b.height).toBeGreaterThanOrEqual(44);
});

test("a plan node's detail has no box inside a box", async ({ page }) => {
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-runs").dispatchEvent("click");
  await showRunGraph(page);
  await expect(page.getByTestId("run-graph")).toBeVisible();
  await page.getByTestId("run-node").nth(1).click();
  const drawer = page.getByTestId("run-drawer");
  await expect(drawer).toBeVisible();
  const boxed = await drawer.evaluate((root) =>
    [...root.querySelectorAll<HTMLElement>("*")]
      .filter((e) => {
        const cs = getComputedStyle(e);
        const r = e.getBoundingClientRect();
        const side = (w: string, s: string) => parseFloat(w) > 0 && s !== "none" && s !== "hidden";
        return (
          r.width > 0 &&
          side(cs.borderTopWidth, cs.borderTopStyle) &&
          side(cs.borderRightWidth, cs.borderRightStyle) &&
          side(cs.borderBottomWidth, cs.borderBottomStyle) &&
          side(cs.borderLeftWidth, cs.borderLeftStyle) &&
          // a code block keeps its own box, a 1:1 mark (an avatar ring) is not a box, and a button is the desktop's
          // control as the desktop draws it (narrow-desktop-chrome.spec.ts), not a card in a card
          e.tagName !== "PRE" &&
          e.tagName !== "BUTTON" &&
          r.width !== r.height
        );
      })
      .map((e) => `${e.tagName}.${String(e.className).slice(0, 30)}`),
  );
  expect(boxed).toEqual([]);
});

test("a bot's facts stay inside their group, and Settings has two ways out, not three", async ({ page }) => {
  await setup(page);
  await go(page, "nav-settings");
  await page.getByTestId("settings-nav-bot-kami").click();
  await page.waitForTimeout(600);
  const out = await page.evaluate(() => {
    const f = document.querySelector<HTMLElement>(".be-facts");
    if (!f) return ["no facts"];
    const box = f.getBoundingClientRect();
    return [...f.querySelectorAll<HTMLElement>("*")].filter((e) => e.getBoundingClientRect().right > box.right + 0.5).map((e) => e.className);
  });
  expect(out).toEqual([]);
  await expect(page.locator(".st-x")).toBeHidden();
  await expect(page.getByTestId("page-back")).toBeVisible();
});

// The note under a bot's places says what a finger does on a phone: there is no ↗ on a row there (a tap opens the
// row's actions), so the note does not point at one.
test("the note under a bot's places names the phone's tap, not a ↗ the phone does not draw", async ({ page }) => {
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await expect(page.getByTestId("details")).toBeVisible();
  if ((await page.getByTestId("panel-tab-details").getAttribute("aria-selected")) !== "true") await page.getByTestId("panel-tab-details").click();
  const note = page.getByTestId("where-note");
  await expect(note).toBeVisible();
  await expect(note).not.toContainText("↗");
});

test("the relay offers a web thread, keeps Slack reply and hides unsupported app links", async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "mock" }));
  await setup(page);
  await toChat(page);
  const links: string[] = [];
  await page.exposeFunction("recordOpenedLink", (url: string) => links.push(url));
  await page.evaluate(() => {
    window.open = url => {
      void (window as unknown as { recordOpenedLink(url: string): void }).recordOpenedLink(String(url));
      return null;
    };
  });
  await page.getByTestId("places").click();
  const panel = page.getByTestId("details-panel");
  const slack = panel.locator('[data-session="slack-og-dev-502"]');
  const discord = panel.locator('[data-session="discord-cron-openmaus"]');
  await discord.locator("button.ew-ss").click();
  await discord.getByTestId("where-open").click();
  await expect.poll(() => links).toEqual(["https://discord.com/channels/1/2"]);
  await expect(slack).toContainText("#og-dev");
  await slack.locator("button.ew-ss").click();
  await expect(slack.getByTestId("where-open")).toHaveCount(0);
  await expect(page.getByTestId("reply-chip")).toHaveText("#og-dev · thread");
  await expect(page.getByTestId("composer")).toHaveValue("");
  expect(links).toHaveLength(1);
});

test("the relay bot page displays Slack's location without a dead link", async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "mock" }));
  await setup(page);
  await toChat(page);
  await page.getByTestId("places").click();
  await page.getByTestId("details-edit").click();
  const rows = page.getByTestId("bp-away");
  const slack = rows.filter({ hasText: "#og-dev" });
  await expect(slack).toBeVisible();
  await expect(slack.getByRole("link")).toHaveCount(0);
  await expect(rows.filter({ hasText: "#cron" }).getByRole("link")).toHaveAttribute("href", "https://discord.com/channels/1/2");
});
