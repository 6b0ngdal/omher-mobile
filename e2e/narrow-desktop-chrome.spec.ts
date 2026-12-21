// Desktop untouched + dynamic phone palette parity: desktop (>=700px) keeps its upstream palette, icon-only footer,
// 10px composer, and square-rounded send button untouched, while phone (<700px) dynamically inherits the desktop's
// computed surface hierarchy and bubble colors with circular send button and zero frosted glass.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { toChat } from "./narrow-check";
import { mock } from "./term-find-helpers";

/** What makes a control look the way it does, its size aside (the fill as seen, through a transparent box). */
const LOOK = ["borderTopLeftRadius", "borderTopRightRadius", "backgroundColor", "borderTopWidth", "borderBottomWidth", "boxShadow", "backdropFilter"] as const;

async function look(page: Page, sel: string) {
  return page.evaluate(
    ({ sel, LOOK }) => {
      const e = [...document.querySelectorAll<HTMLElement>(sel)].find((x) => x.getBoundingClientRect().width > 0);
      if (!e) return null;
      const cs = getComputedStyle(e) as unknown as Record<string, string>;
      // the fill as seen: a transparent box shows the first fill under it
      let fill = cs.backgroundColor;
      for (let n = e.parentElement; fill === "rgba(0, 0, 0, 0)" && n; n = n.parentElement) fill = getComputedStyle(n).backgroundColor;
      return { ...Object.fromEntries(LOOK.map((p) => [p, cs[p]])), backgroundColor: fill };
    },
    { sel, LOOK: [...LOOK] },
  );
}

async function desk(browser: Browser, theme: "dark" | "light") {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await page.addInitScript((th) => localStorage.setItem("omher.theme", th), theme);
  await page.goto("/");
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await page.waitForTimeout(500);
  return page;
}
async function phone(browser: Browser, theme: "dark" | "light") {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, colorScheme: theme });
  const page = await ctx.newPage();
  await page.addInitScript((th) => localStorage.setItem("omher.theme", th), theme);
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
  await page.waitForTimeout(500);
  return page;
}

const SHAPE = (x: Record<string, string> | null) =>
  x && { borderTopLeftRadius: x.borderTopLeftRadius, borderTopRightRadius: x.borderTopRightRadius, borderTopWidth: x.borderTopWidth, borderBottomWidth: x.borderBottomWidth, backdropFilter: x.backdropFilter };

