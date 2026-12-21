// DESIGN.md, arrangement rule 3: on a phone a popover taller than half the screen opens as a bottom sheet over the one
// scrim; a short one stays where its trigger is, and the desktop never turns one into a sheet.
import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./term-find-helpers";
import { mockOp } from "./narrow-check";

async function modelMenu(page: Page) {
  await openApp(page, { theme: "dark" });
  if (await page.locator(".window.narrow").count()) {
    if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
  }
  await page.getByTestId("bot-kami").click();
  await page.waitForTimeout(350);
  await page.getByTestId("model-pill").click();
  const pop = page.locator(".mp-pop");
  await expect(pop).toBeVisible();
  await page.waitForTimeout(400); // its entrance
  return pop;
}

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the model menu, taller than half the screen, is a sheet at the screen's foot over the scrim", async ({ page }) => {
    const pop = await modelMenu(page);
    await expect(pop).toHaveAttribute("data-sheet", "");
    const b = (await pop.boundingBox())!;
    expect(Math.round(b.x)).toBe(0);
    expect(Math.round(b.width)).toBe(390);
    expect(Math.round(b.y + b.height)).toBe(844);
    expect(b.height).toBeLessThanOrEqual(844 * 0.85 + 1);
    // the one scrim lies behind it and in front of the page
    const scrim = page.locator(".ui-pop-scrim");
    await expect(scrim).toBeVisible();
    expect(await scrim.evaluate((e) => getComputedStyle(e).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    expect(await page.evaluate(() => (document.elementFromPoint(195, 20) as HTMLElement | null)?.className)).toContain("ui-pop-scrim");
    // nothing in it runs past the screen's sides: the provider chips that a 320px popover cut now fit or scroll
    const past = await pop.evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>("*")].filter((e) => {
        const r = e.getBoundingClientRect();
        if (r.width < 1) return false;
        const scroller = e.closest<HTMLElement>("[data-scroll], .mp-chips, .mseg");
        return !scroller && (r.right > innerWidth + 1 || r.left < -1);
      }).length,
    );
    expect(past).toBe(0);
    // a tap on the scrim closes it
    await page.mouse.click(195, 20);
    await expect(pop).toHaveCount(0);
  });

  test("the model sheet paints above the chat connect block without text overlap", async ({ page }) => {
    await openApp(page, { theme: "dark" });
    await mockOp("mock.ready", { bot: "friren", ok: false });
    try {
      if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
      await page.waitForTimeout(350);
      await page.getByTestId("bot-friren").click();
      await page.waitForTimeout(350);
      const cn = page.getByTestId("connect-block");
      await expect(cn).toBeVisible();
      await page.getByTestId("model-pill").click();
      const pop = page.locator(".mp-pop");
      await expect(pop).toBeVisible();
      await page.waitForTimeout(400);
      await expect(pop).toHaveAttribute("data-sheet", "");
      const box = (await cn.boundingBox())!;
      const hit = await page.evaluate(
        ([x, y]) => {
          const el = document.elementFromPoint(x, y);
          return !!el && !!el.closest(".mp-pop, .ui-pop-scrim");
        },
        [box.x + box.width / 2, box.y + box.height / 2] as const,
      );
      expect(hit, "model sheet covers connect-block instead of connect-block bleeding through").toBe(true);
    } finally {
      await mockOp("mock.reset");
    }
  });
});

test.describe("on the desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the model menu stays a popover under its button", async ({ page }) => {
    const pop = await modelMenu(page);
    await expect(pop).not.toHaveAttribute("data-sheet", "");
    await expect(page.locator(".ui-pop-scrim")).toHaveCount(0);
    const pill = (await page.getByTestId("model-pill").boundingBox())!;
    const b = (await pop.boundingBox())!;
    expect(b.y).toBeGreaterThan(pill.y + pill.height);
    expect(b.width).toBeLessThan(400);
  });
});

