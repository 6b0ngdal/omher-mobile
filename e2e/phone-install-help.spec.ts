// The phone's first screen offers adding an icon without asking for it: "Add to Home Screen" opens the steps for the
// phone in hand (Safari's share sheet, Chrome's menu, or a way out of another app's web view), never on its own, and
// never when the page already runs from an icon. Each connection fact reads as its own state. Desktop widths never
// see any of it. Desktop comparisons mask the video and the mock's read time. OMHER_SHOTS saves the frames;
// OMHER_SHOT_TAG names a before/after pair.
import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import { motionDone } from "./motion";
import { go, settingsSection } from "./narrow-check";

const SHOTS = process.env.OMHER_SHOTS || "";
const TAG = process.env.OMHER_SHOT_TAG || "";
const FIXED = new Date("2026-12-18T09:00:00Z");
const shot = (page: Page, name: string) =>
  SHOTS ? page.screenshot({ path: `${SHOTS}/${name}${TAG ? `-${TAG}` : ""}.png`, animations: "disabled", caret: "hide" }) : Promise.resolve();

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const KAKAO = `${IPHONE} KAKAOTALK 10.9.0`;
const INSTAGRAM = "Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 360.0.0.0";
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

test.use({ storageState: { cookies: [], origins: [] }, locale: "ko-KR" });

test.beforeEach(async () => {
  await mock("mock.reset");
});

async function relayPage(page: Page, theme: "dark" | "light" = "dark", path = "/"): Promise<void> {
  await page.addInitScript((th) => {
    localStorage.setItem("omher.theme", th);
    Object.assign(window, { __OMHER_RELAY__: "ws://127.0.0.1:1/relay" });
  }, theme);
  await page.goto(path);
}

const welcome = (page: Page) => page.getByTestId("phone-welcome");
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

async function tapArea(page: Page, testId: string) {
  const box = await page.getByTestId(testId).boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
}

