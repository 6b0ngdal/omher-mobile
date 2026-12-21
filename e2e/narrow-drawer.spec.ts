// A phone-wide window: the desktop layout takes the whole width and the sidebar is a drawer. Choosing a place in the
// drawer (a bot, a thread, a terminal, a page) goes there and closes it; unfolding or searching in it keeps it open.
// Swipes open it from the left edge and close it leftwards.
import { expect, test, type Page } from "@playwright/test";
import { popupReady } from "./motion";
import { broken, mockOp, toChat } from "./narrow-check";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

const drawerOpen = (page: Page) =>
  page.getByTestId("side-wrap").evaluate((e) => {
    const r = e.getBoundingClientRect();
    return r.left >= -1 && r.right > 0;
  });

async function start(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
  // the slide-in is 0.22 s: wait for it to settle before reading positions
  await page.waitForTimeout(300);
}

async function openDrawer(page: Page) {
  await page.getByTestId("menu").click();
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(true);
}

/** A control's drawn box and what a finger reaches from its centre (its 44px ring, phone-touch.css), rounded */
const reachOf = (page: Page, testid: string) =>
  page.getByTestId(testid).evaluate((b) => {
    const r = b.getBoundingClientRect();
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const span = (dx: number, dy: number) => {
      let n = 0;
      for (const s of [1, -1])
        for (let k = 1; k <= 30; k++) {
          if (!b.contains(document.elementFromPoint(cx + dx * s * k, cy + dy * s * k))) break;
          n++;
        }
      return n + 1;
    };
    return { w: Math.round(r.width), h: Math.round(r.height), reachW: span(1, 0), reachH: span(0, 1) };
  });

test("the page takes the whole width; the menu opens the drawer and the page behind it is inert", async ({ page }) => {
  await start(page);
  expect(await drawerOpen(page)).toBe(false);
  const main = await page.locator("main.main").boundingBox();
  expect(main?.width).toBeGreaterThan(400);
  await openDrawer(page);
  await expect(page.locator("main.main")).toHaveAttribute("inert", "");
});

test("choosing a bot closes the drawer, the open one chosen again included", async ({ page }) => {
  await start(page);
  await openDrawer(page);
  await page.getByTestId("bot-friren").click();
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
  await expect(page.getByTestId("header")).toContainText(/friren/i);
  // the same bot again: nothing changes on screen, the drawer still closes
  await openDrawer(page);
  await page.getByTestId("bot-friren").click();
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
});

test("searching and unfolding in the drawer keep it open", async ({ page }) => {
  await start(page);
  await openDrawer(page);
  await page.getByTestId("bot-search").fill("kam");
  await page.waitForTimeout(200);
  expect(await drawerOpen(page)).toBe(true);
  await page.getByTestId("bot-search").fill("");
  // a chevron that folds a list: the TERMINALS + menu's toggle is always there
  const fold = page.locator("[data-testid='side-wrap'] button[aria-expanded]").first();
  await expect(fold).toBeVisible();
  await fold.click();
  await page.waitForTimeout(200);
  expect(await drawerOpen(page)).toBe(true);
});