// Add bot › New bot opens as a small list and grows in place when New bot is pressed: the sheet rule is measured again
// as a popover grows. A popover is its own surface: its words never take the case or the tracking of the header it
// opens from (the bots' header), and a long gallery scrolls its rows whole, never squeezing them on top of each other.
async function newBot(page: Page) {
  await mockOp("mock.templates", { omh: "ok", many: true });
  await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
  await page.goto("/");
  await page.waitForTimeout(600);
  if (await page.locator(".window.narrow").count()) {
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
  }
  await page.getByTestId("bot-add").click();
  await expect(page.getByTestId("addbot-new")).toBeVisible();
  await expect(page.getByTestId("addbot-template-channel-watch")).toBeVisible();
  await page.waitForTimeout(400);
}
const rowsApart = (page: Page) =>
  page.getByTestId("addbot-gallery").evaluate((g) => {
    // a chip is squeezed when its words run past its box, or when it lies over another chip (its 44px ring, a
    // transparent ::before, is counted by scrollHeight and is not the chip: phone-touch.css)
    const chips = [...g.querySelectorAll<HTMLElement>(".nb-chip")];
    const boxes = chips.map((e) => e.getBoundingClientRect());
    const range = document.createRange();
    return chips.flatMap((e, i) => {
      range.selectNodeContents(e);
      const t = range.getBoundingClientRect();
      const b = boxes[i];
      const cut = t.height > 0 && (t.top < b.top - 1 || t.bottom > b.bottom + 1);
      const over = boxes.some((o, j) => j !== i && Math.min(b.right, o.right) - Math.max(b.left, o.left) > 1 && Math.min(b.bottom, o.bottom) - Math.max(b.top, o.top) > 1);
      return cut || over ? [`chip ${i} squeezed`] : [];
    });
  });
const caption = (page: Page) => page.getByTestId("addbot-mirror").evaluate((e) => [getComputedStyle(e).textTransform, getComputedStyle(e).letterSpacing]);

test.describe("Add bot's New bot", () => {
  test.afterEach(() => mockOp("mock.reset"));

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
    test("opens as a bottom sheet, its chips whole and its words in the body's case", async ({ page }) => {
      await newBot(page);
      const box = (await page.locator(".nb-dlg").boundingBox())!;
      expect(Math.round(box.width)).toBe(412);
      expect(box.y + box.height).toBeGreaterThanOrEqual(910);
      expect(await rowsApart(page)).toEqual([]);
      expect(await caption(page)).toEqual(["none", "normal"]);
    });
  });

  test.describe("on the desktop", () => {
    test.use({ viewport: { width: 1280, height: 820 } });
    test("keeps its rows whole and its words in the body's case", async ({ page }) => {
      await newBot(page);
      expect(await rowsApart(page)).toEqual([]);
      expect(await caption(page)).toEqual(["none", "normal"]);
    });
  });
});

// A row menu (a bot's, a terminal's, a folder's) is placed from its real size: its rows on a phone are a finger tall,
// so a menu opened low on the screen moves up until its last row is inside.
test.describe("a terminal row's menu on a phone", () => {
  test.use({ viewport: { width: 412, height: 700 }, isMobile: true, hasTouch: true });
  test("opened from a low row, it stays inside the screen", async ({ page }) => {
    await page.goto("/");
    await page.waitForTimeout(600);
    type W = { __omherSessions: { startTerminal(agent: string, cwd?: string): string | null } };
    const sid = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
    await page.waitForTimeout(800);
    if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId(`session-${sid}`).getByTestId("session-more").click();
    const menu = page.getByTestId("session-row-menu");
    await expect(menu).toBeVisible();
    const b = (await menu.boundingBox())!;
    expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.y + b.height).toBeLessThanOrEqual(700);
  });
});

// An icon button keeps the desktop's drawn size on a phone: open, its fill is the desktop's 24px square, and a 44px ring
// around it takes the finger; never a 44px gray block (DESIGN.md, layer 2).
test.describe("the bots' + on a phone", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  test("is drawn at the desktop's size and reached 21px each way", async ({ page }) => {
    await page.goto("/");
    await page.waitForTimeout(600);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    const plus = page.getByTestId("bot-add");
    expect(await plus.evaluate((e) => {
      const r = e.getBoundingClientRect();
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const reach = [[cx - 21, cy], [cx + 21, cy], [cx, cy - 21], [cx, cy + 21]].every(([x, y]) => e.contains(document.elementFromPoint(x, y)));
      return [Math.round(r.width), reach];
    })).toEqual([26, true]);
    await plus.click();
    await expect(plus).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("addbot-new")).toBeVisible();
  });
});

