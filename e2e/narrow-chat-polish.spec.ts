// The phone's chat, held to its design (a 412px window with a finger): a bubble reads the whole column (no face beside
// it, no copy button in its way), the message bar has one filled button and 44px targets, a terminal's header is the
// 48px every page has, and its key row is the desktop's 30px keys, each in a 44px ring, with a fade where more are to
// scroll to.
// Shots: OMHER_SHOTS=<dir> -> chat-polish-*.png
import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { mock, openApp } from "./term-find-helpers";
import { go, mockOp, setup, toChat } from "./narrow-check";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
const SHOTS = process.env.OMHER_SHOTS || "";

test.beforeEach(() => mock("mock.reset"));

test("a bot's answer bubble has the column's width, and the message bar's buttons are the desktop's, each reached by a 44px ring", async ({ page }) => {
  test.setTimeout(60_000);
  await mockOp("mock.demo");
  await setup(page);
  await toChat(page);
  const answer = page.getByTestId("bubble-bot").last().locator(".b");
  await expect(answer).toBeVisible();
  const w = await answer.evaluate((e) => {
    const cs = getComputedStyle(e);
    return e.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  });
  expect(w, "the text column of an answer at 412px").toBeGreaterThanOrEqual(340);
  // the phone's 12px side padding each side (DESIGN.md), and no copy button or face taking room beside it
  const box = (await answer.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(11);
  expect(box.x + box.width).toBeLessThanOrEqual(412 - 11);

  const bar = await page.getByTestId("composer-box").evaluate((bar) => {
    const fills = [...bar.querySelectorAll("button")]
      .filter((b) => b.getBoundingClientRect().width > 0)
      .filter((b) => {
        const c = getComputedStyle(b);
        return c.backgroundColor !== "rgba(0, 0, 0, 0)" && c.backgroundColor !== "transparent";
      });
    // icon buttons are drawn at 26px and every button in the bar is reached 21px from its center (44px touch target)
    const small = [...bar.querySelectorAll("button")]
      .filter((b) => b.getBoundingClientRect().width > 0)
      .filter((b) => {
        const r = b.getBoundingClientRect();
        const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
        const iconOnly = b.matches(".att-plus, .send");
        const drawn = iconOnly ? Math.round(r.width) === 26 && Math.round(r.height) === 26 : Math.round(r.height) >= 26;
        const hits = [[cx - 21, cy], [cx + 21, cy], [cx, cy - 21], [cx, cy + 21]].every(([x, y]) => b.contains(document.elementFromPoint(x, y)));
        return !drawn || !hits;
      })
      .map((b) => b.getAttribute("data-testid"));
    return { fills: fills.map((b) => b.getAttribute("data-testid")), small };
  });
  expect(bar.fills, "filled buttons in the message bar").toEqual(["send"]);
  expect(bar.small, "buttons not drawn at 26px or not reached 21px out").toEqual([]);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, "chat-polish-chat.png") });
  }
});

type W = { __omherSessions: { startTerminal(agent: string, cwd?: string): string | null } };

test("a terminal's header is 48px, and its keys are drawn 30px in 44px rings with a fade at the end", async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
  const head = page.getByTestId("header");
  await expect(head).toBeVisible();
  await expect(page.getByTestId("session-status")).toBeVisible();
  expect((await head.boundingBox())!.height).toBe(48);
  const keys = page.getByTestId("term-keys");
  await expect(keys).toBeVisible();
  // each key in view is the desktop's 30px control (--ctl-md), and a finger 21px above or below its centre still
  // reaches it: the 44px ring
  const drawn = await keys.locator("button").evaluateAll((bs) =>
    bs
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.left >= 0 && r.right <= innerWidth;
      })
      .map((b) => {
        const r = b.getBoundingClientRect();
        const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
        const ring = [cy - 21, cy + 21].every((y) => b.contains(document.elementFromPoint(cx, y)));
        return `${Math.round(r.height)} ${ring ? "ring" : "no ring"}`;
      }),
  );
  expect(drawn.length).toBeGreaterThan(0);
  expect([...new Set(drawn)]).toEqual(["30 ring"]);
  // more keys wait past the edge: the row fades there, and stops fading once it is scrolled to the end
  await expect(keys).not.toHaveClass(/\bend\b/);
  await keys.evaluate((e) => (e.scrollLeft = e.scrollWidth));
  await expect(keys).toHaveClass(/\bend\b/);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, "chat-polish-terminal.png") });
  }
});

// The header's material reads where blur is not drawn too: the page colour at 88% or more, so the text that scrolls
// under it is a shade and never a second line of words over the title.
test("the chat header's material is opaque enough to read over what scrolls under it", async ({ page }) => {
  await mockOp("mock.demo");
  await setup(page);
  await toChat(page);
  // "rgba(r, g, b, a)" or, from color-mix, "color(srgb r g b / a)"; no alpha written is 1
  const alpha = await page.getByTestId("header").evaluate((h) => {
    const bg = getComputedStyle(h).backgroundColor;
    const slash = /\/\s*([\d.]+)\s*\)$/.exec(bg);
    if (slash) return parseFloat(slash[1]);
    const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/.exec(bg);
    return rgba ? parseFloat(rgba[1]) : 1;
  });
  expect(alpha).toBeGreaterThanOrEqual(0.88);
});

test("a settings page header stays 48px even with its hidden close slot", async ({ page }) => {
  await openApp(page);
  await go(page, "nav-settings");
  const head = page.getByTestId("header");
  await expect(head).toBeVisible();
  expect((await head.boundingBox())!.height).toBe(48);
});