test("Escape is the open menu's or the search's first, then the drawer's", async ({ page }) => {
  await start(page);
  await openDrawer(page);
  // the TERMINALS + menu: the first Escape closes it, the drawer stays
  await page.getByTestId("session-new").click();
  await expect(page.getByTestId("session-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("session-menu")).toBeHidden();
  expect(await drawerOpen(page)).toBe(true);
  // a search holding text: Escape clears it, the drawer stays
  await page.getByTestId("bot-search").fill("kam");
  await page.getByTestId("bot-search").press("Escape");
  await expect(page.getByTestId("bot-search")).toHaveValue("");
  expect(await drawerOpen(page)).toBe(true);
  // the + menu again, left open, then the focus back on the search: Escape there is the drawer's
  await page.getByTestId("session-new").click();
  await expect(page.getByTestId("session-menu")).toBeVisible();
  await page.getByTestId("session-new").click();
  await expect(page.getByTestId("session-menu")).toBeHidden();
  await page.getByTestId("bot-search").focus();
  // nothing open where the focus is: Escape closes the drawer
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
});

test("Escape inside a list a popup toggle opened beside it is that list's, not the drawer's", async ({ page }) => {
  await start(page);
  await openDrawer(page);
  // a stand-in for the waiting-list strip: an open toggle, and its list as the toggle's sibling
  await page.evaluate(() => {
    const host = document.querySelector("[data-testid='sidebar']")!;
    const w = document.createElement("div");
    w.innerHTML = '<button aria-haspopup="true" aria-expanded="true">x</button><ul><li><a href="#" id="probe-item">item</a></li></ul>';
    host.prepend(w);
    (document.getElementById("probe-item") as HTMLElement).focus();
  });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(true);
});

test("a swipe that starts on a code block or a terminal is not the drawer's", async ({ page }) => {
  await start(page);
  const fired = await page.evaluate(() => {
    const pre = document.createElement("pre");
    pre.style.cssText = "position:fixed;left:0;top:300px;width:300px;height:60px;z-index:99";
    document.body.appendChild(pre);
    const touch = (x: number) => new Touch({ identifier: 1, target: pre, clientX: x, clientY: 320 });
    pre.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(6)], changedTouches: [touch(6)], bubbles: true }));
    pre.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [touch(200)], bubbles: true }));
    pre.remove();
    return true;
  });
  expect(fired).toBe(true);
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
});

// Opening the drawer puts focus in it (a keyboard's Tab and Escape work there at once) but not in the search box: on a
// phone a focused text box raises the soft keyboard over half the drawer, before anyone asked to search.
test("opening the drawer takes focus into it without putting it in the search box", async ({ page }) => {
  await start(page);
  await openDrawer(page);
  const where = await page.evaluate(() => {
    const a = document.activeElement;
    return { inDrawer: !!a?.closest("[data-testid=side-wrap]"), typing: !!a?.matches("input, textarea, [contenteditable=true]") };
  });
  expect(where).toEqual({ inDrawer: true, typing: false });
});

test("closing the drawer brings focus back to the menu button", async ({ page }) => {
  await start(page);
  await openDrawer(page);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  await expect(page.getByTestId("menu")).toBeFocused();
});

test("a page at the drawer's foot goes there and closes it; Escape and the scrim close it too", async ({ page }) => {
  await start(page);
  await openDrawer(page);
  await page.getByTestId("nav-settings").click();
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
  await expect(page.getByTestId("settings-view")).toBeVisible();
  await openDrawer(page);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
  await openDrawer(page);
  await page.getByTestId("drawer-scrim").click({ position: { x: 395, y: 450 } });
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
});

test("a swipe in from the left edge opens the drawer and a swipe left closes it", async ({ page }) => {
  await start(page);
  const swipe = (x0: number, x1: number) =>
    page.evaluate(
      ([a, b]) => {
        const at = document.elementFromPoint(a, 400) ?? document.body;
        const touch = (x: number) => new Touch({ identifier: 1, target: at, clientX: x, clientY: 400 });
        at.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(a)], changedTouches: [touch(a)], bubbles: true }));
        at.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [touch(b)], bubbles: true }));
      },
      [x0, x1],
    );
  await swipe(200, 320); // not from the edge: nothing
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
  await swipe(8, 180);
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(true);
  await swipe(250, 60);
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
  // a swipe left on the page (not on the drawer) is the page's: with the drawer shut it does nothing either way
  await swipe(380, 100);
  await page.waitForTimeout(350);
  expect(await drawerOpen(page)).toBe(false);
});

test("a header's menu opens below it in full (the header clips nothing)", async ({ page }) => {
  await start(page);
  await toChat(page);
  // the chat header's model picker: its menu opens below the 52px header
  await page.getByTestId("model-pill").click();
  const pop = page.getByTestId("model-pop");
  await expect(pop).toBeVisible();
  await popupReady(pop);
  const box = await pop.boundingBox();
  const head = await page.getByTestId("header").boundingBox();
  expect(box && head && box.y + box.height).toBeGreaterThan((head?.y ?? 0) + (head?.height ?? 0) + 20);
  expect(box!.y).toBeGreaterThanOrEqual(head!.y + head!.height);
  expect(box!.y + box!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  // drawn, not clipped: the point in the middle of the menu is the menu
  const hit = await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-testid='model-pop']"), [box!.x + box!.width / 2, box!.y + box!.height / 2]);
  expect(hit).toBe(true);
});