test.describe("on an iPhone in Safari", () => {
  test.use({ ...PHONE, userAgent: IPHONE });

  for (const theme of ["dark", "light"] as const) {
    test(`the first screen leads with one way in and leaves the icon optional (${theme})`, async ({ page }) => {
      await relayPage(page, theme);
      await expect(welcome(page)).toHaveAttribute("data-state", "connected");
      await expect(page.getByTestId("phone-open")).toHaveText("지금 사용하기");
      const add = page.getByTestId("phone-add-home");
      await expect(add).toHaveAttribute("aria-expanded", "false");
      // nothing about installing shows until the person asks for it
      await expect(page.getByTestId("phone-install")).toHaveCount(0);
      await tapArea(page, "phone-open");
      await tapArea(page, "phone-add-home");
      const open = await page.getByTestId("phone-open").boundingBox();
      const addBox = await add.boundingBox();
      expect((open?.y ?? 0) + (open?.height ?? 0)).toBeLessThanOrEqual(addBox?.y ?? 0);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await shot(page, `p15-390-${theme}-ko-start`);

      const titleBefore = await welcome(page).locator("h2").boundingBox();
      await add.tap();
      const guide = page.getByTestId("phone-install");
      await expect(guide).toHaveAttribute("data-guide", "ios");
      await expect(add).toHaveAttribute("aria-expanded", "true");
      await expect(guide.locator("ol > li")).toHaveCount(3);
      await expect(guide.locator("svg.ps-art")).toBeVisible();
      // the guide opens below: the title and the main button stay where they were
      expect(await welcome(page).locator("h2").boundingBox()).toEqual(titleBefore);
      await motionDone(page);
      await guide.scrollIntoViewIfNeeded();
      await shot(page, `p15-390-${theme}-ko-ios-steps`);

      await page.getByTestId("phone-install-other").tap();
      await expect(guide).toHaveAttribute("data-guide", "android");
      await expect(page.getByTestId("phone-install-other")).toHaveText("iPhone 안내 보기");
      await shot(page, `p15-390-${theme}-ko-android-steps`);

      await add.tap();
      await expect(page.getByTestId("phone-install")).toHaveCount(0);
      await page.getByTestId("phone-open").tap();
      await expect(welcome(page)).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem("omher.onboarded"))).toBe("1");
    });
  }

  test("from a home screen icon there is nothing to add", async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "connected");
    await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
    await expect(page.getByTestId("phone-install")).toHaveCount(0);
    await shot(page, "p15-390-dark-ko-standalone");
    await page.getByTestId("phone-open").tap();
    await enterGeneral(page);
    await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
    await shot(page, "general-standalone-ios");
  });

  test("with no network the screen says so, and still lets the person in", async ({ page, context }) => {
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "connected");
    await context.setOffline(true);
    await expect(welcome(page)).toHaveAttribute("data-state", "offline");
    await expect(page.getByTestId("phone-state")).toHaveText("인터넷 연결 없음");
    await expect(page.getByTestId("phone-state-help")).toBeVisible();
    await expect(page.getByTestId("phone-open")).toBeEnabled();
    await shot(page, "p15-390-dark-ko-offline");
    await context.setOffline(false);
    await expect(welcome(page)).not.toHaveAttribute("data-state", "offline");
  });

  test("a sign-in answered in place of the app reads as an expired sign-in", async ({ page }) => {
    await page.routeWebSocket(/\?token=e2e$/, (ws) => ws.close());
    await page.route("**/manifest.webmanifest", (route) => route.fulfill({ status: 302, headers: { location: "https://sign-in.example/login" } }));
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "expired");
    await expect(page.getByTestId("phone-signin")).toHaveText("다시 로그인하기");
    await expect(page.getByTestId("phone-open")).toHaveCount(0);
    await shot(page, "p15-390-dark-ko-expired");
  });

  test("a server that does not answer is not called an expired sign-in", async ({ page }) => {
    await page.routeWebSocket(/\?token=e2e$/, (ws) => ws.close());
    await page.route("**/manifest.webmanifest", (route) => route.fulfill({ status: 200, contentType: "application/manifest+json", body: "{}" }));
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "unreachable");
    await expect(page.getByTestId("phone-signin")).toHaveCount(0);
    await shot(page, "p15-390-dark-ko-unreachable");
  });

  test("a blank second closed probe keeps sign-in until the bridge opens", async ({ page }) => {
    // Fail handshakes, not established connections: an open event would legitimately clear the refusal.
    await page.addInitScript(() => {
      const Socket = window.WebSocket;
      window.WebSocket = new Proxy(Socket, {
        construct(target, args) {
          if (String(args[0]).endsWith("?token=e2e") && !document.documentElement.hasAttribute("data-reopen")) {
            const socket = new Socket(args[0]);
            socket.close();
            return socket;
          }
          return Reflect.construct(target, args);
        },
      });
    });
    let probes = 0;
    let refused = false;
    await page.route("**/manifest.webmanifest", async route => {
      const status = refused ? 204 : 403;
      await route.fulfill({ status, body: "" });
      if (status === 204) probes++;
    });
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "expired");
    refused = true;
    await expect.poll(() => probes).toBeGreaterThanOrEqual(1);
    await motionDone(page);
    await expect(page.getByTestId("phone-signin")).toBeVisible();
    await shot(page, "second-probe");
    await page.evaluate(() => document.documentElement.setAttribute("data-reopen", ""));
    await expect(welcome(page)).toHaveAttribute("data-state", "connected");
    await expect(page.getByTestId("phone-signin")).toHaveCount(0);
    await expect(page.getByTestId("phone-open")).toBeEnabled();
  });

  test("a server with no bots says so apart from a connected one", async ({ page }) => {
    await mock("mock.noBots");
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "nobots");
    await expect(page.getByTestId("phone-state")).toHaveText("연결됨 · 봇 없음");
  });
});

/** A stand-in for Chrome's beforeinstallprompt: `prompt` counts its calls (or is refused), `userChoice` answers `outcome`.
 *  Returns whether the page held it back from the browser's own banner. */
const offerInstall = (page: Page, outcome: "accepted" | "dismissed" | "refused") =>
  page.evaluate((how) => {
    const w = window as unknown as { __prompts?: number };
    w.__prompts ??= 0;
    const e = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: async () => {
        w.__prompts! += 1;
        if (how === "refused") throw new DOMException("not allowed", "NotAllowedError");
      },
      userChoice: how === "refused" ? new Promise(() => {}) : Promise.resolve({ outcome: how }),
    });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  }, outcome);
const prompts = (page: Page) => page.evaluate(() => (window as unknown as { __prompts?: number }).__prompts ?? 0);

async function enterGeneral(page: Page) {
  await go(page, "nav-settings");
  await settingsSection(page, "general");
  await motionDone(page);
}

