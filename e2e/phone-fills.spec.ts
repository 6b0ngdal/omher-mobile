// What a phone draws at rest: a switch is a pill (its corners half its height), and the chat's pinned question and
// its arrows to the person's own messages are text and icons over the page, with no grey box behind them (a grey
// 44px square reads as a hard block; DESIGN.md, layer 2). A press may still light them.
import { expect, test, type Page } from "@playwright/test";
import { go, toChat } from "./narrow-check";
import { mock } from "./term-find-helpers";

const ASK = "Walk me through the whole retry design, every piece of it";
const LONG = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: the retry layer keeps one budget per upstream and backs off with jitter.`).join("\n\n");
const clear = (v: string) => v === "rgba(0, 0, 0, 0)" || v === "transparent";

test.beforeEach(() => mock("mock.reset"));

for (const theme of ["dark", "light"] as const) {
  test.describe(`412px ${theme}`, () => {
    test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, colorScheme: theme });

    async function open(page: Page) {
      await page.addInitScript((th) => localStorage.setItem("omher.theme", th), theme);
      await page.goto("/");
      await expect(page.getByTestId("menu")).toBeVisible();
    }

    test("every switch in Settings is a pill", async ({ page }) => {
      test.setTimeout(240_000);
      await open(page);
      await go(page, "nav-settings");
      const navs = await page.locator('[data-testid^="settings-nav-"]').evaluateAll((es) => es.map((e) => e.getAttribute("data-testid") as string));
      let seen = 0;
      for (const n of navs) {
        // each section from a fresh Settings
        await page.goto("/");
        await go(page, "nav-settings");
        await page.getByTestId(n).click();
        await page.waitForTimeout(250);
        const sw = await page.locator('[role="switch"]').evaluateAll((es) =>
          es
            .filter((e) => (e as HTMLElement).offsetParent)
            .map((e) => ({ h: e.getBoundingClientRect().height, r: parseFloat(getComputedStyle(e).borderTopLeftRadius) })),
        );
        for (const s of sw) expect(s.r, `${n}: corner against half the height`).toBeGreaterThanOrEqual(s.h / 2 - 0.5);
        seen += sw.length;
      }
      expect(seen).toBeGreaterThan(0);
    });

    test("the drawer's GitHub mark stays reachable with a 44px touch target, with no GitHub row under it", async ({ page }) => {
      // a signed-in GitHub account: the desktop adds a GitHub row (ghdash-open); the phone keeps only the Tasks row's mark
      await page.addInitScript(() => {
        localStorage.setItem("omher.tasks", JSON.stringify({ source: "github", scope: "repo", pins: [], folders: {}, accounts: [{ host: "github.com", login: "example", color: "#4c8dff" }] }));
        (window as unknown as Record<string, unknown>).__omherTasks = {
          status: { github: { installed: true, signed_in: true }, gitlab: { installed: false, signed_in: false } },
          items: {},
          gh: { installed: true, accounts: [{ host: "github.com", login: "example", active: true, state: "success", scopes: ["repo"] }], me: {}, dash: {}, dashFail: {} },
        };
      });
      await open(page);
      await page.getByTestId("menu").click();
      const mark = page.getByTestId("tasks-bar-github");
      await expect(mark).toBeVisible();
      await expect(page.getByTestId("ghdash-open")).toHaveCount(0);
      const box = (await mark.boundingBox())!;
      expect(box.height, "GitHub drawer mark meets 44px touch height").toBeGreaterThanOrEqual(44);
    });

    test("the pinned question and its arrows have no grey box", async ({ page }) => {
      await open(page);
      await toChat(page);
      await mock("mock.answer", { bot: "kami", text: LONG });
      await page.getByTestId("composer").fill(ASK);
      await page.getByTestId("send").tap();
      await expect(page.getByTestId("timeline").getByText("Paragraph 40:")).toBeVisible();
      await expect(page.getByTestId("stop")).toHaveCount(0);
      await page.getByTestId("composer").blur();
      const pin = page.getByTestId("pinned-own");
      await expect(pin).toBeVisible();
      const fills = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".tl-pin-t, .tl-own-step")].map((e) => ({ cls: e.className, bg: getComputedStyle(e).backgroundColor })),
      );
      expect(fills.length).toBeGreaterThan(1);
      expect(fills.filter((f) => !clear(f.bg))).toEqual([]);
    });
  });
}

// Settings on a phone: a row's choices sit under its title and hint, on one line (a choice of three or more across
// the row), so neither the title nor the choices wrap; the controls are outlined, not filled grey. The chat header's model button too.
for (const width of [412, 360]) {
  test.describe(`settings ${width}px`, () => {
    test.use({ viewport: { width, height: 915 }, isMobile: true, hasTouch: true, colorScheme: "light" });

    test("choices sit under their titles on one line, and no control is filled grey", async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem("omher.theme", "light");
        localStorage.setItem("omher.lang", "ko");
      });
      await page.goto("/");
      await toChat(page);
      expect(clear(await page.getByTestId("model-pill").evaluate((e) => getComputedStyle(e).backgroundColor)), "the model button").toBe(true);
      await go(page, "nav-settings");
      await page.getByTestId("settings-nav-general").click();
      await page.waitForTimeout(400);
      const rows = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".st-row")]
          .filter((e) => e.offsetParent && e.querySelector(".st-v .mseg"))
          .map((e) => {
            const title = e.querySelector<HTMLElement>(".st-k b")!;
            const seg = e.querySelector<HTMLElement>(".st-v .mseg")!;
            const bs = [...seg.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
            return {
              title: title.textContent,
              n: bs.length,
              lines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight)),
              segRows: new Set(bs.map((b) => Math.round(b.top))).size,
              under: seg.getBoundingClientRect().top >= title.getBoundingClientRect().bottom,
              // the room the title's words keep when its choice sits on its line
              words: e.querySelector<HTMLElement>(".st-k")!.getBoundingClientRect().width,
            };
          }),
      );
      expect(rows.length).toBeGreaterThan(3);
      for (const r of rows) {
        expect(r.segRows, `${r.title}: its choices on one line`).toBe(1);
        // 2026-12-06: a choice of three or more sits under its title; a two-option choice sits on the title's line
        // where the words keep 200px, else under it
        if (r.n >= 3) expect(r.under, `${r.title}: its choices under it`).toBe(true);
        else if (!r.under) expect(r.words, `${r.title}: beside its title, the words keep 200px`).toBeGreaterThanOrEqual(200);
        if (r.n >= 3) expect(r.lines, `${r.title}: one line`).toBe(1);
      }
      const seg = await page.locator(".st-row .mseg").first().evaluate((e) => {
        const cs = getComputedStyle(e);
        return { bg: cs.backgroundColor, shadow: cs.boxShadow };
      });
      expect(clear(seg.bg), "segmented tracks drop resting grey fill on a phone").toBe(true);
      expect(seg.shadow, "segmented tracks keep a hairline outline").not.toBe("none");
      await page.getByTestId("menu").click();
      await page.waitForTimeout(350);
      const moreBg = await page.getByTestId("bot-more-kami").evaluate((e) => getComputedStyle(e).backgroundColor);
      expect(clear(moreBg), "drawer bot-more icon drops resting grey fill on touch screens").toBe(true);
    });
  });
}