// The usage meter at the drawer's foot, with the live percentages a server's bridge reads (rule 74): in the drawer, on
// screen, and nothing in the side panel cut or past the edge (narrow-check's rules, which cover the drawer).
test("the drawer's foot is the desktop's: four 30px icon buttons in a row, each in a 44px ring, all inside 412px", async ({ page }) => {
  const port = Number(process.env.OMHER_MOCK_PORT || 5308);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=e2e`);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("mock websocket error")); });
  const sent = new Promise<void>((res) => { ws.onmessage = () => res(); });
  ws.send(JSON.stringify({ id: "u1", op: "mock.usage", fixture: "claudeLive" }));
  await sent;
  ws.close();
  await start(page);
  await openDrawer(page);
  const mark = page.getByTestId("usage-claude");
  await expect(mark).toBeVisible();
  await expect(mark).toHaveAttribute("aria-label", /Claude Code usage: (54|72)%/);
  const side = (await page.getByTestId("side-wrap").boundingBox())!;
  // the tabs: one row of icon buttons drawn at the desktop's 30px, each reached through its 44px ring; their names are
  // read out, not drawn (the desktop's)
  const ids = ["nav-automations", "nav-plugins", "nav-apps", "nav-settings"];
  const tabs = await Promise.all(ids.map((id) => page.getByTestId(id).boundingBox()));
  for (const r of tabs) expect(Math.abs(r!.y - tabs[0]!.y)).toBeLessThan(1);
  for (const id of ids) {
    const t = await reachOf(page, id);
    expect([t.w, t.h], id).toEqual([30, 30]);
    expect(Math.min(t.reachW, t.reachH), `${id}: reached`).toBeGreaterThanOrEqual(44);
  }
  await expect(page.getByTestId("nav-settings")).toHaveAccessibleName("Settings");
  // the marks and the tabs inside the drawer and the screen
  for (const r of [...tabs, (await mark.boundingBox())!]) {
    expect(r!.x).toBeGreaterThanOrEqual(side.x);
    expect(r!.x + r!.width).toBeLessThanOrEqual(side.x + side.width + 1);
    expect(r!.y + r!.height).toBeLessThanOrEqual(915);
  }
  await mark.click();
  const card = page.getByTestId("usage-card");
  await expect(card).toContainText("54% used");
  const cb = await card.boundingBox();
  expect(cb!.x).toBeGreaterThanOrEqual(0);
  expect(cb!.x + cb!.width).toBeLessThanOrEqual(412);
  expect(await broken(page)).toEqual([]);
});

// More subscriptions: the desktop's foot holds every mark; at 360px too, nothing is cut or past the drawer's edge, and
// each mark opens its card.
for (const width of [412, 360]) {
  test(`four subscriptions at ${width}px: every mark in the foot, each opening its card`, async ({ page }) => {
    await page.setViewportSize({ width, height: 915 });
    const port = Number(process.env.OMHER_MOCK_PORT || 5308);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=e2e`);
    await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("mock websocket error")); });
    const sent = new Promise<void>((res) => { ws.onmessage = () => res(); });
    ws.send(JSON.stringify({ id: "u4", op: "mock.usage", fixture: "four" }));
    await sent;
    ws.close();
    await start(page);
    await openDrawer(page);
    const side = (await page.getByTestId("side-wrap").boundingBox())!;
    const inlineMarks = page.locator('[data-testid="usage"] > button.usage-m');
    const count = await inlineMarks.count();
    expect(count).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < count; i++) {
      const m = inlineMarks.nth(i);
      await expect(m).toBeVisible();
      const r = (await m.boundingBox())!;
      expect(r.x).toBeGreaterThanOrEqual(side.x);
      expect(r.x + r.width).toBeLessThanOrEqual(side.x + side.width + 1);
      const id = (await m.getAttribute("data-testid"))!;
      // drawn at the desktop's 26px, reached through its 44px ring
      const t = await reachOf(page, id);
      expect(t.h, `${id}: drawn`).toBe(26);
      expect(t.reachH, `${id}: reached`).toBeGreaterThanOrEqual(44);
    }
    expect(await broken(page)).toEqual([]);
    const grok = page.getByTestId("usage-grok");
    if (await grok.count()) {
      await grok.click();
    } else {
      await page.getByTestId("usage-more").click();
      await page.getByTestId("usage-more-item").first().click();
    }
    await expect(page.getByTestId("usage-card")).toBeVisible();
  });
}