for (const [locale, label, width] of [
  ["ko-KR", "홈 화면에 추가", 390], ["en-US", "Add to Home Screen", 320],
  ["ja-JP", "ホーム画面に追加", 390], ["zh-CN", "添加到主屏幕", 320],
] as const) {
  test.describe(`returning phone ${locale}`, () => {
    test.use({ ...PHONE, locale, userAgent: IPHONE, viewport: { width, height: width === 320 ? 568 : 844 } });
    for (const theme of ["dark", "light"] as const) {
      test(`settings roundtrip (${theme})`, async ({ page }) => {
        await relayPage(page, theme);
        await page.getByTestId("phone-open").tap();
        await expect(welcome(page)).toHaveCount(0);
        await page.reload();
        await expect(page.getByTestId("home-jump-board")).toBeVisible();
        await enterGeneral(page);
        const name = `general-${width}-${locale}-${theme}`;
        await shot(page, name);
        const add = page.getByTestId("settings-page-general").getByTestId("phone-add-home");
        await expect(add).toContainText(label);
        await expect(add).toHaveAttribute("aria-expanded", "false");
        await tapArea(page, "phone-add-home");
        await add.tap();
        const guide = page.getByTestId("phone-install");
        await expect(guide).toHaveAttribute("data-guide", "ios");
        await expect(guide.locator("ol > li")).toHaveCount(3);
        await tapArea(page, "phone-install-other");
        await guide.scrollIntoViewIfNeeded();
        await shot(page, `${name}-steps`);
        await page.getByTestId("phone-install-other").tap();
        await expect(guide).toHaveAttribute("data-guide", "android");
        expect(await guide.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
        await add.tap();
        await expect(guide).toHaveCount(0);
        await settingsSection(page, "appearance");
        await expect(add).toHaveCount(0);
        await settingsSection(page, "general");
        await expect(add).toHaveAttribute("aria-expanded", "false");
        await add.tap();
        await expect(guide).toBeVisible();
        await expect(welcome(page)).toHaveCount(0);
      });
    }
  });
}

test.describe("on an Android phone in Chrome", () => {
  test.use({ ...PHONE, userAgent: ANDROID });

  test("Chrome's own install offer waits for a tap, and closing it stays the answer", async ({ page }) => {
    await relayPage(page, "light");
    await expect(welcome(page)).toHaveAttribute("data-state", "connected");
    // held back from the browser's own banner, and not shown until the person opens the steps
    expect(await offerInstall(page, "dismissed")).toBe(true);
    expect(await prompts(page)).toBe(0);
    const add = page.getByTestId("phone-add-home");
    await add.tap();
    const guide = page.getByTestId("phone-install");
    await expect(guide).toHaveAttribute("data-guide", "android");
    await guide.scrollIntoViewIfNeeded();
    await shot(page, "p15-390-light-ko-android-offer");
    await page.getByTestId("phone-install-prompt").tap();
    const said = "설치를 닫았어요. 나중에 ⋮ 메뉴에서 언제든 추가할 수 있어요.";
    await expect(guide.getByRole("status")).toHaveText(said);
    await expect(page.getByTestId("phone-install-prompt")).toHaveCount(0);
    expect(await prompts(page)).toBe(1);

    // closing and reopening the steps, or Chrome offering again, does not ask a second time
    await add.tap();
    await expect(guide).toHaveCount(0);
    expect(await offerInstall(page, "dismissed")).toBe(true);
    await add.tap();
    await expect(page.getByTestId("phone-install").getByRole("status")).toHaveText(said);
    await expect(page.getByTestId("phone-install-prompt")).toHaveCount(0);
    expect(await prompts(page)).toBe(1);
    await page.getByTestId("phone-open").tap();
    await enterGeneral(page);
    await expect(add).toHaveAttribute("aria-expanded", "false");
    await add.tap();
    await expect(guide.getByRole("status")).toHaveText(said);
    expect(await offerInstall(page, "accepted")).toBe(true);
    await expect(page.getByTestId("phone-install-prompt")).toHaveCount(0);
    expect(await prompts(page)).toBe(1);
    await guide.scrollIntoViewIfNeeded();
    await shot(page, "general-android-dismissed");
  });

  test("an install the browser refuses leaves no error behind and no button to press again", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "connected");
    expect(await offerInstall(page, "refused")).toBe(true);
    await page.getByTestId("phone-add-home").tap();
    await page.getByTestId("phone-install-prompt").tap();
    await expect(page.getByTestId("phone-install").getByRole("status")).toBeVisible();
    await expect(page.getByTestId("phone-install-prompt")).toHaveCount(0);
    expect(await prompts(page)).toBe(1);
    expect(errors).toEqual([]);
  });

  test("an app shown from its icon offers no install", async ({ page }) => {
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (q: string) => (q.includes("display-mode: standalone") ? ({ ...real(q), matches: true, media: q } as MediaQueryList) : real(q));
    });
    await relayPage(page);
    await expect(welcome(page)).toHaveAttribute("data-state", "connected");
    await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
    await page.getByTestId("phone-open").tap();
    await enterGeneral(page);
    await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
    await expect(page.getByTestId("phone-install")).toHaveCount(0);
    await shot(page, "general-standalone-android");
  });
});