for (const theme of ["dark", "light"] as const) {
  test.describe(theme, () => {
    test.beforeEach(async () => {
      await mock("mock.reset");
      await mock("mock.demo");
    });

    test("the drawer inherits desktop surface and search styling while desktop sidebar stays untouched", async ({ browser }) => {
      const d = await desk(browser, theme);
      const p = await phone(browser, theme);
      await p.getByTestId("menu").click();
      await p.waitForTimeout(500);
      const dSide = await look(d, ".side");
      const pSide = await look(p, ".side-wrap");
      expect(dSide, "desktop sidebar is visible").not.toBeNull();
      expect(pSide, "phone drawer is visible").not.toBeNull();
      // the desktop view keeps its own --side; the phone's drawer takes OMHER Desktop 1.3.6's (app/app.css)
      expect(dSide!.backgroundColor, "desktop sidebar keeps its --side").toBe(theme === "light" ? "rgb(247, 245, 248)" : "rgb(18, 16, 20)");
      expect(pSide!.backgroundColor, "phone drawer takes 1.3.6's --side").toBe(theme === "light" ? "rgb(245, 246, 248)" : "rgb(19, 20, 24)");
      expect(pSide!.backdropFilter, "phone drawer keeps no frosted glass").toBe("none");

      const dSearch = await look(d, ".search");
      const pSearch = await look(p, ".search");
      expect(dSearch, "desktop search is visible").not.toBeNull();
      expect(pSearch, "phone drawer search (.search) is visible").not.toBeNull();
      expect(pSearch!.backdropFilter, "phone drawer search keeps no frosted glass").toBe("none");

      const deskNames = await d.locator(".foot-row .nav.nav-i .vh").evaluateAll((es) => es.filter((e) => e.getBoundingClientRect().width > 2).length);
      expect(deskNames, "desktop sidebar keeps icon-only footer").toBe(0);
    });

    test("the page header, its buttons and the panel's tabs keep clean flat shapes with no frosted glass", async ({ browser }) => {
      const d = await desk(browser, theme);
      await d.getByTestId("bot-kami").click();
      await expect(d.getByTestId("panel-button")).toBeVisible();
      const p = await phone(browser, theme);
      await toChat(p);
      for (const [ps, ds] of [
        [".main > .head > .head-right", ".main > .head > .head-right"],
        [".head .who-btn", ".head .who-btn"],
        [".menu-b", "[data-testid='panel-button']"],
        ["[data-testid='panel-button']", "[data-testid='panel-button']"],
      ] as [string, string][]) {
        expect(SHAPE(await look(p, ps)), ps).toEqual(SHAPE(await look(d, ds)));
      }
      await d.getByTestId("panel-button").click();
      await expect(d.getByTestId("panel-tabs")).toBeVisible();
      await p.getByTestId("panel-button").click();
      await expect(p.getByTestId("panel-tabs")).toBeVisible();
      for (const [ps, ds] of [
        ["[data-testid='panel-tabs']", "[data-testid='panel-tabs']"],
      ] as const) {
        expect(SHAPE(await look(p, ps)), ps).toEqual(SHAPE(await look(d, ds)));
      }
      await expect(p.getByTestId("panel-bot-head")).toBeVisible();
      const [pTab, pTabs] = await Promise.all([look(p, ".pn-tab.on"), look(p, "[data-testid='panel-tabs']")]);
      expect(pTab!.backgroundColor, ".pn-tab.on transparent over panel tabs").toBe(pTabs!.backgroundColor);
    });

    test("the chat's composer and bubbles keep desktop untouched while the phone draws OMHER Desktop 1.3.6's card, disc and bubble", async ({ browser }) => {
      const d = await desk(browser, theme);
      await d.getByTestId("bot-kami").click();
      await expect(d.locator(".composer")).toBeVisible();
      await d.waitForTimeout(400);
      const p = await phone(browser, theme);
      await toChat(p);
      await expect(p.locator(".composer")).toBeVisible();
      await p.waitForTimeout(400);
      const [pComp, dComp, pSend, dSend, pUser, dUser] = await Promise.all([
        look(p, ".composer"),
        look(d, ".composer"),
        look(p, ".composer .send"),
        look(d, ".composer .send"),
        look(p, ".msg.u .b"),
        look(d, ".msg.u .b"),
      ]);
      expect(dComp!.borderTopLeftRadius, "desktop composer keeps 10px radius").toBe("10px");
      expect(dSend!.borderTopLeftRadius, "desktop send keeps 6px radius").toBe("6px");
      expect(dUser!.backgroundColor, "desktop user bubble has computed fill").not.toBe("rgba(0, 0, 0, 0)");

      // owner, 2026-12-12: no rounding of the phone's own, the desktop's corners; 2026-12-17: the desktop a phone
      // follows is OMHER Desktop 1.3.6 (app/phone-desktop.css), whose message card is 16px and whose send is a disc
      expect(pComp!.borderTopLeftRadius, "phone composer takes 1.3.6's 16px card").toBe("16px");
      expect(pComp!.backdropFilter, "phone composer keeps no blur").toBe("none");
      expect(pSend!.borderTopLeftRadius, "phone send is 1.3.6's disc").toBe("999px");
      // your bubble in 1.3.6's --bub-me (app/app.css), its hairline rim on top
      expect(pUser!.backgroundColor, "phone user bubble takes 1.3.6's --bub-me").toBe(theme === "light" ? "rgb(238, 233, 242)" : "rgb(35, 34, 43)");
    });
  });
}
