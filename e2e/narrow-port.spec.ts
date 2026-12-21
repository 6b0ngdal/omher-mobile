// Desktop features a finger on a phone (412px, touch, Bongdal Pocket) could not reach, each given a phone way in. The
// audit that found them: every right-click-only, hover-only, key-only and drag-only entry of the desktop app, pressed at
// 412px. A wide window with a mouse is checked to be as it was where the change could reach it.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { audit, failures } from "./narrow-audit";
import { motionDone } from "./motion";
import { panelTab } from "./narrow-check";
import { feed, mock, openApp, pointAt } from "./term-find-helpers";

const SHOTS = process.env.OMHER_SHOTS || "";
const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } as const;
const smallPhone = { viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true } as const;
type W = { __omherSessions: { startTerminal(agent: string, cwd?: string): string | null }; __opened: unknown[][]; __clipWrites: string[] };

/** A finger held still on the screen at (x, y) for `ms`, then lifted. */
async function hold(page: Page, at: { x: number; y: number }, ms = 700) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
  await page.waitForTimeout(ms);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}
const centre = async (l: Locator) => {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
async function terminal(page: Page): Promise<string> {
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
  await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
  return id;
}
const URL = "https://example.com/docs/start";

test.beforeEach(() => mock("mock.reset"));

test.describe("a web address in a terminal, on a phone", () => {
  test.use(phone);

  test("held on, the terminal's menu opens it or copies it; held off it, the menu has neither", async ({ page }) => {
    await terminal(page);
    await feed(page, `\r\nread ${URL} first\r\n`);
    await hold(page, await pointAt(page, URL, 8, 6));
    const menu = page.getByTestId("term-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("term-menu-openLink")).toBeVisible();
    await page.getByTestId("term-menu-openLink").tap();
    await expect(menu).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as W).__opened.map((a) => a[0]))).toEqual([URL]);

    await hold(page, await pointAt(page, URL, 3, 4));
    await page.getByTestId("term-menu-copyLink").tap();
    expect(await page.evaluate(() => (window as unknown as W).__clipWrites)).toEqual([URL]);

    await hold(page, await pointAt(page, "first"));
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("term-menu-openLink")).toHaveCount(0);
    await expect(menu.getByTestId("term-menu-copyLink")).toHaveCount(0);
  });
});

test.describe("a menu a right-click opens, held open by a finger", () => {
  test.use(phone);

  test("a worktree in the panel: Hand to a bot", async ({ page }) => {
    await openApp(page);
    await page.getByTestId("panel-button").click();
    await panelTab(page, "worktrees");
    const row = page.getByTestId("panel-tree").first();
    await expect(row).toBeVisible();
    await hold(page, await centre(row));
    await expect(page.getByTestId("session-hand")).toBeVisible();
    // the lift did not also open the worktree's changes
    await expect(page.getByTestId("panel-worktrees")).toBeVisible();
    await page.getByTestId("session-hand").tap();
    await expect(page.getByTestId("handover")).toBeVisible();
  });

  test("a terminal's cell in a split's map: the terminal row's menu", async ({ page }) => {
    await terminal(page);
    await hold(page, await centre(page.locator('[data-testid="terminal"] .xterm-screen')));
    await page.getByTestId("term-menu-splitDown").tap();
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    const cell = page.getByTestId("split-cell").first();
    await expect(cell).toBeVisible();
    await hold(page, await centre(cell));
    await expect(page.getByTestId("session-row-menu")).toBeVisible();
  });
});

// Bongdal Pocket: the page remote/phone.js serves (it sets the relay's address before the app loads). What the desktop
// shell opens on its own screen would open on the server's, where nobody sits.
const onPhonePage = (page: Page) => page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" }));