test.describe("inside another app's web view", () => {
  test.use({ ...PHONE, userAgent: KAKAO });

  test("an iPhone is shown the way out to Safari and can copy the address", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __copied: string[] };
      w.__copied = [];
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (s: string) => void w.__copied.push(s) } });
    });
    await relayPage(page);
    await page.getByTestId("phone-add-home").tap();
    const guide = page.getByTestId("phone-install");
    await expect(guide).toHaveAttribute("data-guide", "inapp");
    await expect(page.getByTestId("phone-open-chrome")).toHaveCount(0);
    await page.getByTestId("phone-copy").scrollIntoViewIfNeeded();
    await motionDone(page);
    const before = await page.getByTestId("phone-copy").boundingBox();
    await page.getByTestId("phone-copy").tap();
    await expect(page.getByTestId("phone-copy-status")).toHaveText("주소를 복사했어요.");
    expect(await page.getByTestId("phone-copy").boundingBox()).toEqual(before);
    const origin = await page.evaluate(() => location.origin);
    expect(await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied)).toEqual([origin]);
    await expect(page.getByTestId("phone-address")).toHaveText(origin);
    await guide.scrollIntoViewIfNeeded();
    await shot(page, "p15-390-dark-ko-inapp-ios");
  });

  test("a refused copy leaves the address to select by hand", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { throw new DOMException("denied", "NotAllowedError"); } } });
    });
    await relayPage(page);
    await page.getByTestId("phone-add-home").tap();
    await page.getByTestId("phone-copy").tap();
    await expect(page.getByTestId("phone-copy-status")).toHaveText("복사하지 못했어요. 주소를 길게 눌러 복사해 주세요.");
    await expect(page.getByTestId("phone-address")).toHaveCSS("user-select", "all");
  });
});

test.describe("inside an Android app's web view", () => {
  test.use({ ...PHONE, userAgent: INSTAGRAM });

  test("Chrome opens the server's address and nothing else of the link", async ({ page }) => {
    await relayPage(page, "light", "/somewhere?from=share#x");
    await page.getByTestId("phone-add-home").tap();
    const link = page.getByTestId("phone-open-chrome");
    const host = await page.evaluate(() => location.host);
    await expect(link).toHaveAttribute("href", `intent://${host}/#Intent;scheme=https;package=com.android.chrome;end`);
    await tapArea(page, "phone-open-chrome");
    await page.getByTestId("phone-install").scrollIntoViewIfNeeded();
    await shot(page, "p15-390-light-ko-inapp-android");
    await page.getByTestId("phone-open").tap();
    await enterGeneral(page);
    await page.getByTestId("phone-add-home").tap();
    await expect(link).toHaveAttribute("href", `intent://${host}/#Intent;scheme=https;package=com.android.chrome;end`);
    await expect(page.getByTestId("phone-address")).toHaveText(new URL(page.url()).origin);
    await tapArea(page, "phone-open-chrome");
    await tapArea(page, "phone-copy");
    await page.getByTestId("phone-install").scrollIntoViewIfNeeded();
    await shot(page, "general-android-inapp");
  });
});

test.describe("in English at 320px", () => {
  test.use({ ...PHONE, viewport: { width: 320, height: 568 }, locale: "en-US", userAgent: IPHONE });
  for (const theme of ["dark", "light"] as const) {
    test(`the first screen and its steps fit (${theme})`, async ({ page }) => {
      await relayPage(page, theme);
      await expect(page.getByTestId("phone-open")).toHaveText("Start using it now");
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await shot(page, `p15-320-${theme}-en-start`);
      await page.getByTestId("phone-add-home").tap();
      await expect(page.getByTestId("phone-install")).toBeVisible();
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await motionDone(page);
      await page.getByTestId("phone-install").scrollIntoViewIfNeeded();
      await shot(page, `p15-320-${theme}-en-ios-steps`);
    });
  }
});