// The panel covers the page on a phone: its first tab is its own to press, not under the drawer's menu button (which
// sat on top of it at the window's top-left), and the menu comes back when the panel closes.
test("with the panel open on a phone, every tab in its header is the one a finger presses", async ({ page }) => {
  await start(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  const tabs = page.getByTestId("panel-tabs").getByRole("tab");
  await expect(tabs.first()).toBeVisible();
  // (the row opens scrolled to the tab the panel shows: back to its start, where the first tab is)
  await page.getByRole("tablist", { name: /panel|패널/i }).evaluate((row) => (row.scrollLeft = 0));
  // measured until the panel has slid in (0.25s): each tab's middle is that tab, the first one too (a tab the row has
  // scrolled past its end is pressed once it is scrolled into view)
  await expect
    .poll(() =>
      tabs.evaluateAll((els) => {
        const row = els[0].parentElement!.getBoundingClientRect();
        const shown = els.filter((t) => {
          const b = t.getBoundingClientRect();
          return b.x + b.width / 2 > row.left && b.x + b.width / 2 < row.right;
        });
        return (
          shown.length > 1 &&
          shown.includes(els[0]) &&
          shown.every((t) => {
            const b = t.getBoundingClientRect();
            return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest("[role=tab]") === t;
          })
        );
      }),
    )
    .toBe(true);
  await page.getByTestId("panel-tab-details").click();
  expect(await drawerOpen(page)).toBe(false);
  await page.getByTestId("details").getByRole("button", { name: /close|닫기/i }).first().click();
  await expect(page.getByTestId("menu")).toBeVisible();
});

// The drawer's rows are the buttons (Apple's deference: no plate of controls at rest). A bot's ⋯ and +, a thread's ×
// are not drawn on a touch screen (a long press and the keyboard reach them: narrow-touch.spec.ts), what a finger
// presses is at least 44px, and a thread shows when it was last busy.
test.describe("the drawer's rows on a phone", () => {
  test.beforeEach(async ({ page }) => {
    await mockOp("mock.reset");
    await mockOp("mock.threads", { bot: "kami", threads: [{ title: "릴리스 노트 초안", ago: 7200, messages: [["user", "v5"], ["assistant", "초안을 올렸어요."]] }, { title: "대시보드 502", ago: 90 }] });
    await mockOp("mock.ask", { bot: "friren", kind: "approval" });
    await start(page);
    await openDrawer(page);
    await page.waitForTimeout(200);
  });

  test("bot rows expose only the 44px more button at rest while new-thread and thread-x stay hidden", async ({ page }) => {
    const seen = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-testid=side-bots] button, [data-testid=side-bots] [role=button]")]
        .filter((b) => {
          const r = b.getBoundingClientRect();
          const cs = getComputedStyle(b);
          return (
            r.width > 2 &&
            r.height > 2 &&
            cs.visibility !== "hidden" &&
            cs.display !== "none" &&
            Number(cs.opacity) > 0.05 &&
            !b.matches("button.bot, button.bot-more, button.th-open, .side-sh-row button, [data-testid='work-summary']")
          );
        })
        .map((b) => b.getAttribute("data-testid") ?? b.className),
    );
    expect(seen).toEqual([]);
  });

  test("everything a finger presses in the top and the bot list is at least 44px high", async ({ page }) => {
    const small = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".side-top button, .search, .tk-bar-main, .tk-bar-ic, .needs-strip, [data-testid=side-bots] :is(button, [role=button], a[href])")]
        .filter((b) => {
          const r = b.getBoundingClientRect();
          const cs = getComputedStyle(b);
          return r.width > 2 && r.height > 2 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
        })
        // what a finger reaches: the drawn box, or the 44px ring an icon button carries round it (phone-touch.css); a
        // row's ⋯ (22x20) has its ring as the row's end, not centred on it, so the reach is measured up and down
        .map((b) => {
          const r = b.getBoundingClientRect();
          const cx = r.x + r.width / 2;
          const cy = r.y + r.height / 2;
          let reach = 1;
          for (const s of [1, -1])
            for (let k = 1; k <= 30; k++) {
              if (!b.contains(document.elementFromPoint(cx, cy + s * k))) break;
              reach++;
            }
          return { n: b.getAttribute("data-testid") ?? b.className, h: Math.max(reach, Math.round(r.height)) };
        })
        .filter((b) => b.h < 44),
    );
    expect(small).toEqual([]);
  });

  test("a thread row shows its time, and the row's ink is the 13px of the desktop's --fs-sm", async ({ page }) => {
    const times = page.getByTestId("thread-time");
    await expect(times.first()).toBeVisible();
    const n = await times.count();
    for (let i = 0; i < n; i += 1) expect(await times.nth(i).evaluate((e) => getComputedStyle(e).visibility)).toBe("visible");
    expect(await page.locator("[data-testid=bot-kami] .bot-n").evaluate((e) => getComputedStyle(e).fontSize)).toBe("13px");
    expect(await page.locator("[data-testid=bot-kami] .bot-p").evaluate((e) => getComputedStyle(e).fontSize)).toBe("13px");
    expect(await page.locator(".th-title").first().evaluate((e) => getComputedStyle(e).fontSize)).toBe("13px");
  });

  test("a bot that waits shows both its needs indicator and amber waiting status per E1 Master", async ({ page }) => {
    const row = page.getByTestId("bot-row-friren");
    await expect(row.getByTestId("needs")).toBeVisible();
    await expect(row.getByTestId("bot-time")).toBeVisible();
    expect(await page.getByTestId("bot-row-friren").locator(".bot-t.wait").count()).toBe(1);
  });

  test("nothing in the drawer is outside the page's width", async ({ page }) => {
    expect(await broken(page)).toEqual([]);
  });
});