test.describe("Bongdal Pocket offers nothing that would open on the server's screen", () => {
  test.use(phone);

  test("a terminal's menu and its folder's menu: no file manager, no system terminal", async ({ page }) => {
    await onPhonePage(page);
    const id = await terminal(page);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId(`session-${id}`).getByTestId("session-more").tap();
    const menu = page.getByTestId("session-row-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("session-rename")).toBeVisible();
    await expect(menu.getByTestId("session-reveal")).toHaveCount(0);
    await expect(menu.getByTestId("session-system-terminal")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await hold(page, await centre(page.getByTestId("term-group-head").first()));
    const folder = page.getByTestId("term-folder-menu");
    await expect(folder).toBeVisible();
    await expect(folder.getByTestId("term-folder-new")).toBeVisible();
    await expect(folder.getByTestId("term-folder-reveal")).toHaveCount(0);
  });

  test("a file the bot sent downloads to the phone", async ({ page }) => {
    await onPhonePage(page);
    await openApp(page);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("bot-default").click();
    const card = page.getByTestId("bubble-bot").filter({ hasText: "Here they are." }).getByTestId("media-file");
    await expect(card).toBeVisible();
    await expect(card.getByTestId("media-open")).toHaveCount(0);
    await expect(card.getByTestId("media-reveal")).toHaveCount(0);
    const saved = page.waitForEvent("download");
    await card.getByTestId("media-download").tap();
    const d = await saved;
    expect(d.suggestedFilename()).toBe("report.zip");
  });

  test("phone search keeps the query and offers a touch retry after the first download fails", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
    await onPhonePage(page);
    await terminal(page);
    await feed(page, "\r\n바늘 한 개\r\n바늘 두 개\r\n");
    await page.route(/xterm.*addon-search/, (route) => route.abort("internetdisconnected"), { times: 1 });
    await page.getByTestId("session-term-find").tap();
    const query = page.getByTestId("term-find-input");
    await query.fill("바늘");
    const count = page.getByTestId("term-find-count");
    await expect(count).toHaveText("검색 불가");
    const retry = page.getByRole("button", { name: "재시도", exact: true });
    await expect(retry).toBeInViewport();
    const box = (await retry.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "term-find-ko-offline.png") });
    await retry.tap();
    await expect(count).toHaveText(/^[12] \/ 2$/);
    await expect(query).toHaveValue("바늘");
    await expect(query).toBeFocused();
    const mark = page.locator(".tfind-active").first();
    await expect(mark).toBeVisible();
    await expect.poll(async () => {
      const row = await mark.boundingBox();
      const panel = await page.getByTestId("term-find").boundingBox();
      return row && panel && (row.y + row.height <= panel.y || row.y >= panel.y + panel.height);
    }).toBe(true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "term-find-ko-recovered.png") });
    const bar = page.getByTestId("term-find");
    for (const width of [320, 390, 412, 430, 699]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(bar).toBeVisible();
      const buttons = await bar.getByRole("button").evaluateAll((buttons) => buttons.map((b) => b.getBoundingClientRect()));
      expect(buttons, String(width)).toHaveLength(5);
      expect(new Set(buttons.map((b) => b.y)).size, String(width)).toBe(1);
      expect(buttons.every((b) => b.left >= 0 && b.right <= width && b.width >= 44 && b.height >= 44)).toBe(true);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-testid="terminal"] .xterm-helper-textarea').evaluate((input) => {
      input.focus();
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "one\ntwo");
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    const guard = page.getByTestId("term-paste-confirm");
    await expect(guard).toBeVisible();
    expect(await guard.evaluate((el) => {
      const { x, y, width } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + 16));
    })).toBe(true);
    await page.keyboard.press("Escape");
    await expect(guard).toHaveCount(0);
    await expect(bar).toBeVisible();
  });

  test("a delayed file check cannot open an old menu after another tap, focus change or hidden terminal", async ({ page }) => {
    await onPhonePage(page);
    await terminal(page);
    await feed(page, "\r\nsaved /work/notes.txt\r\n");
    const point = await pointAt(page, "notes.txt");
    await page.evaluate(() => {
      const delay = 123456;
      const set = window.setTimeout;
      const w = Object.assign(window, {
        __omherMockFiles: { "/work/notes.txt": "file" },
        __omherMockProbeMs: delay,
        releaseProbe: null as (() => void) | null,
        menus: 0,
      });
      window.setTimeout = (fn, ms, ...args) => {
        if (ms !== delay || typeof fn !== "function") return set(fn, ms, ...args);
        w.releaseProbe = () => fn();
        return 0;
      };
      document.addEventListener("omher-term-menu", () => w.menus++);
    });
    const cdp = await page.context().newCDPSession(page);
    for (const action of ["focus", "tap", "hide", "disconnect", "blur", "keep"]) {
      if (action === "blur") await page.locator('[data-testid="terminal"] .xterm-helper-textarea').focus();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await page.waitForFunction(() => !!(window as unknown as { releaseProbe: unknown }).releaseProbe);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const host = page.getByTestId("terminal");
      if (action === "focus") await page.getByTestId("menu").focus();
      if (action === "disconnect") await page.evaluate(() => { window.dispatchEvent(new Event("omher-relay-down")); });
      if (action === "blur") await page.evaluate(() => { (document.activeElement as HTMLElement)?.blur(); });
      if (action === "tap") await page.touchscreen.tap(point.x, point.y + 32);
      if (action === "hide") await host.evaluate((el) => { el.style.visibility = "hidden"; });
      const menus = await page.evaluate(async () => {
        const w = window as unknown as { releaseProbe: (() => void) | null; menus: number };
        w.releaseProbe!();
        w.releaseProbe = null;
        await new Promise(requestAnimationFrame);
        return w.menus;
      });
      if (action === "hide") await host.evaluate((el) => { el.style.visibility = ""; });
      expect(menus, action).toBe(action === "keep" ? 1 : 0);
    }
    await cdp.detach();
    await expect(page.getByTestId("term-menu-downloadFile")).toBeVisible();
    await page.getByTestId("term-menu-downloadFile").tap();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __omherFileLinkCalls: { op: string }[] }).__omherFileLinkCalls.filter((c) => c.op === "read").length,
    )).toBe(1);
  });

  test("hover and touch on the tail of a long quoted path check only the complete file", async ({ page }) => {
    await onPhonePage(page);
    await terminal(page);
    const path = "/work/" + "a/".repeat(475) + "other Q.txt";
    await page.evaluate((path) => {
      Object.assign(window, { __omherMockFiles: { [path]: "file", "/home/you/code/web-app/Q.txt": "file" } });
    }, path);
    const probes = () => page.evaluate(() => {
      const { __omherFileLinkCalls } = window as unknown as { __omherFileLinkCalls?: { path: string }[] };
      return (__omherFileLinkCalls ?? []).map((call) => call.path);
    });
    await feed(page, `\r\nsaved "${path}"\r\n`);
    const point = await pointAt(page, "Q");
    await page.mouse.move(point.x, point.y);
    await expect.poll(probes).toEqual([path]);
    await hold(page, point);
    await expect(page.getByTestId("term-menu-downloadFile")).toBeVisible();
    expect(await probes()).toEqual([path, path]);
  });

  test("a timed out file check tells the person and never offers a download", async ({ page }) => {
    await onPhonePage(page);
    await terminal(page);
    await page.evaluate(() => {
      Object.assign(window, { __omherMockFiles: { "/work/notes.txt": "file" }, __omherMockProbeMs: 30000 });
    });
    await feed(page, "\r\nsaved /work/notes.txt\r\n");
    await hold(page, await pointAt(page, "notes.txt"));
    await expect(page.getByRole("status").filter({ hasText: "Couldn’t check the file" })).toBeVisible();
    await expect(page.getByTestId("term-menu")).toBeVisible();
    await expect(page.getByTestId("term-menu-downloadFile")).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "term-file-en-timeout.png") });
  });

  test("a file path printed in a terminal downloads to the phone when held", async ({ page }) => {
    await onPhonePage(page);
    await page.addInitScript(() =>
      Object.assign(window, {
        __omherMockFiles: {
          "/home/you/code/web-app/notes.txt": "file",
          "/home/you/code/web-app/run.sh": "exec",
        },
        __omherMockFileBytes: {
          "/home/you/code/web-app/notes.txt": "hello from terminal\n",
        },
      }),
    );
    await terminal(page);
    await feed(page, "\r\nsaved /home/you/code/web-app/notes.txt and /home/you/code/web-app/run.sh\r\n");

    await hold(page, await pointAt(page, "notes.txt", 3, 4));
    const menu = page.getByTestId("term-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("term-menu-downloadFile")).toBeVisible();
    const saved = page.waitForEvent("download");
    await menu.getByTestId("term-menu-downloadFile").tap();
    const d = await saved;
    expect(d.suggestedFilename()).toBe("notes.txt");
    expect(readFileSync(await d.path(), "utf8")).toBe("hello from terminal\n");

    // The path can disappear between the long press and the tap.
    await hold(page, await pointAt(page, "notes.txt", 3, 4));
    await expect(menu.getByTestId("term-menu-downloadFile")).toBeVisible();
    await page.evaluate(() => {
      const w = window as unknown as { __omherMockFiles: Record<string, string> };
      delete w.__omherMockFiles["/home/you/code/web-app/notes.txt"];
    });
    let extra = 0;
    page.on("download", () => extra++);
    await menu.getByTestId("term-menu-downloadFile").tap();
    await expect(page.getByRole("status").filter({ hasText: "Couldn’t download the file" })).toBeVisible();
    expect(extra).toBe(0);
    await page.locator(".phone-notice button").click();
    await expect(page.locator(".phone-notice")).toHaveCount(0);

    // an executable/script path is not openable and must not offer download
    await hold(page, await pointAt(page, "run.sh", 3, 4));
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("term-menu-downloadFile")).toHaveCount(0);
  });

  test("bot reply copy action is always visible and clickable on touch without hover or tap reveal", async ({ page }) => {
    await onPhonePage(page);
    await openApp(page);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("bot-kami").click();
    const bubble = page.getByTestId("bubble-bot").first();
    await expect(bubble).toBeVisible();
    const copy = bubble.getByTestId("copy-answer");
    await expect(copy).toHaveCount(1);
    await expect(copy).toBeVisible();
    const state = await copy.evaluate((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const b = el.closest('[data-testid="bubble-bot"]')?.querySelector(".b")?.getBoundingClientRect();
      return {
        opacity: s.opacity,
        pe: s.pointerEvents,
        belowBubble: b ? r.top >= b.bottom - 2 : false,
      };
    });
    expect(state).toEqual({ opacity: "1", pe: "auto", belowBubble: true });
    await copy.click();
  });
});