test.describe("at 320px with the page zoomed to 200%", () => {
  test.use({ ...PHONE, viewport: { width: 320, height: 568 }, userAgent: IPHONE });
  test("General guide wraps at double size", async ({ page }) => {
    await relayPage(page, "light");
    await page.getByTestId("phone-open").tap();
    await enterGeneral(page);
    await page.evaluate(() => (document.documentElement.style.zoom = "2"));
    const add = page.getByTestId("phone-add-home");
    await add.tap();
    const guide = page.getByTestId("phone-install");
    await expect(guide).toBeVisible();
    await guide.scrollIntoViewIfNeeded();
    await shot(page, "general-320-light-ko-zoom200");
    await guide.locator("ol > li").first().scrollIntoViewIfNeeded();
    await shot(page, "general-320-light-ko-zoom200-text");
    for (const item of [add, guide]) {
      expect(await item.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    }
    await page.getByTestId("phone-install-other").tap();
    await expect(guide).toHaveAttribute("data-guide", "android");
  });

  test("nothing is cut off sideways", async ({ page }) => {
    await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => (document.documentElement.style.zoom = "2")));
    await relayPage(page, "light");
    await expect(welcome(page)).toHaveAttribute("data-state", "connected");
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await shot(page, "p15-320-light-ko-zoom200");
    await page.getByTestId("phone-add-home").tap();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.getByTestId("phone-install").scrollIntoViewIfNeeded();
    await shot(page, "p15-320-light-ko-zoom200-steps");
  });
});

test.describe("with reduced motion", () => {
  test.use({ ...PHONE, userAgent: IPHONE, reducedMotion: "reduce" });
  test("the steps appear without moving", async ({ page }) => {
    await relayPage(page);
    await page.getByTestId("phone-add-home").tap();
    await expect(page.getByTestId("phone-install")).toBeVisible();
    const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").map((a) => (a as CSSAnimation).animationName ?? ""));
    expect(running.filter((n) => n.startsWith("ps-"))).toEqual([]);
  });
});

test("a link that opens a bot still skips the first screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await relayPage(page, "dark", "/?omherBot=kami");
  await expect(page.locator(".window")).toBeVisible();
  await expect(welcome(page)).toHaveCount(0);
});

test("a desktop-width window leaves the browser's own install offer alone", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await relayPage(page);
  await expect(page.locator(".window")).toBeVisible();
  expect(await offerInstall(page, "dismissed")).toBe(false);
});

test("a narrow window without the phone relay has no install help", async ({ page }) => {
  await page.setViewportSize(PHONE.viewport);
  await page.goto("/");
  await go(page, "nav-settings");
  await page.getByTestId("settings-nav-general").click();
  await expect(page.getByTestId("settings-page-general")).toBeVisible();
  await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
});

for (const theme of ["dark", "light"] as const) {
  test(`desktop General has no phone guide (${theme})`, async ({ page }) => {
    await page.clock.setFixedTime(FIXED);
    await page.setViewportSize({ width: 1440, height: 900 });
    await relayPage(page, theme);
    await page.getByTestId("nav-settings").click();
    await page.getByTestId("settings-nav-general").click();
    await expect(page.getByTestId("settings-page-general")).toBeVisible();
    await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
    await expect(page.getByTestId("phone-install")).toHaveCount(0);
    await motionDone(page);
    if (SHOTS) await page.screenshot({
      path: `${SHOTS}/general-1440-${theme}-${TAG}.png`, animations: "disabled", caret: "hide",
      mask: [page.locator("video"), page.getByText(/^읽음 · /)], maskColor: "#808080",
    });
  });

  test(`desktop width draws its home unchanged (${theme})`, async ({ page }) => {
    await page.clock.setFixedTime(FIXED);
    await page.setViewportSize({ width: 1440, height: 900 });
    await relayPage(page, theme);
    await expect(page.getByRole("textbox", { name: "Hermes에게 메시지" })).toBeVisible();
    await expect(welcome(page)).toHaveCount(0);
    await expect(page.getByTestId("phone-install")).toHaveCount(0);
    await motionDone(page);
    if (SHOTS) await page.screenshot({
      path: `${SHOTS}/desktop-1440-${theme}${TAG ? `-${TAG}` : ""}.png`, animations: "disabled", caret: "hide",
      // a video's first frame lands whenever its file does, and the mock stamps a read receipt with its own clock:
      // the same boxes every run, whatever they show
      mask: [page.locator("video"), page.getByText(/^읽음 · /)], maskColor: "#808080",
    });
  });
}