test("320px Korean approval summary and usage card stay reachable with large text", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const a = "프리렌서비스운영과릴리스점검당직담당자";
  const b = "운영체제별로그와배포도구확인담당자";
  await mockOp("mock.reset");
  try {
    await mockOp("bots.rename", { bot: "friren", name: a });
    await mockOp("bots.rename", { bot: "default", name: b });
    await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
    await start(page);
    await openDrawer(page);
    await expect(page.getByTestId("bot-friren")).toContainText(a);
    await mockOp("mock.ask", { bot: "friren", kind: "approval" });
    await mockOp("mock.ask", { bot: "default", kind: "clarify" });
    const strip = page.getByTestId("needs-strip");
    await expect(strip).toContainText(b);
    await page.addStyleTag({ content: ".needs-line, .needs-t, .needs-who, .needs-sep { font-size: 19px !important; line-height: 1.4 !important }" });
    expect(await strip.evaluate(el => {
      const r = el.getBoundingClientRect();
      const text = el.querySelector(".needs-t")!;
      const t = text.getBoundingClientRect();
      return t.top >= r.top - 1 && t.bottom <= r.bottom + 1 && text.scrollWidth <= text.clientWidth + 1;
    })).toBe(true);
    await strip.tap();
    await expect(page.getByTestId("needs-item")).toHaveCount(2);
    await strip.tap();
    await page.locator('[data-testid="usage"] > button.usage-m').first().tap();
    const card = page.getByTestId("usage-card");
    await expect(card).toBeVisible();
    expect(await card.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        (el.scrollHeight <= el.clientHeight || getComputedStyle(el).overflowY === "auto");
    })).toBe(true);
  } finally {
    await mockOp("mock.reset");
  }
});
