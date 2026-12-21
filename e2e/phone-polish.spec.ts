// Phone visual quality checks from the 2026-12-05 full-screen audit (412px light and dark):
// button contrast, full-width prompt and search controls, Details panel note padding and spacing,
// and responsive Settings layout without desktop regressions.
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { go, mockOp, panelTab, settingsSection, setup, toChat } from "./narrow-check";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

// Two pixels model the solid fills behind the text and the same fills with text on top.
// Canvas resolves CSS colour spaces, alpha and the opacity of each group.
function contrast(control: Locator) {
  return control.evaluate(el => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.fillStyle = getComputedStyle(el).color;
    ctx.fillRect(0, 0, 1, 1);
    for (let n: Element | null = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = cs.backgroundColor;
      ctx.fillRect(0, 0, 2, 1);
      if (cs.opacity !== "1") {
        ctx.globalCompositeOperation = "destination-in";
        ctx.fillStyle = `rgba(0,0,0,${cs.opacity})`;
        ctx.fillRect(0, 0, 2, 1);
      }
    }
    const pixels = ctx.getImageData(0, 0, 2, 1).data;
    if (pixels[7] !== 255) throw new Error("Missing opaque background");
    const lum = (offset: number) => {
      const [r, g, b] = Array.from(pixels.slice(offset, offset + 3), c => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const a = lum(0), b = lum(4);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

async function touchTarget(control: Locator) {
  await expect(control).toBeVisible();
  await control.evaluate(el => el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }));
  await expect.poll(() => control.evaluate(el => {
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    const misses: string[] = [];
    for (const [dx, dy] of [[0, 0], [-21.5, 0], [21.5, 0], [0, -21.5], [0, 21.5]]) {
      const hit = document.elementFromPoint(x + dx, y + dy);
      if (!el.contains(hit)) {
        const name = hit?.getAttribute("data-testid") ?? hit?.className ?? "screen edge";
        misses.push(`${r.width}×${r.height} at ${r.x},${r.y} misses ${x + dx},${y + dy} (${name})`);
      }
    }
    return misses;
  }), `${control} receives a centered 44px tap`).toEqual([]);
}

async function openDesktop(browser: Browser, theme: "light" | "dark") {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  const page = await ctx.newPage();
  await page.addInitScript((th) => {
    localStorage.setItem("omher.theme", th);
    localStorage.setItem("omher.lang", "ko");
  }, theme);
  await page.goto("/");
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await page.waitForTimeout(400);
  return { ctx, page };
}

async function openPhone(page: Page, theme: "light" | "dark") {
  await mockOp("mock.reset");
  await mockOp("mock.demo");
  await page.addInitScript((th) => {
    localStorage.setItem("omher.theme", th);
    localStorage.setItem("omher.lang", "ko");
  }, theme);
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
  await page.waitForTimeout(350);
}

for (const theme of ["light", "dark"] as const) {
  test.describe(`412px ${theme} polish`, () => {
    test.describe.configure({ timeout: 60_000 });
    test("automations new button stays readable and prompt box gives the input full width", async ({ page }) => {
      await openPhone(page, theme);
      await go(page, "nav-automations");
      const autoNew = page.getByTestId("auto-new");
      await touchTarget(autoNew);
      expect(await contrast(autoNew), "auto-new text contrast").toBeGreaterThanOrEqual(4.5);
      await expect(page.getByTestId("ask-input")).toBeVisible();
      const ask = await page.getByTestId("ask").evaluate((box) => {
        const input = box.querySelector<HTMLElement>("[data-testid='ask-input']")!;
        const br = box.getBoundingClientRect();
        const ir = input.getBoundingClientRect();
        return { ratio: ir.width / br.width };
      });
      expect(ask.ratio, "ask input spans the prompt box width").toBeGreaterThanOrEqual(0.85);
    });

    test("apps primary button keeps inverted contrast and search spans full width", async ({ page }) => {
      await openPhone(page, theme);
      await go(page, "nav-apps");
      const primary = page.getByTestId("app-login-figma").and(page.locator(".pl-ctl .pg-btn.pri"));
      await touchTarget(primary);
      expect(await contrast(primary), "primary CTA text contrast").toBeGreaterThanOrEqual(4.5);
      const bg = await page.locator(".main").evaluate(el => getComputedStyle(el).backgroundColor);
      await expect(primary).toHaveCSS("color", bg);
      const search = page.getByTestId("apps-search");
      await expect(search).toBeVisible();
      const find = await page.locator(".pl-search").filter({ has: search }).evaluate((el) => {
        const r = el.getBoundingClientRect();
        const p = el.parentElement!.getBoundingClientRect();
        return r.width / p.width;
      });
      expect(find, "apps search field fills its row").toBeGreaterThanOrEqual(0.85);
    });

    test("details panel note keeps padding and the Where caption names no bot", async ({ page }) => {
      await openPhone(page, theme);
      await toChat(page);
      await page.getByTestId("panel-button").click();
      await panelTab(page, "details");
      await expect(page.getByTestId("where-note")).toBeVisible();
      const pad = await page.getByTestId("where-note").evaluate((el) => {
        const cs = getComputedStyle(el);
        return { top: parseFloat(cs.paddingTop), left: parseFloat(cs.paddingLeft) };
      });
      expect(pad.top, "note top padding").toBeGreaterThanOrEqual(8);
      expect(pad.left, "note left padding").toBeGreaterThanOrEqual(10);

      // owner, 2026-12-12: a phone names the bot once, in the panel's head, so the Where caption carries no name
      await expect(page.getByTestId("where-sec").locator(".pn-name")).toHaveCount(0);
    });

    test("settings terminal, bots, and accounts controls align cleanly across the phone width", async ({ page }) => {
      await page.addInitScript(th => localStorage.setItem("omher.theme", th), theme);
      await setup(page);
      await go(page, "nav-settings");

      await settingsSection(page, "terminal");
      await page.waitForTimeout(300);
      const tmFind = await page.locator(".tm-q").evaluate((el) => {
        const r = el.getBoundingClientRect();
        const p = el.closest(".tm")!.getBoundingClientRect();
        return r.width / p.width;
      });
      expect(tmFind, "terminal theme search spans full width").toBeGreaterThanOrEqual(0.7);

      for (const id of ["term-font", "term-default-shell", "keybar-right-esc", "keybar-custom-label"]) {
        await touchTarget(page.getByTestId(id));
      }
      await touchTarget(page.getByTestId("keybar-presets").locator("button:enabled").first());

      await settingsSection(page, "bots");
      await page.waitForTimeout(300);
      const botsFind = await page.locator(".bots-h .bots-q").evaluate((el) => {
        const r = el.getBoundingClientRect();
        const p = el.closest(".bots-h")!.getBoundingClientRect();
        return r.width / p.width;
      });
      expect(botsFind, "bots search spans full width").toBeGreaterThanOrEqual(0.7);

      await settingsSection(page, "accounts");
      await page.waitForTimeout(300);
      const note = page.getByTestId("accounts-also");
      await expect(note).toBeVisible();
      const bots = page.getByTestId("accounts-to-bots");
      await touchTarget(bots);
      const link = bots.locator(".acc-link");
      await expect(link).toBeVisible();
      expect(await note.evaluate(el => parseFloat(getComputedStyle(el).marginLeft)), "accounts note aligns with card edge").toBeLessThanOrEqual(8);
      expect(await link.evaluate(el => el.getBoundingClientRect().width), "inline Bots text stays compact").toBeLessThanOrEqual(24);
      await touchTarget(page.getByTestId("pool-add-kami"));
      await touchTarget(page.getByTestId("gh-color-example"));
      await bots.tap();
      await expect(page.getByTestId("settings-page-bots")).toBeVisible();
    });

    test("no leftover grey boxes on settings tabs, accent swatch, panel tabs, prompt bar, or plugins chips", async ({ page }) => {
      await openPhone(page, theme);
      const clear = (v: string) => v === "rgba(0, 0, 0, 0)" || v === "transparent";

      await go(page, "nav-settings");
      await settingsSection(page, "general");
      await page.waitForTimeout(300);
      const tabBg = await page.locator(".st-nav button.on").evaluate((el) => getComputedStyle(el).backgroundColor);
      // a phone keeps the colour swatches on its own Appearance page (Settings.slot.tsx)
      await settingsSection(page, "appearance");
      const swBg = await page.locator(".ap-swb.on").evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(clear(tabBg), `selected settings tab has no grey fill (${tabBg})`).toBe(true);
      expect(clear(swBg), `selected accent swatch has no grey fill (${swBg})`).toBe(true);

      await go(page, "nav-automations");
      const au = await page.evaluate(() => {
        const ask = document.querySelector<HTMLElement>(".pg-ask")!;
        const chip = document.querySelector<HTMLElement>(".pg-botchip")!;
        const filter = document.querySelector<HTMLElement>(".pg-chip.on")!;
        return {
          askBg: getComputedStyle(ask).backgroundColor,
          chipBg: getComputedStyle(chip).backgroundColor,
          filterBg: getComputedStyle(filter).backgroundColor,
        };
      });
      expect(clear(au.askBg), `prompt box has no grey fill (${au.askBg})`).toBe(true);
      expect(clear(au.chipBg), `prompt bot chip has no grey fill (${au.chipBg})`).toBe(true);
      expect(clear(au.filterBg), `active filter chip restores --selected surface (${au.filterBg})`).toBe(false);

      await go(page, "nav-plugins");

      await toChat(page);
      await page.getByTestId("panel-button").click();
      await panelTab(page, "details");
      await page.waitForTimeout(250);
      const pn = await page.evaluate(() => {
        const tab = document.querySelector<HTMLElement>(".pn-tab.on")!;
        const here = document.querySelector<HTMLElement>(".ew-ss.here")!;
        return {
          tabBg: getComputedStyle(tab).backgroundColor,
          hereBg: getComputedStyle(here).backgroundColor,
        };
      });
      expect(clear(pn.tabBg), `selected panel tab has no grey block (${pn.tabBg})`).toBe(true);
      expect(clear(pn.hereBg), `current chat row restores --selected surface (${pn.hereBg})`).toBe(false);
    });

    test("phone typography density, tasks segments, plugins browse cards, and mobile delete focus are polished", async ({ page }) => {
      await openPhone(page, theme);

      await go(page, "nav-settings");
      await settingsSection(page, "general");
      await page.waitForTimeout(300);
      const typo = await page.evaluate(() => ({
        searchFs: parseFloat(getComputedStyle(document.querySelector('[data-testid="settings-search"]')!).fontSize),
        tabFs: parseFloat(getComputedStyle(document.querySelector(".st-nav button.on")!).fontSize),
        segFs: parseFloat(getComputedStyle(document.querySelector(".st-row .mseg button")!).fontSize),
      }));
      // a field reads at its own rule's size off iOS (the iOS-only 16px floor: src/theme/phone.test.ts);
      // upstream 1.2.8 desktop CSS uses untokenized 12.5px tabs and 11.5px segments.
      expect(typo.searchFs, "phone search input stays readable").toBeGreaterThanOrEqual(12);
      expect(typo.tabFs, "phone settings tab stays readable").toBeGreaterThanOrEqual(12);
      expect(typo.segFs, "phone settings segment choice stays readable").toBeGreaterThanOrEqual(11);

      await settingsSection(page, "bot-friren");
      await page.getByTestId("bp-delete-open").scrollIntoViewIfNeeded();
      await page.getByTestId("bp-delete-open").click();
      await expect(page.getByTestId("delete-dialog")).toBeVisible();
      const focused = await page.evaluate(() => document.activeElement === document.querySelector('[data-testid="delete-name"]'));
      expect(focused, "mobile delete confirm does not auto-focus and pop keyboard").toBe(false);
      await page.getByTestId("delete-cancel").click();

      await go(page, "tasks-open");
      const tkSegBg = await page.locator(".tk-seg button.on").first().evaluate((el) => getComputedStyle(el).backgroundColor);
      const raise2 = await page.evaluate(() => {
        const tmp = document.createElement("div");
        tmp.style.backgroundColor = "var(--raise2)";
        document.body.appendChild(tmp);
        const c = getComputedStyle(tmp).backgroundColor;
        tmp.remove();
        return c;
      });
      expect(tkSegBg, "tasks active segment does not use desktop grey --raise2 block").not.toBe(raise2);

      await go(page, "nav-plugins");
      await page.getByTestId("plug-tabs").locator("[role='tab']").nth(1).click();
      await page.waitForTimeout(300);
      const browse = await page.locator(".pl-card").first().evaluate((card) => {
        const main = card.querySelector<HTMLElement>(".pl-main")!;
        const ctl = card.querySelector<HTMLElement>(".pl-ctl")!;
        const cr = card.getBoundingClientRect();
        const mr = main.getBoundingClientRect();
        const br = ctl.getBoundingClientRect();
        return { mainRatio: mr.width / cr.width, ctlBelow: br.top >= mr.bottom - 2 };
      });
      expect(browse.mainRatio, "plugins browse card gives title and description room").toBeGreaterThanOrEqual(0.7);
      expect(browse.ctlBelow, "plugins browse action buttons stack cleanly under description").toBe(true);
    });

    test("final polish: details current row border, tasks search/source chip, filter outline, and header alignment", async ({ page }) => {
      await openPhone(page, theme);
      const clear = (v: string) => v === "rgba(0, 0, 0, 0)" || v === "transparent";

      await go(page, "nav-automations");
      const menu = page.getByTestId("menu");
      const back = page.getByTestId("page-back");
      await touchTarget(menu);
      await touchTarget(back);
      const centerY = (l: Locator) => l.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.top + r.height / 2;
      });
      expect(Math.abs(await centerY(menu) - await centerY(back)), "menu and back icons align vertically").toBeLessThanOrEqual(2);
      const chip = page.locator(".pg-chip.on");
      await expect(chip).toBeVisible();
      await expect(chip).toHaveCSS("box-shadow", /1px inset$/);

      await go(page, "tasks-open");
      await page.getByTestId("tasks-scope-repo").tap();
      await expect(page.getByTestId("tasks-scope-repo")).toHaveAttribute("aria-pressed", "true");
      const source = page.locator(".tk-src-b.on");
      await touchTarget(source);
      await expect(source).toHaveAttribute("aria-pressed", "true");
      const srcBg = await source.evaluate(el => getComputedStyle(el).backgroundColor);
      expect(clear(srcBg), `tasks active source button has no grey fill (${srcBg})`).toBe(true);
      await expect(source).toHaveCSS("box-shadow", "none");
      await expect(page.getByTestId("tasks-search")).toBeVisible();
      expect(await page.locator(".tk-search").evaluate(el => el.getBoundingClientRect().width), "tasks search field remains usable").toBeGreaterThanOrEqual(120);

      await go(page, "nav-settings");
      await settingsSection(page, "providers");
      await page.waitForTimeout(250);
      const pvSlugBg = await page.locator(".pv-row .pv-slug").first().evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(clear(pvSlugBg), `provider slug has no grey band (${pvSlugBg})`).toBe(true);

      await toChat(page);
      await page.getByTestId("panel-button").click();
      await panelTab(page, "details");
      await page.waitForTimeout(250);
      const hereShadow = await page.locator(".ew-ss.here").evaluate((el) => getComputedStyle(el).boxShadow);
      expect(hereShadow, "current chat row uses a uniform 1px inset border instead of a 2px curved left bar").toMatch(/0px 0px 0px 1px inset$/);
    });

    test("claude-inspired chat calm: single-line header, borderless composer icons, breathing margins", async ({ page }) => {
      await openPhone(page, theme);
      await mockOp("bots.rename", { bot: "kami", name: "리트냥이 업무 비서" });
      await page.reload();
      await toChat(page);

      const chat = await page.evaluate(() => {
        const title = document.querySelector<HTMLElement>(".head .who-btn > .head-title")!;
        const places = document.querySelector<HTMLElement>(".head .ew-places");
        const composer = document.querySelector<HTMLElement>(".composer")!;
        const plus = document.querySelector<HTMLElement>(".composer .att-plus")!;
        const userBub = document.querySelector<HTMLElement>(".msg.u .b")!;
        const cw = document.querySelector<HTMLElement>(".pane > .cw")!;
        return {
          titleHeight: title.getBoundingClientRect().height,
          placesVisible: !!places && places.getBoundingClientRect().width > 0,
          composerRadius: parseFloat(getComputedStyle(composer).borderTopLeftRadius),
          rBubble: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--r-bubble")),
          plusBorder: parseFloat(getComputedStyle(plus).borderTopWidth),
          plusIdleBg: getComputedStyle(plus).backgroundColor,
          userPadX: parseFloat(getComputedStyle(userBub).paddingLeft),
          cwLeft: Math.round(cw.getBoundingClientRect().left),
        };
      });
      await page.getByTestId("attach").click();
      await expect(page.getByTestId("attach")).toHaveAttribute("aria-expanded", "true");
      await page.waitForTimeout(250);
      const plusOpenBg = await page.getByTestId("attach").evaluate((el) => getComputedStyle(el).backgroundColor);
      await page.keyboard.press("Escape");
      await mockOp("bots.rename", { bot: "kami", name: "" });
      expect(chat.titleHeight, "bot name stays on one crisp line in 52px header").toBeLessThanOrEqual(26);
      // owner, 2026-12-12: no rounding of the phone's own; 2026-12-17: the phone follows OMHER Desktop 1.3.6, whose
      // message card is 16px (app/phone-desktop.css)
      expect(chat.composerRadius, "composer takes 1.3.6's 16px card").toBe(16);
      expect(chat.plusBorder, "composer + icon drops nested square border").toBe(0);
      expect(plusOpenBg, "composer + keeps its expanded background feedback when open").not.toBe(chat.plusIdleBg);
      expect(chat.userPadX, "user bubble keeps upstream 1.2.8 13px side padding").toBe(13);
      expect(chat.cwLeft, "composer aligns with the 12px reading column").toBe(12);
    });

    test("claude-inspired drawer, settings cards, and bottom sheet grabber", async ({ page, browser }) => {
      await openPhone(page, theme);
      const { ctx: dCtx, page: dPage } = await openDesktop(browser, theme);
      try {
        await dPage.getByTestId("nav-settings").click();
        await dPage.getByTestId("settings-nav-general").click();
        await dPage.waitForTimeout(300);
        const deskGrpBg = await dPage.locator(".st-grp").first().evaluate((el) => getComputedStyle(el).backgroundColor);

        await page.getByTestId("menu").click();
        await page.waitForTimeout(300);
        const drawer = await page.evaluate(() => {
          const side = document.querySelector<HTMLElement>(".side")!;
          const top = document.querySelector<HTMLElement>(".side-top")!;
          const botName = document.querySelector<HTMLElement>(".bot:not(.unread) .bot-n")!;
          const botAv = document.querySelector<HTMLElement>(".bot .ui-av")!;
          return {
            padLeft: parseFloat(getComputedStyle(side).paddingLeft),
            topH: Math.round(top.getBoundingClientRect().height),
            botWeight: parseInt(getComputedStyle(botName).fontWeight, 10),
            botAvW: Math.round(botAv.getBoundingClientRect().width),
          };
        });
        expect(drawer.padLeft, "drawer keeps the desktop's 8px outer padding").toBe(8);
        expect(drawer.topH, "drawer top bar matches the phone's 48px header").toBe(48);
        expect(drawer.botWeight, "drawer bot names use 600 weight per E1 Master").toBe(600);
        expect(drawer.botAvW, "drawer bot avatars restore 30px character size on phone").toBe(30);
        await expect(page.getByTestId("drawer-close")).toBeVisible();

        await page.getByTestId("nav-settings").click();
        await page.waitForTimeout(300);
        await settingsSection(page, "general");
        await page.waitForTimeout(300);
        const grpBg = await page.locator(".st-grp").first().evaluate((el) => getComputedStyle(el).backgroundColor);
        // a phone keeps the colour swatches on its own Appearance page (Settings.slot.tsx)
        await settingsSection(page, "appearance");
        const swShadow = await page.locator(".ap-swb.on").evaluate((el) => getComputedStyle(el).boxShadow);
        expect(swShadow, "selected accent swatch uses single 1px border without double 2px shadow").toBe("none");
        // the phone's Settings group takes OMHER Desktop 1.3.6's --grp-bg (app/app.css); the desktop keeps its own
        expect(grpBg, "settings group takes 1.3.6's --grp-bg").toBe(theme === "light" ? "rgb(248, 249, 250)" : "rgb(19, 20, 24)");
        expect(deskGrpBg, "desktop settings group keeps its --grp-bg").toBe(theme === "light" ? "rgb(250, 248, 251)" : "rgb(18, 16, 20)");

        await toChat(page);
        await page.getByTestId("model-pill").click();
        await expect(page.getByTestId("model-pop")).toBeVisible();
        await page.waitForTimeout(350);
        const sheet = await page.locator(".ui-pop[data-sheet]:has([data-testid='model-pop'])").evaluate((el) => {
          const cs = getComputedStyle(el);
          const before = getComputedStyle(el, "::before");
          const chips = el.querySelector<HTMLElement>(".mp-chips")!;
          const list = el.querySelector<HTMLElement>(".mp-list")!;
          const find = el.querySelector<HTMLElement>(".mp-search")!;
          const sr = el.getBoundingClientRect();
          const cr = chips.getBoundingClientRect();
          const lr = list.getBoundingClientRect();
          const fr = find.getBoundingClientRect();
          return {
            padLeft: parseFloat(cs.paddingLeft),
            grabberW: parseFloat(before.width),
            chipsFlushRight: Math.abs(cr.right - sr.right),
            listAlignLeft: Math.abs(lr.left - fr.left),
            listAlignRight: Math.abs(lr.right - fr.right),
          };
        });
        expect(sheet.padLeft, "bottom sheet keeps the phone's 12px side padding").toBe(12);
        expect(sheet.grabberW, "bottom sheet draws a 36px top grabber bar").toBe(36);
        expect(sheet.chipsFlushRight, "model sheet provider chips scroll flush to the sheet edge").toBeLessThanOrEqual(1);
        expect(sheet.listAlignLeft, "model sheet list aligns cleanly with the search field on the left").toBeLessThanOrEqual(1);
        expect(sheet.listAlignRight, "model sheet list aligns cleanly with the search field on the right").toBeLessThanOrEqual(1);
      } finally {
        await dCtx.close();
      }
    });

    test("phone canvas and user bubble take OMHER Desktop 1.3.6's tokens while the desktop keeps its own", async ({ page, browser }) => {
      await openPhone(page, theme);
      const { ctx: dCtx, page: dPage } = await openDesktop(browser, theme);
      try {
        await dPage.getByTestId("bot-kami").click();
        await expect(dPage.locator(".msg.u .b").first()).toBeVisible();
        const deskColors = await dPage.evaluate(() => ({
          bg: getComputedStyle(document.querySelector<HTMLElement>(".main")!).backgroundColor,
          bub: getComputedStyle(document.querySelector<HTMLElement>(".msg.u .b")!).backgroundColor,
          radius: parseFloat(getComputedStyle(document.querySelector<HTMLElement>(".msg.u .b")!).borderTopLeftRadius),
        }));

        await toChat(page);
        const chat = await page.evaluate(() => {
          const main = document.querySelector<HTMLElement>(".main")!;
          const bub = document.querySelector<HTMLElement>(".msg.u .b")!;
          const cs = getComputedStyle(bub);
          return {
            bg: getComputedStyle(main).backgroundColor,
            bubBg: cs.backgroundColor,
            radius: parseFloat(cs.borderTopLeftRadius),
          };
        });
        // the phone follows OMHER Desktop 1.3.6 (app/app.css); the desktop view keeps the colours it was built with
        expect(deskColors.bg, "desktop canvas keeps its --bg").toBe(theme === "light" ? "rgb(255, 255, 255)" : "rgb(11, 9, 13)");
        expect(deskColors.bub, "desktop user bubble keeps its --bub-me").toBe(theme === "light" ? "rgb(243, 220, 234)" : "rgb(60, 42, 59)");
        expect(chat.bg, "phone canvas takes 1.3.6's --bg").toBe(theme === "light" ? "rgb(255, 255, 255)" : "rgb(13, 14, 17)");
        expect(chat.bubBg, "user bubble takes 1.3.6's --bub-me").toBe(theme === "light" ? "rgb(238, 233, 242)" : "rgb(35, 34, 43)");
        // owner, 2026-12-12: no extra rounding on a phone
        expect(chat.radius, "user bubble keeps the desktop's radius").toBe(deskColors.radius);
      } finally {
        await dCtx.close();
      }
    });

    test("E1 Master one-row composer card, as the desktop's, with the model in the chat header", async ({ page }) => {
      await openPhone(page, theme);
      await toChat(page);
      const layout = await page.evaluate(() => {
        const head = document.querySelector<HTMLElement>("[data-testid='header']")!;
        const headModel = head.querySelector("[data-testid='model-pill']");
        const headAv = head.querySelector(".who-btn > .ui-av");
        const comp = document.querySelector<HTMLElement>("[data-testid='composer-box']")!;
        const field = comp.querySelector<HTMLElement>("[data-testid='composer']")!;
        const bar = comp.querySelector<HTMLElement>(".cm-bar");
        const compModel = comp.querySelector<HTMLElement>("[data-testid='model-pill']");
        const send = comp.querySelector<HTMLElement>("[data-testid='send']")!;
        const fr = field.getBoundingClientRect();
        const br = bar?.getBoundingClientRect();
        const cr = comp.getBoundingClientRect();
        const token = (name: string) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
        return {
          rBubble: token("--r-bubble"),
          r: token("--r"),
          headHasModel: !!headModel,
          headHasAvatar: !!headAv,
          compRadius: parseFloat(getComputedStyle(comp).borderTopLeftRadius),
          compHeight: Math.round(cr.height),
          hasTwoTierBar: !!br && br.top >= fr.bottom - 2,
          modelInComposer: !!compModel,
          sendRadius: parseFloat(getComputedStyle(send).borderTopLeftRadius),
        };
      });
      // 2026-12-06: the message bar is the desktop's one row ([+] [field] [mic] [send], 46px at rest) and the model
      // picker stands in a bot chat's header, as on the desktop (DESIGN.md, decision 5)
      expect(layout.headHasModel, "the model picker stands in the phone chat header, as on the desktop").toBe(true);
      expect(layout.headHasAvatar, "chat header drops avatar clutter on phone").toBe(false);
      // owner, 2026-12-12: no extra rounding on a phone, so the composer and send keep the desktop's corners
      expect(layout.compRadius, "phone composer takes 1.3.6's 16px card").toBe(16);
      expect(layout.compHeight, "the phone composer at rest is one 46px row").toBe(46);
      expect(layout.hasTwoTierBar, "no second tier of controls under the field").toBe(false);
      expect(layout.modelInComposer, "the model picker is not in a bot chat's message bar").toBe(false);
      expect(layout.sendRadius, "phone send button is 1.3.6's disc").toBe(999);
    });

    test("E1 Master drawer: sans-serif brand, search input, and readable nav", async ({ page }) => {
      await openPhone(page, theme);
      await page.getByTestId("menu").click();
      await page.waitForTimeout(350);
      const d = await page.evaluate(() => {
        const wrap = document.querySelector<HTMLElement>(".side-wrap")!;
        const brand = document.querySelector<HTMLElement>(".brand b")!;
        const search = document.querySelector<HTMLElement>(".search")!;
        return {
          drawerW: Math.round(wrap.getBoundingClientRect().width),
          brandFont: getComputedStyle(brand).fontFamily,
          searchH: Math.round(search.getBoundingClientRect().height),
        };
      });
      expect(d.drawerW, "drawer opens wide on phone").toBeGreaterThanOrEqual(300);
      expect(d.brandFont, "drawer brand uses desktop sans-serif wordmark").not.toMatch(/Georgia|Iowan|(?<!sans-)serif|Myungjo/i);
      expect(d.searchH, "drawer search (.search) is visible and tall enough").toBeGreaterThanOrEqual(28);
    });

    test("E1 Master neutral phone terminal: desktop neutral header, no CRT scanlines, 30px keys in a 44px keybar", async ({ page }) => {
      await openPhone(page, theme);
      await page.evaluate(() => (window as unknown as { __omherSessions: { startTerminal(a: string, cwd?: string): string | null } }).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
      await expect(page.getByTestId("terminal")).toBeVisible();
      await expect(page.getByTestId("term-keys")).toBeVisible();
      await page.waitForTimeout(400);

      const tm = await page.evaluate(() => {
        const head = document.querySelector<HTMLElement>("[data-testid='header']")!;
        const wrap = document.querySelector<HTMLElement>("[data-testid='terminal']")!;
        const scan = getComputedStyle(wrap, "::after");
        const bar = document.querySelector<HTMLElement>("[data-testid='term-keys']")!;
        const key = bar.querySelector<HTMLElement>(".term-key")!;
        const kr = key.getBoundingClientRect();
        return {
          headBg: getComputedStyle(head).backgroundColor,
          headH: Math.round(head.getBoundingClientRect().height),
          scanBg: scan.backgroundImage,
          keyH: Math.round(kr.height),
          barH: Math.round(bar.getBoundingClientRect().height),
          keyRing: [kr.top + kr.height / 2 - 21, kr.top + kr.height / 2 + 21].every((y) => key.contains(document.elementFromPoint(kr.left + kr.width / 2, y))),
        };
      });
      expect(tm.headBg, "terminal header drops Matrix dark obsidian").not.toBe("rgb(7, 17, 13)");
      expect(tm.headH, "terminal header is the phone's 48px").toBe(48);
      expect(tm.scanBg, "terminal frame drops CRT scanline overlay").not.toContain("repeating-linear-gradient");
      // 2026-12-06: the desktop's 30px keycap (--ctl-md) in a 44px bar, reached through its ring
      expect([tm.keyH, tm.barH, tm.keyRing], "keycap 30px, bar 44px, a 44px ring").toEqual([30, 44, true]);
      // the line field shows on demand: hidden at rest, the Keyboard key opens it
      await expect(page.getByTestId("term-ime-input")).toBeHidden();
      await page.getByTestId("term-ime-toggle").tap();
      await expect(page.getByTestId("term-ime-input")).toBeVisible();
      await expect(page.getByTestId("session-term-find")).toBeVisible();
    });

    test("scrolled chat pinned question bar and own-nav stepper sit flush under header with zero slit leak", async ({ page }) => {
      await openPhone(page, theme);
      await toChat(page);
      const ask = "Walk me through every single detail of the mobile scroll bar alignment";
      const longReply = Array.from({ length: 36 }, (_, i) => `Paragraph ${i + 1}: checking that the pinned header bar stays opaque and flush under the 52px chat header.`).join("\n\n");
      await mockOp("mock.answer", { bot: "kami", text: longReply });
      await page.getByTestId("composer").fill(ask);
      await page.getByTestId("send").tap();
      await expect(page.getByTestId("timeline").getByText("Paragraph 36:")).toBeVisible();
      await page.getByTestId("composer").blur();
      await expect(page.getByTestId("pinned-own")).toBeVisible();
      await page.waitForTimeout(250);
      if (process.env.OMHER_PIN_SHOT_DIR) {
        await page.screenshot({ path: `${process.env.OMHER_PIN_SHOT_DIR}/412-${theme}-pinned.png` });
      }

      const bar = await page.evaluate(() => {
        const head = document.querySelector<HTMLElement>("[data-testid='header']")!.getBoundingClientRect();
        const pin = document.querySelector<HTMLElement>(".tl-pin")!;
        const nav = document.querySelector<HTMLElement>(".tl-own-nav")!;
        const prev = document.querySelector<HTMLElement>("[data-testid='own-prev']")!;
        const next = document.querySelector<HTMLElement>("[data-testid='own-next']")!;
        const pr = pin.getBoundingClientRect();
        const nr = nav.getBoundingClientRect();
        const sepBg = getComputedStyle(nav, "::before").backgroundColor;
        const prevIcon = prev.querySelector("svg")!.getBoundingClientRect();
        const nextIcon = next.querySelector("svg")!.getBoundingClientRect();
        return {
          headGap: Math.abs(pr.top - head.bottom),
          slitGap: nr.left - pr.right,
          pinBg: getComputedStyle(pin).backgroundImage,
          pinBgColor: getComputedStyle(pin).backgroundColor,
          sepBg,
          arrowGap: Math.round(nextIcon.left - prevIcon.right),
        };
      });
      expect(bar.headGap, "pinned bar sits flush under 52px header with no gap").toBeLessThanOrEqual(2);
      expect(bar.slitGap, "zero slit gap between pinned text and stepper arrows").toBeLessThanOrEqual(0.5);
      expect(bar.pinBg, "pinned bar drops transparent gradient fade that bleeds text through").toBe("none");
      expect(bar.pinBgColor, "pinned bar has solid opaque page fill").not.toBe("rgba(0, 0, 0, 0)");
      expect(bar.sepBg, "vertical divider before arrows is visible, not transparent").not.toBe("rgba(0, 0, 0, 0)");
      expect(bar.arrowGap, "up/down stepper icons sit closely paired instead of 36px apart").toBeLessThanOrEqual(24);
    });
  });
}

test("text contrast includes translucent foreground, ancestor fill and group opacity", async ({ page }) => {
  await page.setContent(`<body style="background:white"><div style="background:rgba(255,255,255,.5)">
    <button style="color:rgba(0,0,0,.2);background:transparent">dim</button>
    <button style="color:white;background:black;opacity:.5">faded</button>
    <button style="color:white;background:black">clear</button>
  </div></body>`);
  expect(await contrast(page.getByText("dim"))).toBeLessThan(4.5);
  expect(await contrast(page.getByText("faded"))).toBeLessThan(4.5);
  expect(await contrast(page.getByText("clear"))).toBeCloseTo(21);
});