test("the desktop app still opens a file the bot sent and shows a terminal's folder (wide window)", async ({ page }) => {
  const id = await terminal(page);
  await page.getByTestId(`session-${id}`).click({ button: "right" });
  await expect(page.getByTestId("session-reveal")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByTestId("bot-default").click();
  const card = page.getByTestId("bubble-bot").filter({ hasText: "Here they are." }).getByTestId("media-file");
  await expect(card.getByTestId("media-open")).toBeVisible();
  await expect(card.getByTestId("media-download")).toHaveCount(0);
});

test("a right-click on a web address keeps the terminal's menu as it was (wide window)", async ({ page }) => {
  await terminal(page);
  await feed(page, `\r\nread ${URL} first\r\n`);
  const at = await pointAt(page, URL, 8, 6);
  await page.mouse.click(at.x, at.y, { button: "right" });
  await expect(page.getByTestId("term-menu")).toBeVisible();
  await expect(page.getByTestId("term-menu-openLink")).toHaveCount(0);
});

const LONG_ASK = "Walk me through the whole retry design and every piece of the upstream budget handling";
const LONG_REPLY = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: the retry layer keeps one budget per upstream and backs off with jitter.`).join("\n\n");

async function openLongPhoneChat(page: Page, theme: "dark" | "light" = "dark") {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await onPhonePage(page);
  await page.addInitScript((th) => localStorage.setItem("omher.theme", th), theme);
  await openApp(page);
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  await mock("mock.answer", { bot: "kami", text: LONG_REPLY });
  await page.getByTestId("composer").fill(LONG_ASK);
  await page.getByTestId("send").tap();
  await expect(page.getByTestId("timeline").getByText("Paragraph 40:")).toBeVisible();
  await expect(page.getByTestId("stop")).toHaveCount(0);
}

async function assertDockedPinnedOwn(page: Page, shotName?: string) {
  const head = page.locator(":is(.main, .main-primary) > .head");
  const pin = page.getByTestId("pinned-own");
  const prev = page.getByTestId("own-prev");
  const next = page.getByTestId("own-next");
  const tl = page.getByTestId("timeline");

  await expect(pin).toBeVisible();
  await expect(prev).toBeVisible();
  await expect(next).toBeVisible();

  const [headBox, pinBox, prevBox, nextBox] = await Promise.all([
    head.boundingBox(),
    pin.boundingBox(),
    prev.boundingBox(),
    next.boundingBox(),
  ]);
  expect(headBox).not.toBeNull();
  expect(pinBox).not.toBeNull();
  expect(prevBox).not.toBeNull();
  expect(nextBox).not.toBeNull();

  // 1. pinned-own 상단이 .main > .head 하단선에 <= 2px 이내로 밀착
  expect(Math.abs(pinBox!.y - (headBox!.y + headBox!.height))).toBeLessThanOrEqual(2);

  // 2. pinned-own, own-prev, own-next 모두 >= 44x44이고 서로 겹치지 않음
  for (const box of [pinBox!, prevBox!, nextBox!]) {
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  expect(pinBox!.x + pinBox!.width).toBeLessThanOrEqual(prevBox!.x + 1);
  expect(prevBox!.x + prevBox!.width).toBeLessThanOrEqual(nextBox!.x + 1);

  const relevantFindings = async () =>
    failures(await audit(page)).filter((f) => !/msg-quote|activity-toggle/.test(f.sel));

  // 3a. pinned-own + own-nav 상태에서 narrow-audit 0건
  expect(await relevantFindings()).toEqual([]);

  // 3b. 위로 스크롤해 jump-bottom 알약과 pinned-own이 함께 떠 있는 상태에서도 0건
  await tl.evaluate((el) => {
    const bubbles = [...el.querySelectorAll<HTMLElement>('[data-testid="bubble-user"]')];
    const lastOwn = bubbles[bubbles.length - 1];
    if (lastOwn) el.scrollTop = Math.min(el.scrollHeight - el.clientHeight - 260, lastOwn.offsetTop + lastOwn.offsetHeight + 80);
    else el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight * 2);
  });
  const jump = page.getByTestId("jump-bottom");
  await expect(jump).toBeVisible();
  await expect(pin).toBeVisible();
  const [jumpBox, composerBox] = await Promise.all([jump.boundingBox(), page.getByTestId("composer-box").boundingBox()]);
  expect(jumpBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect(jumpBox!.y + jumpBox!.height).toBeLessThanOrEqual(composerBox!.y);
  const gapToComposer = composerBox!.y - (jumpBox!.y + jumpBox!.height);
  expect(gapToComposer).toBeGreaterThanOrEqual(4);
  expect(gapToComposer).toBeLessThanOrEqual(24);
  expect(await relevantFindings()).toEqual([]);

  if (shotName && SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(SHOTS, shotName) });
  }

  // 4. pinned-own 탭 시 원래 사용자 말풍선이 .head 하단 아래 가시 영역으로 오고 pinned-own이 사라짐
  await pin.tap();
  const own = page.locator('[data-testid="bubble-user"]', { hasText: LONG_ASK });
  await expect(pin).toHaveCount(0);
  await expect(own).toBeVisible();
  const ownBox = (await own.boundingBox())!;
  const headAfter = (await head.boundingBox())!;
  expect(ownBox.y).toBeGreaterThanOrEqual(headAfter.y + headAfter.height - 1);

  // 3c. pinned-own 없이 own-prev/own-next(away=true)만 떠 있는 상태에서도 audit 0건
  await expect(page.getByTestId("jump-bottom")).toBeVisible();
  await expect(prev).toBeVisible();
  await expect(next).toBeVisible();
  await motionDone(page);
  const [step, bottom] = await Promise.all([prev.boundingBox(), jump.boundingBox()]);
  expect(step!.x).toBeGreaterThanOrEqual(bottom!.x + bottom!.width);
  expect(Math.abs(step!.y - bottom!.y)).toBeLessThan(10);
  expect(await relevantFindings()).toEqual([]);
}

test.describe("docked mobile pinned own prompt (412x915)", () => {
  test.use(phone);

  test("docks flush under the header, keeps 44px touch targets, passes narrow-audit, and jumps cleanly (dark)", async ({ page }) => {
    await openLongPhoneChat(page, "dark");
    await assertDockedPinnedOwn(page, "pinned-mobile-dark.png");
  });

  test("docks flush under the header in light theme", async ({ page }) => {
    await openLongPhoneChat(page, "light");
    await assertDockedPinnedOwn(page, "pinned-mobile-light.png");
  });
});

test.describe("docked mobile pinned own prompt (360x800)", () => {
  test.use(smallPhone);

  test("docks flush under the header and passes narrow-audit on 360px phone", async ({ page }) => {
    await openLongPhoneChat(page, "dark");
    await assertDockedPinnedOwn(page);
  });
});

const REMOTE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "remote");
const PHONE_PICKER_SCRIPT = `${readFileSync(join(REMOTE_DIR, "wire.js"), "utf8")}\n${readFileSync(join(REMOTE_DIR, "phone.js"), "utf8")}`;

test.describe("mobile folder picker and auto-focus guard (412x915)", () => {
  test.use(phone);

  /** The app on a phone page with phone.js loaded over a stand-in relay, and the server folder picker opened from
   *  New session › Folder › Choose. */
  async function openPicker(page: Page, theme: "dark" | "light" = "dark") {
    await page.route("**/api/dirs*", async (route) => {
      const url = new globalThis.URL(route.request().url());
      const dir = url.searchParams.get("path") || "/home/you";
      const body =
        dir === "/home/you/code"
          ? { path: "/home/you/code", parent: "/home/you", home: "/home/you", dirs: ["web-app"] }
          : { path: "/home/you", parent: "/home", home: "/home/you", dirs: ["code", "docs"] };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });

    await openApp(page, { theme });
    await page.evaluate((src) => {
      class FakeWS {
        readyState = 1;
        close() {}
        send() {}
        addEventListener() {}
      }
      const fakeWin: Record<string, unknown> = {
        __OMHER_RELAY__: "ws://127.0.0.1:1/?token=p",
        open: window.open.bind(window),
      };
      const fn = new Function("window", "WebSocket", src);
      fn(fakeWin, FakeWS);
      Object.defineProperty(window, "__omherPickFolder", {
        configurable: true,
        get: () =>
          (fakeWin.__TAURI_INTERNALS__ as { invoke: (c: string, a: unknown) => Promise<string | null> }).invoke("plugin:dialog|open", {
            options: { directory: true, multiple: false, defaultPath: "/home/you", title: "Choose a folder on the server" },
          }),
      });
    }, PHONE_PICKER_SCRIPT);

    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("session-new").click();
    await expect(page.getByTestId("session-menu")).toBeVisible();
    await page.getByTestId("session-folder").click();
    await page.getByTestId("session-choose").click();
    const picker = page.locator("[data-omher-picker]");
    await expect(picker.locator(".sheet")).toBeVisible();
    return picker;
  }

  test("keeps NewSessionMenu popover open while picking a folder via phone.js [data-omher-picker]", async ({ page }) => {
    const picker = await openPicker(page);
    // the sheet in OMHER Desktop 1.3.6's dark --pop (#1b1d23), the phone's colours (app/app.css)
    await expect.poll(() => picker.locator(".sheet").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(27, 29, 35)");
    await expect(picker.locator(".path")).toHaveText("/home/you");

    // Real pointer mousedown + click inside the shadow root must not trigger Popover outside-close.
    await picker.locator("li button", { hasText: "code" }).click();
    await expect(picker.locator(".path")).toHaveText("/home/you/code");
    await expect(page.getByTestId("session-menu")).toBeVisible();
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(SHOTS, "picker-mobile-dark.png") });
    }

    await picker.locator("button.choose").click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByTestId("session-menu")).toBeVisible();
    await expect(page.getByTestId("session-folder")).toContainText("code");
  });

  // The picker follows the theme and the colour set the person picked, with no look of its own and no blur behind it.
  for (const theme of ["dark", "light"] as const)
    test(`the server folder picker is drawn in the app's own look (${theme})`, async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("omher.look", JSON.stringify({ palette: "omh", bubbles: "soft", text: "small", blobs: true })));
      const picker = await openPicker(page, theme);
      await expect(picker.locator(".path")).toHaveText("/home/you");
      const app = await page.evaluate(() => {
        const v = (n: string) => {
          const probe = document.createElement("i");
          probe.style.color = `var(${n})`;
          document.body.append(probe);
          const c = getComputedStyle(probe).color;
          probe.remove();
          return c;
        };
        return { pop: v("--pop"), ink: v("--ink"), bg: v("--bg"), quiet: v("--quiet"), accent: v("--accent"), font: getComputedStyle(document.body).fontFamily };
      });
      const got = await picker.evaluate((host) => {
        const r = host.shadowRoot!;
        const cs = (sel: string) => getComputedStyle(r.querySelector(sel)!);
        const scrim = cs(".scrim");
        const sheet = cs(".sheet");
        return {
          blur: scrim.backdropFilter,
          sheetBg: sheet.backgroundColor,
          sheetRadius: sheet.borderTopLeftRadius === sheet.borderBottomLeftRadius,
          sheetFont: sheet.fontFamily,
          title: cs("h2").color,
          path: cs(".path").color,
          chooseBg: cs("button.choose").backgroundColor,
          chooseInk: cs("button.choose").color,
          tick: cs(".hidden").accentColor,
          scheme: cs(".hidden").colorScheme,
          grab: r.querySelector(".grab") !== null,
        };
      });
      expect(got).toEqual({
        blur: "none",
        sheetBg: app.pop,
        // a card with four round corners, as the desktop's sheets are
        sheetRadius: true,
        sheetFont: app.font,
        title: app.ink,
        path: app.quiet,
        chooseBg: app.ink,
        chooseInk: app.bg,
        tick: app.accent,
        // the checkbox's own parts (its box, its tick) drawn for the theme, not a light box on a dark sheet
        scheme: theme,
        grab: false,
      });
      // a finger presses 44px: every row and button of the sheet
      const small = await picker.evaluate((host) =>
        [...host.shadowRoot!.querySelectorAll<HTMLElement>("li button, .row button")].filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.textContent),
      );
      expect(small).toEqual([]);
    });

  test("does not auto-focus chat composer when switching bots on touch phone", async ({ page }) => {
    await onPhonePage(page);
    await openApp(page);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("bot-friren").click();
    await page.waitForTimeout(200);
    const activeAfterBot = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
    expect(activeAfterBot).not.toBe("composer");
  });

  test("does not auto-focus terminal textarea when opening a terminal on touch phone", async ({ page }) => {
    await onPhonePage(page);
    await openApp(page);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("session-new").click();
    await page.getByTestId("session-agent-claude").click();
    await expect(page.locator('[data-testid="terminal"] .xterm-rows')).toContainText("(mock)");
    await page.waitForTimeout(150);
    const termFocused = await page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") ?? false);
    expect(termFocused).toBe(false);
  });
});