test.describe("new terminal + sheet and touch resizing on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("opening a second terminal via header + and folder + keeps the bottom sheet on screen", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.lang", "ko");
      localStorage.setItem("omher.theme", "light");
      localStorage.removeItem("omher.sessions.recent");
      localStorage.removeItem("omher.sessions.open");
      (window as unknown as { __omherMockAgents?: string[] }).__omherMockAgents = [
        "claude", "codex", "omh", "omo", "agy", "grok", "gemini", "qwen", "opencode", "aider", "goose", "amp", "droid",
      ];
    });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.waitForTimeout(400);

    // Open drawer and start a first terminal via empty-state "+ 새 터미널"
    if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("session-start").click();
    const pop = page.locator(".ss-pop");
    await expect(pop).toBeVisible();
    await expect(pop).toHaveAttribute("data-sheet", "");
    await page.getByTestId("session-agent-shell").click();
    await page.waitForTimeout(500);

    // Re-open drawer and tap the header "+" button (inside .side-sh-row)
    if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("session-new").click();
    await expect(pop).toBeVisible();
    await page.waitForTimeout(350);
    await expect(pop).toHaveAttribute("data-sheet", "");
    const b1 = (await pop.boundingBox())!;
    expect(b1.y).toBeGreaterThanOrEqual(0);
    expect(Math.round(b1.y + b1.height)).toBe(844);
    expect(b1.height).toBeGreaterThan(220);

    // Close sheet and tap folder group "+" button (term-group-new -> openNewSessionMenu)
    await page.mouse.click(195, 20);
    await expect(pop).toHaveCount(0);
    await page.getByTestId("term-group-new").click();
    await expect(pop).toBeVisible();
    await page.waitForTimeout(350);
    await expect(pop).toHaveAttribute("data-sheet", "");
    const b2 = (await pop.boundingBox())!;
    expect(b2.y).toBeGreaterThanOrEqual(0);
    expect(Math.round(b2.y + b2.height)).toBe(844);
    expect(b2.height).toBeGreaterThan(220);

    // Picking a second terminal works cleanly
    await page.getByTestId("session-agent-shell").click();
    await page.waitForTimeout(400);
    await expect(pop).toHaveCount(0);
  });

  test("dragging the sheet top grabber resizes the sheet and its inner scroll list up and down", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.lang", "ko");
      localStorage.setItem("omher.theme", "light");
      localStorage.removeItem("omher.sessions.recent");
      localStorage.removeItem("omher.sessions.open");
      (window as unknown as { __omherMockAgents?: string[] }).__omherMockAgents = [
        "claude", "codex", "omh", "omo", "agy", "grok", "gemini", "qwen", "opencode", "aider", "goose", "amp", "droid",
      ];
    });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.waitForTimeout(400);
    if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("session-new").click();
    const pop = page.locator(".ss-pop");
    await expect(pop).toBeVisible();
    await page.waitForTimeout(350);
    await expect(pop).toHaveAttribute("data-sheet", "");

    const grip = pop.getByTestId("sheet-resizer");
    await expect(grip).toBeVisible();
    const list = pop.getByTestId("session-menu-list");

    const dragBy = async (deltaY: number) => {
      const gb = (await grip.boundingBox())!;
      const x = gb.x + gb.width / 2;
      const y = gb.y + gb.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + deltaY, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(100);
    };

    const beforePop = (await pop.boundingBox())!;
    const beforeList = (await list.boundingBox())!;

    // Drag down to shrink sheet
    await dragBy(180);
    const smallerPop = (await pop.boundingBox())!;
    const smallerList = (await list.boundingBox())!;
    expect(smallerPop.height).toBeLessThan(beforePop.height - 80);
    expect(smallerList.height).toBeLessThan(beforeList.height - 60);

    // Drag up to expand sheet taller than before
    await dragBy(-360);
    const tallerPop = (await pop.boundingBox())!;
    const tallerList = (await list.boundingBox())!;
    expect(tallerPop.height).toBeGreaterThan(smallerPop.height + 200);
    expect(tallerList.height).toBeGreaterThan(smallerList.height + 160);
    expect(tallerPop.height).toBeLessThanOrEqual(Math.round(844 * 0.94) + 2);
  });

  test("a finger dragging the sheet's title, not just the grabber, resizes it all the way", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.lang", "ko");
      localStorage.removeItem("omher.sessions.recent");
      localStorage.removeItem("omher.sessions.open");
      (window as unknown as { __omherMockAgents?: string[] }).__omherMockAgents = [
        "claude", "codex", "omh", "omo", "agy", "grok", "gemini", "qwen", "opencode", "aider", "goose", "amp", "droid",
      ];
    });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.waitForTimeout(400);
    if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("session-new").click();
    const pop = page.locator(".ss-pop");
    await expect(pop).toHaveAttribute("data-sheet", "");
    await page.waitForTimeout(400);

    // a real touch: the title takes the finger's implicit capture first, and the sheet takes it over past the slop
    const title = (await pop.locator(".ss-h").first().boundingBox())!;
    const before = (await pop.boundingBox())!;
    const x = title.x + 12;
    const y = title.y + title.height / 2;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 12; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + i * 15 }] });
      await page.waitForTimeout(16);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    await page.waitForTimeout(150);

    const after = (await pop.boundingBox())!;
    expect(after.height).toBeLessThan(before.height - 120);
    expect(Math.round(after.y + after.height)).toBe(844);
  });
});