test("desktop keeps auto-focusing composer when switching bots", async ({ page }) => {
  await openApp(page);
  await page.getByTestId("bot-friren").click();
  await expect(page.getByTestId("composer")).toBeFocused();
});

test.describe("compact mobile sidebar tasks integration and terminal cards (412x915)", () => {
  test.use(phone);

  test("drops the GitHub row for the Tasks row's GitHub mark, whose page reaches the same dashboard, and passes narrow-audit", async ({ page }) => {
    await onPhonePage(page);
    await page.addInitScript(() => {
      localStorage.setItem(
        "omher.tasks",
        JSON.stringify({
          source: "github",
          scope: "repo",
          pins: ["example/web-console"],
          folders: {},
          accounts: [{ host: "github.com", login: "example", color: "#4c8dff" }],
        }),
      );
      (window as unknown as Record<string, unknown>).__omherTasks = {
        status: { github: { installed: true, signed_in: true }, gitlab: { installed: false, signed_in: false } },
        items: {},
        gh: {
          installed: true,
          accounts: [{ host: "github.com", login: "example", active: true, state: "success", scopes: ["repo"] }],
          me: {},
          dash: { "example/web-console": { branch: "main", ci: "passed", prs: [], runs: [], releases: [], ahead: 0 } },
          dashFail: {},
        },
      };
    });
    // the dashboard's avatars are on github.com: refuse them so the page's load event does not wait on the network
    await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (r) => r.abort());
    await openApp(page);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);

    await expect(page.getByTestId("tasks-open")).toBeVisible();
    await expect(page.getByTestId("ghdash-bar")).toHaveCount(0);
    const mark = page.getByTestId("tasks-bar-github");
    await expect(mark).toBeVisible();

    const relevant = failures(await audit(page)).filter((f) => !/msg-quote|activity-toggle/.test(f.sel));
    expect(relevant).toEqual([]);

    await mark.tap();
    await page.getByTestId("tasks-scope-gh").tap();
    await expect(page.getByTestId("dash-view")).toBeVisible();
    await expect(page.getByTestId("tasks-scope-gh")).toHaveAttribute("aria-pressed", "true");
  });

  test("the Agents tab shows its rows at full height in the drawer", async ({ page }) => {
    await mock("mock.reset");
    await onPhonePage(page);
    await openApp(page);
    const id = await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/w/alpha"));
    expect(id).toBeTruthy();
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("sidebar-mode-agents").tap();
    await expect(page.getByTestId(`ai-row-term-${id}`)).toBeVisible();
    const rows = page.locator(".ai-row");
    expect(await rows.count(), "bots and the agent terminal are listed").toBeGreaterThan(1);
    const inbox = (await page.getByTestId("agent-inbox").boundingBox())!;
    const last = (await rows.last().boundingBox())!;
    expect(last.height, "an agent row is drawn whole").toBeGreaterThanOrEqual(32);
    expect(inbox.y + inbox.height, "the inbox holds its last row").toBeGreaterThanOrEqual(last.y + last.height - 0.5);
  });

  test("two Claude sessions awaiting a reply in the same folder show distinct aliases", async ({ page }) => {
    await onPhonePage(page);
    await openApp(page);
    const sessions: { alias: string; id: string }[] = [];
    for (const alias of ["검토", "빌드"]) {
      const id = await page.evaluate(name => {
        const w = window as unknown as { __omherSessions: W["__omherSessions"] & { rename(id: string, title: string): void } };
        const id = w.__omherSessions.startTerminal("claude", "/home/you/code/web-app")!;
        w.__omherSessions.rename(id, name);
        return id;
      }, alias);
      await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
      await page.evaluate(id => {
        const w = window as unknown as {
          __omherSessions: { ptyOf(id: string): number };
          __omherMockOut(pty: number, data: string): boolean;
        };
        w.__omherMockOut(w.__omherSessions.ptyOf(id),
          "\x1b[2J\x1b[HDo you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n\r\n Esc to cancel");
      }, id);
      await expect(page.getByTestId(`session-${id}`).getByTestId("term-status")).toHaveAttribute("data-status", "bell");
      sessions.push({ alias, id });
    }
    await page.getByTestId("menu").tap();
    for (const { alias, id } of sessions) {
      const row = page.getByTestId(`session-${id}`);
      await expect(row.getByTestId("term-status")).toHaveAttribute("data-status", "bell");
      await expect(row.getByTestId("session-name")).toHaveText("Claude Code");
      const label = row.getByTestId("session-alias");
      await expect(label).toHaveText(alias);
      await expect(label).toBeInViewport({ ratio: 1 });
      await expect(label).toBeVisible();
      expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "drawer-pending-aliases.png") });
    await page.getByTestId("session-alias").filter({ hasText: "검토" }).tap();
    await expect(page.getByTestId("drawer-scrim")).toBeHidden();
    await expect(page.locator(`[data-testid="terminal"][data-session="${sessions[0].id}"]`)).toBeVisible();
  });

  for (const theme of ["dark", "light"] as const) {
    test(`keeps mobile terminal cards compact 1-line with official agent names, aligned icons, and zero narrow-audit issues (${theme})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await onPhonePage(page);
      await page.addInitScript((th) => {
        localStorage.setItem("omher.theme", th);
        localStorage.setItem(
          "omher.tasks",
          JSON.stringify({
            source: "github",
            scope: "repo",
            pins: ["example/web-console"],
            folders: {},
            accounts: [{ host: "github.com", login: "example", color: "#4c8dff" }],
          }),
        );
        (window as unknown as { __omherMockAgents?: string[] }).__omherMockAgents = [
          "claude",
          "codex",
          "omo",
          "omh",
          "opencode",
          "gemini",
          "agy",
        ];
      }, theme);
      await openApp(page);
      const omoId = (await page.evaluate(() => (window as unknown as { __omherSessions: { startTerminal(a: string, cwd?: string): string | null } }).__omherSessions.startTerminal("omo", "/home/you/code/web-app")))!;
      await expect(page.locator(`[data-testid="terminal"][data-session="${omoId}"] .xterm-rows`)).toContainText("(mock)");
      const rest = await page.evaluate(() => {
        const w = window as unknown as {
          __omherSessions: {
            startTerminal(a: string, cwd?: string): string | null;
            ptyOf(i: string): number | null;
            setSessionFg(i: string, agent: string | null): void;
            rename(i: string, title: string | null): void;
          };
        };
        const cwd = "/home/you/code/web-app";
        const specs = [
          { key: "omh", agent: "omh", expected: "Oh My Hermes" },
          { key: "claude", agent: "claude", expected: "Claude Code" },
          { key: "agy", agent: "agy", expected: "Antigravity CLI" },
          { key: "codex", agent: "codex", expected: "Codex CLI" },
          { key: "hermes", agent: "shell", expected: "Hermes Agent", fg: "hermes" },
          { key: "opencode", agent: "opencode", expected: "OpenCode" },
          { key: "gemini", agent: "gemini", expected: "Gemini CLI" },
          { key: "shell", agent: "shell", expected: "Build Shell", rename: "Build Shell" },
        ] as const;
        return specs.map((s) => {
          const id = w.__omherSessions.startTerminal(s.agent, cwd)!;
          if ("fg" in s && s.fg) w.__omherSessions.setSessionFg(id, s.fg);
          if ("rename" in s && s.rename) w.__omherSessions.rename(id, s.rename);
          if (s.key === "claude") w.__omherSessions.rename(id, "Custom Long Session Title for API Review");
          return { key: s.key, id, expected: s.expected };
        });
      });
      const created = [{ key: "omo", id: omoId, expected: "OmO" }, ...rest];

      const claudeId = created.find((x) => x.key === "claude")!.id;
      const shellId = created.find((x) => x.key === "shell")!.id;
      await expect(page.locator(`[data-testid="terminal"][data-session="${shellId}"] .xterm-rows`)).toContainText("(mock)");
      await page.evaluate(
        ([cid, oid, sid]) => {
          const w = window as unknown as {
            __omherSessions: { ptyOf(i: string): number | null };
            __omherMockOut(pty: number, d: string): boolean;
          };
          const cpty = w.__omherSessions.ptyOf(cid)!;
          w.__omherMockOut(
            cpty,
            "\r\nWorking on retry budget calibration\r\n... 153K/1M (15.3%) (auto) claude-fable-5-2:med...\r\nAsk Hermes anything\r\nclaude · ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n",
          );
          const opty = w.__omherSessions.ptyOf(oid)!;
          w.__omherMockOut(opty, "\x07\r\nDone\r\n");
          const spty = w.__omherSessions.ptyOf(sid)!;
          w.__omherMockOut(spty, "\x1b]9;4;1;50\x07");
        },
        [claudeId, omoId, shellId] as const,
      );
      await page.waitForTimeout(800);
      await page.getByTestId("menu").click();
      await page.waitForTimeout(350);

      const markXs: number[] = [];
      let sawStatusGlyph = false;
      let sawIdleGlyph = false;

      for (const item of created) {
        const row = page.getByTestId(`session-${item.id}`);
        await expect(row).toBeVisible();
        const sub = row.locator(".tr-sub");
        if (await sub.count()) await expect(sub).toBeHidden();

        const name = row.getByTestId("session-name");
        await expect(name).toHaveText(item.expected);
        const nameMetrics = await name.evaluate((el) => {
          const r = document.createRange();
          r.selectNodeContents(el);
          const cs = getComputedStyle(el);
          return {
            rects: [...r.getClientRects()].length,
            whiteSpace: cs.whiteSpace,
            textOverflow: cs.textOverflow,
            height: el.getBoundingClientRect().height,
          };
        });
        expect(nameMetrics.rects, item.key).toBe(1);
        expect(nameMetrics.whiteSpace, item.key).toBe("nowrap");
        expect(nameMetrics.textOverflow, item.key).toBe("ellipsis");
        expect(nameMetrics.height, item.key).toBeLessThanOrEqual(26);

        const rowBox = (await row.boundingBox())!;
        expect(rowBox.height, item.key).toBeGreaterThanOrEqual(43.5);
        expect(rowBox.height, item.key).toBeLessThanOrEqual(48.5);

        const st = await row.getByTestId("term-status").getAttribute("data-status");
        if (st && st !== "idle") sawStatusGlyph = true;
        else sawIdleGlyph = true;

        const markBox = (await row.getByTestId("term-row-mark").boundingBox())!;
        markXs.push(markBox.x);
      }

      expect(sawStatusGlyph).toBe(true);
      expect(sawIdleGlyph).toBe(true);
      const minX = Math.min(...markXs);
      const maxX = Math.max(...markXs);
      expect(maxX - minX).toBeLessThanOrEqual(1);

      const claude = page.getByTestId(`session-${claudeId}`);
      await expect(claude.getByTestId("session-alias")).toBeVisible();
      await claude.getByTestId("session-more").tap();
      const title = page.getByTestId("session-row-menu").getByTestId("session-menu-title");
      await expect(title).toHaveText("Custom Long Session Title for API Review");
      await expect(title).toBeInViewport({ ratio: 1 });
      expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `drawer-alias-${theme}.png`) });
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("session-row-menu")).toBeHidden();

      const relevant = failures(await audit(page)).filter((f) => !/msg-quote|activity-toggle/.test(f.sel));
      expect(relevant).toEqual([]);

      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.waitForTimeout(200);
        await page.screenshot({ path: join(SHOTS, `drawer-mobile-${theme}.png`) });
      }
    });
  }
});

test.describe("mobile agent marks on replies and session header (412x915)", () => {
  test.use(phone);

  test("shows bot mark above mobile reply without narrowing bubble and shows marks on terminal chat", async ({ page }) => {
    await onPhonePage(page);
    await openApp(page);
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("bot-default").click();

    const firstBotFace = page.locator(".msg.a.face:has(> .msg-face:not(.blank)) > .msg-face").first();
    await expect(firstBotFace).toBeVisible();
    const faceBox = (await firstBotFace.boundingBox())!;
    expect(faceBox.width).toBeGreaterThanOrEqual(16);
    expect(faceBox.height).toBeGreaterThanOrEqual(16);

    const firstAuthor = page.locator(".msg.a.face:has(> .msg-face:not(.blank)) > .msg-author").first();
    await expect(firstAuthor).toBeVisible();
    const authorBox = (await firstAuthor.boundingBox())!;
    expect(authorBox.x).toBeGreaterThanOrEqual(faceBox.x + faceBox.width);
    expect(Math.abs(authorBox.y + authorBox.height / 2 - (faceBox.y + faceBox.height / 2))).toBeLessThanOrEqual(4);

    const colBox = (await page.locator(".msg.a.face > .msg-col").first().boundingBox())!;
    expect(colBox.width).toBeGreaterThanOrEqual(360);
    const bubbleBox = (await page.locator(".msg.a.face .b").first().boundingBox())!;
    expect(bubbleBox.y).toBeGreaterThanOrEqual(faceBox.y + faceBox.height);
    expect(bubbleBox.y).toBeGreaterThanOrEqual(authorBox.y + authorBox.height);

    const sid = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
    await expect(page.locator(`[data-testid="terminal"][data-session="${sid}"] .xterm-rows`)).toContainText("(mock)");

    const headMark = page.locator("header.head > .ss-head-mark");
    await expect(headMark).toBeVisible();
    const headMarkBox = (await headMark.boundingBox())!;
    expect(headMarkBox.width).toBeGreaterThanOrEqual(16);
    expect(headMarkBox.height).toBeGreaterThanOrEqual(16);

    const relevant = failures(await audit(page)).filter((f) => !/msg-quote|activity-toggle/.test(f.sel));
    expect(relevant).toEqual([]);
  });
});

test.describe("mobile polish regression checks (412x915)", () => {
  test.use(phone);

  test("keeps sidebar search 44px, the GitHub mark in place of the GitHub row, usage indicator compact, and port chip inline on row 1", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await onPhonePage(page);
    await page.addInitScript(() => {
      localStorage.setItem("omher.lang", "ko");
      localStorage.setItem("omher.theme", "light");
      localStorage.setItem(
        "omher.tasks",
        JSON.stringify({
          source: "github",
          scope: "repo",
          pins: ["example/web-console"],
          folders: {},
          accounts: [{ host: "github.com", login: "example", color: "#4c8dff" }],
        }),
      );
      (window as unknown as Record<string, unknown>).__omherTasks = {
        status: { github: { installed: true, signed_in: true }, gitlab: { installed: false, signed_in: false } },
        items: {},
        gh: {
          installed: true,
          accounts: [{ host: "github.com", login: "example", active: true, state: "success", scopes: ["repo"] }],
          me: {},
          dash: { "example/web-console": { branch: "main", ci: "passed", prs: [], runs: [], releases: [], ahead: 0 } },
          dashFail: {},
        },
      };
    });

    const id = await terminal(page);
    const pty = (await page.evaluate((i) => (window as unknown as { __omherSessions: { ptyOf(x: string): number | null } }).__omherSessions.ptyOf(i), id))!;
    await page.evaluate(
      ([p]) => {
        const w = window as unknown as {
          __omherMockPorts?: Record<number, { port: number; wide: boolean; name: string }[]>;
          __omherMockOut(id: number, d: string): boolean;
        };
        (w.__omherMockPorts ??= {})[p] = [{ port: 3000, wide: false, name: "node" }];
        w.__omherMockOut(p, "\r\nReady on http://localhost:3000\r\n");
      },
      [pty] as const,
    );

    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);

    const row = page.getByTestId(`session-${id}`);
    const portChip = row.getByTestId("term-port");
    await expect(portChip).toHaveCount(1, { timeout: 6_000 });
    await expect(portChip).toHaveText(":3000");

    const searchBox = (await page.getByTestId("bot-search").boundingBox())!;
    expect(searchBox.height).toBeGreaterThanOrEqual(40);
    await expect(page.getByTestId("tasks-bar-github")).toBeVisible();
    await expect(page.getByTestId("ghdash-open")).toHaveCount(0);

    const usageDot = page.getByTestId("usage-claude").locator(".usage-dot.st-limited");
    await expect(usageDot).toBeVisible();
    const dotBox = (await usageDot.boundingBox())!;
    expect(dotBox.width).toBeLessThanOrEqual(12);
    expect(dotBox.height).toBeLessThanOrEqual(5);

    const rowBox = (await row.boundingBox())!;
    expect(rowBox.height).toBeGreaterThanOrEqual(43.5);
    const chipBox = (await portChip.boundingBox())!;
    expect(Math.round(chipBox.height)).toBeLessThanOrEqual(22);
    const moreBox = (await row.getByTestId("session-more").boundingBox())!;
    const closeBox = (await row.getByTestId("session-close").boundingBox())!;
    expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(moreBox.x + 1);
    expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(closeBox.x + 1);

    const drawerAudit = failures(await audit(page)).filter((f) => !/msg-quote|activity-toggle/.test(f.sel));
    expect(drawerAudit).toEqual([]);
  });
});
