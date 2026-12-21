import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { mock } from "./mock-call";
import { motionDone } from "./motion";
import { go, settingsSection } from "./narrow-check";
import { audit, failures } from "./narrow-audit";

const output = process.env.OMHER_SHOTS;
const phones = [[320, 568], [360, 640], [390, 844], [412, 915], [430, 932], [699, 844]] as const;
const scales = [100, 150, 200];
const phone = { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } };
const empty = { cookies: [], origins: [] };
const longBot = "여행일정담당-TravelPlanningAssistantForAnExtendedHoliday731";
const longHost = "travel-planning-department-731.example.invalid";
const tid = (id: string) => `[data-testid="${id}"]`;
const fingerprint = (image: Buffer) => createHash("sha256").update(image).digest("hex");
test.use({
  reducedMotion: "reduce",
  // Repaint complete tiles on both sides of the comparison. With partial
  // raster the same rounded search corners can reuse the previous scale.
  launchOptions: { args: ["--disable-partial-raster", "--run-all-compositor-stages-before-draw"] },
});
test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await page.route(/^(?:https?|wss?):\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  await page.clock.setFixedTime(new Date("2026-12-18T09:00:00Z"));
});
test.afterEach(async () => {
  await mock("mock.reset");
  await mock("bots.rename", { bot: "default", name: "" });
});

async function boot(page: Page, lang: string, theme: string, relay = true) {
  await page.addInitScript(({ lang, theme, relay }) => {
    localStorage.setItem("omher.lang", lang);
    localStorage.setItem("omher.theme", theme);
    if (relay) Object.assign(window, { __OMHER_RELAY__: "ws://127.0.0.1:1/relay" });
    Object.assign(window, { __omherMockAgents: ["claude"] });
  }, { lang, theme, relay });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${lang}`));
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function back(page: Page) {
  const depth = () => page.evaluate(() => history.state?.omherScreens ?? 0);
  await expect.poll(depth).toBeGreaterThan(0);
  const previous = await depth();
  await page.goBack();
  await expect.poll(depth).toBe(previous - 1);
  await motionDone(page);
}

async function swipe(page: Page, from: number, to: number) {
  const client = await page.context().newCDPSession(page);
  try {
    for (const [type, x] of [["touchStart", from], ["touchMove", to], ["touchEnd", to]] as const) {
      await client.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: 180 }] });
    }
  } finally {
    await client.detach();
  }
}

for (const theme of ["light", "dark"]) test.describe(`journey ${theme}`, () => {
  test.use({ ...phone, locale: "ko-KR" });
  test("daily destinations, Back and reopen", async ({ page }) => {
    test.setTimeout(120_000);
    await mock("mock.demo");
    await boot(page, "ko", theme, false);
    const id = (value: string) => page.getByTestId(value);
    const capture = async (scene: string, subject: string) => {
      await motionDone(page);
      await frame(page, `${scene}-${theme}`, tid(subject));
      expect.soft(failures(await audit(page)), scene).toEqual([]);
    };
    const composer = id("composer");
    await expect(composer).toBeEnabled();
    await composer.fill("첫날은 오후부터 731");
    await capture("chat-open", "composer");
    await composer.blur();
    await swipe(page, 4, 190);
    await expect(id("menu")).toHaveAttribute("aria-expanded", "true");
    await capture("drawer-open", "bot-search");
    await id("bot-search").fill("kami");
    await capture("search-open", "bot-search");
    await swipe(page, 180, 8);
    await expect(id("menu")).toHaveAttribute("aria-expanded", "false");
    await capture("search-back", "composer");
    await id("menu").tap();
    await id("bot-search").fill("kami");
    await capture("search-reopen", "bot-search");
    await id("bot-search").fill("");
    await back(page);
    await capture("drawer-back", "composer");
    await id("menu").tap();
    await capture("drawer-reopen", "bot-search");
    await id("nav-home").tap();
    await capture("home-open", "home-jump-board");
    await go(page, "bot-kami");
    await capture("home-back", "composer");
    await go(page, "nav-home");
    await capture("home-reopen", "home-jump-board");
    await go(page, "bot-kami");
    await expect(composer).toHaveValue("첫날은 오후부터 731");
    for (const tab of ["runs", "files"]) {
      for (const stage of ["open", "reopen"]) {
        await id("panel-button").tap();
        await motionDone(page);
        const button = id(`panel-tab-${tab}`);
        if (await button.getAttribute("aria-selected") !== "true") await button.tap();
        await expect(button).toHaveAttribute("aria-selected", "true");
        await capture(`${tab}-${stage}`, tab === "runs" ? "panel-runs" : "files-row-src");
        await back(page);
        await expect(id("window")).not.toHaveClass(/\bpanel-open\b/);
        if (stage === "open") await capture(`${tab}-back`, "composer");
      }
    }
    for (const stage of ["open", "reopen"]) {
      await go(page, "nav-settings");
      await settingsSection(page, "general");
      await capture(`settings-${stage}`, "settings-page-general");
      const seg = id("notify-errors-seg");
      await seg.scrollIntoViewIfNeeded();
      await capture(`notifications-${stage}`, "notify-errors-seg");
      const on = seg.locator('[aria-checked="true"]');
      const original = await on.innerText();
      await seg.locator('[aria-checked="false"]').tap();
      await expect(on).not.toHaveText(original);
      await seg.locator('[aria-checked="false"]').tap();
      await expect(on).toHaveText(original);
      await back(page);
      if (stage === "open") {
        await capture("notifications-back", "composer");
        await capture("settings-back", "composer");
      }
    }
    const sid = await page.evaluate(() => {
      const w = window as Window & { __omherSessions?: { startTerminal(agent: string, cwd: string): string | null } };
      return w.__omherSessions?.startTerminal("claude", "/practice/여행계획/" + "long-folder-".repeat(8) + "731");
    });
    if (!sid) throw new Error("Missing mock terminal");
    await capture("terminal-open", "session-cwd");
    const header = await page.locator(".ss-head-id").boundingBox();
    if (!header) throw new Error("Missing terminal header");
    for (const part of ["title", "cwd", "status", "agent"]) {
      const field = id(`session-${part}`);
      const box = await field.boundingBox();
      if (!box) throw new Error(`Missing ${part}`);
      expect(box.width, part).toBeGreaterThan(24);
      expect(box.x + box.width, part).toBeLessThanOrEqual(header.x + header.width + 1);
      if (part === "title" || part === "cwd") {
        await expect(field).toContainText("731");
        expect(await field.evaluate(e => {
          e.scrollLeft = e.scrollWidth;
          const end = e.scrollLeft > 0 && e.scrollLeft + e.clientWidth >= e.scrollWidth - 1;
          e.scrollLeft = 0;
          return end;
        })).toBe(true);
      } else {
        expect(await field.evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      }
    }
    await back(page);
    await capture("terminal-back", "composer");
    await id("menu").tap();
    await id(`session-${sid}`).locator(".ss-open").tap();
    await capture("terminal-reopen", "session-cwd");
    await back(page);
    await expect(composer).toHaveValue("첫날은 오후부터 731");
    await capture("chat-back", "composer");
    await go(page, "bot-kami");
    await capture("chat-reopen", "composer");
    await mock("mock.ask", { bot: "kami", kind: "approval" });
    await capture("approval", "card-approval");
    await id("card-approval").locator('[data-choice="deny"]').tap();
    await capture("denied", "card-line");
  });

  test("keyboard, attachment, rotation, safe area and breakpoint", async ({ page }) => {
    await boot(page, "ko", theme, false);
    const input = page.getByTestId("composer");
    await expect(input).toBeEnabled();
    await input.fill("일정 731");
    await input.evaluate(el => {
      const data = new DataTransfer();
      data.items.add(new File(["731"], "practice.txt", { type: "text/plain" }));
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: data }));
    });
    await expect(page.getByTestId("attach-chip")).toContainText("practice.txt");
    const client = await page.context().newCDPSession(page);
    await client.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } });
    const safe = await frame(page, `safe-${theme}`, ".composer");
    expect.soft(safe.bottom).toBeLessThanOrEqual(safe.height - 34);
    await client.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 0 } });
    await client.detach();
    for (const [stage, width, height, covered] of [
      ["keyboard", 390, 844, 310], ["rotated", 640, 360, 140], ["edge", 699, 844, 0],
      ["wide", 700, 844, 0], ["return", 390, 844, 0],
    ] as const) {
      await page.setViewportSize({ width, height });
      await input.focus();
      await page.evaluate(inset => {
        const vv = window.visualViewport!;
        Object.defineProperty(vv, "height", { configurable: true, value: innerHeight - inset });
        vv.dispatchEvent(new Event("resize"));
      }, covered);
      await motionDone(page);
      await expect(input).toHaveValue("일정 731");
      await expect(page.getByTestId("attach-chip")).toContainText("practice.txt");
      const m = await frame(page, `${stage}-${theme}`, ".composer", width === 700);
      expect.soft(m.top).toBeGreaterThanOrEqual(0);
      expect.soft(m.bottom).toBeLessThanOrEqual(height - covered);
      if (theme === "dark" && ["keyboard", "rotated", "edge", "wide"].includes(stage)) {
        const bad = await page.addStyleTag({ content: ".window .composer { transform: translateX(100vw) !important }" });
        expect(await input.evaluate(e => e.getBoundingClientRect().left)).toBeGreaterThanOrEqual(width);
        await bad.evaluate(el => el.parentNode!.removeChild(el));
      }
      await expect(input).toBeInViewport();
    }
  });
});

test.describe("first use", () => {
  test.use({ ...phone, locale: "ko-KR", storageState: empty });
  for (const theme of ["light", "dark"]) {
    test(`install help at 320 with page zoom, close and return ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await boot(page, "ko", theme);
      await page.getByTestId("phone-open").tap();
      await go(page, "nav-settings");
      await settingsSection(page, "general");
      await page.evaluate(() => document.documentElement.style.zoom = "2");
      const add = page.getByTestId("phone-add-home");
      for (const stage of ["open", "reopen"]) {
        await add.tap();
        await expect(add).toHaveAttribute("aria-expanded", "true");
        await page.locator(".ps-guide-h").evaluate(el => el.scrollIntoView({ block: "start" }));
        const m = await frame(page, `install-${stage}-${theme}`, ".ps-guide-h");
        expect.soft(m.top).toBeLessThan(568 / 2);
        expect.soft(m.bottom).toBeLessThan(568);
        const step = page.locator(".ps-steps li").first();
        await step.evaluate(el => el.scrollIntoView({ block: "start" }));
        const line = await frame(page, `steps-${stage}-${theme}`, ".ps-steps li");
        expect.soft(line.top).toBeLessThan(568 / 2);
        await page.getByTestId("phone-install-other").tap();
        await expect(page.getByTestId("phone-install")).toHaveAttribute("data-guide", "android");
        await add.tap();
        await expect(page.getByTestId("phone-install")).toHaveCount(0);
        if (stage === "open") await frame(page, `install-back-${theme}`, ".ps-add");
      }
    });

    test(`empty account, disconnected and restored ${theme}`, async ({ page, context }) => {
      await mock("mock.noBots");
      await boot(page, "ko", theme);
      const welcome = page.getByTestId("phone-welcome");
      await expect(welcome).toHaveAttribute("data-state", "nobots");
      await frame(page, `empty-${theme}`, ".ps-state");
      await context.setOffline(true);
      await expect(welcome).toHaveAttribute("data-state", "offline");
      await frame(page, `error-${theme}`, ".ps-help");
      await context.setOffline(false);
      await expect(welcome).toHaveAttribute("data-state", "nobots");
      await frame(page, `restored-${theme}`, ".ps-state");
    });

    test(`first reply focus, pending and result ${theme}`, async ({ page }) => {
      await mock("mock.manual", { bot: "default" });
      await boot(page, "ko", theme);
      const enter = page.getByTestId("phone-open");
      const primary = await enter.evaluate(el => getComputedStyle(el).backgroundColor);
      await page.getByTestId("first-greeting").tap();
      const reply = page.getByTestId("first-reply");
      await reply.locator("select").selectOption("default");
      await reply.locator("textarea").focus();
      await page.keyboard.press("Tab");
      const send = page.getByTestId("first-send");
      await expect(send).toHaveCSS("background-color", primary);
      await expect(enter).not.toHaveCSS("background-color", primary);
      await expect(send).toBeFocused();
      await expect(send).toHaveCSS("outline-style", "solid");
      await frame(page, `draft-${theme}`, ".fr textarea");
      await send.tap();
      await expect(reply).toHaveAttribute("data-state", "checking");
      await frame(page, `pending-${theme}`, ".fr [role=status]");
      const { submits } = await mock<{ submits: { session: string }[] }>("mock.submits");
      expect(submits).toHaveLength(1);
      const session = submits[0].session;
      await mock("mock.emit", { events: [
        { event: "message", bot: "default", session, id: "visual-731", text: "731" },
        { event: "turn.end", bot: "default", session, outcome: "done" },
      ] });
      await expect(reply).toHaveAttribute("data-state", "received");
      await expect(reply.locator("blockquote")).toHaveText("731");
      await reply.locator("blockquote").scrollIntoViewIfNeeded();
      await frame(page, `reply-${theme}`, ".fr blockquote");
      await expect(page.getByTestId("first-next")).toHaveCSS("background-color", primary);
      await page.getByTestId("first-close").tap();
      await expect(enter).toHaveCSS("background-color", primary);
    });
  }
});

// Scale both members of each type pair, not the viewport or the touch targets.
async function typeSize(page: Page, percent: number) {
  await page.locator(".window").evaluate((el, scale) => {
    for (const suffix of ["2xs", "xs", "sm", "md", "lg", "xl", "2xl", "msg"]) {
      for (const prefix of ["fs", "lh"]) {
        const key = `--${prefix}-${suffix}`;
        el.style.removeProperty(key);
        const value = getComputedStyle(el).getPropertyValue(key).trim();
        if (value.endsWith("px")) el.style.setProperty(key, `${parseFloat(value) * scale / 100}px`);
      }
    }
  }, percent);
}

async function proveObstruction(page: Page, selector: string, width: number) {
  const field = page.locator(selector).first();
  const fits = () => field.evaluate((el, right) => {
    const box = el.getBoundingClientRect();
    return box.left >= 0 && box.right <= right && box.width > 0;
  }, width);
  expect(await fits()).toBe(true);
  const bad = await page.addStyleTag({ content: `${selector} { transform: translateX(100vw) !important }` });
  try {
    expect(await fits()).toBe(false);
  } finally {
    await bad.evaluate(el => el.parentNode!.removeChild(el));
  }
  expect(await fits()).toBe(true);
}

// Keep the same font raster, scroll position and live chat for both desktop
// shots. Only the three phone-only sheets are switched, never the app shell.
async function desktopControl(page: Page, disabled: boolean) {
  const found = await page.evaluate(off => {
    const matched: string[] = [];
    for (const style of document.querySelectorAll<HTMLStyleElement>("style[data-vite-dev-id]")) {
      const path = style.dataset.viteDevId ?? "";
      if (!/\/src\/(app\/phone-touch|home\/phone-start|sessions\/phone-head)\.css$/.test(path)) continue;
      if (!style.sheet) throw new Error("Unloaded phone styles");
      style.sheet.disabled = off;
      matched.push(path.split("/").at(-1)!);
    }
    return matched.sort();
  }, disabled);
  expect(found).toEqual(["phone-head.css", "phone-start.css", "phone-touch.css"]);
  await motionDone(page);
}

// Repeat task 15's desktop profile on fresh navigations. Within each sample
// take two unchanged shots, two without phone rules, then restore the rules.
// The static chart, thumbnails, labels and corners stay in every comparison.
test.describe("desktop repeats", () => {
  test.use({ storageState: empty, locale: "ko-KR", viewport: { width: 1440, height: 900 } });
  for (const theme of ["light", "dark"]) test(`paired desktop and settings ${theme}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.addInitScript(th => {
      localStorage.setItem("omher.theme", th);
      Object.assign(window, { __OMHER_RELAY__: "ws://127.0.0.1:1/relay" });
    }, theme);
    if (output) mkdirSync(join(output, "repeats"), { recursive: true });
    for (const round of [1, 2, 3]) {
      await page.goto("/");
      await expect(page.getByRole("textbox", { name: "Hermes에게 메시지" })).toBeVisible();
      await page.evaluate(async path => { await import(path); }, "/src/sessions/phone-head.css");
      for (const scene of ["desktop", "general"]) {
        if (scene === "general") {
          await page.getByTestId("nav-settings").click();
          const section = page.getByTestId("settings-nav-general");
          await section.click();
          await expect(section).toHaveAttribute("aria-current", "page");
          await expect(page.getByTestId("settings-page-general")).toBeVisible();
        }
        await expect(page.getByTestId("phone-install")).toHaveCount(0);
        await motionDone(page);
        const key = `${scene}-1440-${theme}-${round}`;
        const take = async (label: string) => {
          const bytes = await page.screenshot({
            path: output ? join(output, "repeats", `${key}-${label}.png`) : undefined,
            animations: "disabled", caret: "hide",
            mask: [page.locator("video"), page.getByText(/^읽음 · /)], maskColor: "#808080",
          });
          return fingerprint(bytes);
        };
        const first = await take("on1");
        const second = await take("on2");
        await desktopControl(page, true);
        try {
          const control = await take("off1");
          const repeated = await take("off2");
          expect.soft(second, `${key} unchanged`).toBe(first);
          expect.soft(repeated, `${key} disabled repeat`).toBe(control);
          expect.soft(control, `${key} enabled vs disabled`).toBe(first);
        } finally {
          await desktopControl(page, false);
        }
        expect.soft(await take("restored"), `${key} restored`).toBe(first);
      }
    }
  });
});

async function frame(page: Page, name: string, selector: string, wide = false) {
  const subject = page.locator(selector).first();
  await expect(subject).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const metrics = await subject.evaluate(el => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const luminance = (color: string) => {
      const rgb = color.match(/\d+/g)?.slice(0, 3).map(Number);
      if (!rgb || rgb.length !== 3) throw new Error(`Unknown color ${color}`);
      return rgb.map(v => v / 255).reduce((sum, v, i) =>
        sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0);
    };
    const surface = (node: Element | null) => {
      let bg: Element | null = node;
      while (bg && getComputedStyle(bg).backgroundColor === "rgba(0, 0, 0, 0)") bg = bg.parentElement;
      if (!bg) throw new Error("Missing background");
      return luminance(getComputedStyle(bg).backgroundColor);
    };
    const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const contrast = (node: Element) => ratio(luminance(getComputedStyle(node).color), surface(node));
    const win = document.querySelector(".window");
    const group = el.closest(".ps-settings, .ps");
    const copy = group?.querySelectorAll(".ps-note, .ps-steps li, .ps-host, strong, p, button");
    const main = group?.querySelector(".hm-open");
    const actions = Array.from(group?.querySelectorAll<HTMLElement>("button,summary,textarea,select") ?? [])
      .filter(e => e.offsetWidth > 0).map(e => e.getBoundingClientRect());
    const overlap = actions.filter((a, i) => actions.slice(i + 1).some(b =>
      a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)).length;
    const clips = Array.from(group?.querySelectorAll<HTMLElement>("button,h2,h3,p,li,strong,.ps-host") ?? [])
      .filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(e => e.className || e.tagName);
    return {
      width: innerWidth, height: innerHeight, lang: document.documentElement.lang,
      theme: document.documentElement.dataset.theme, narrow: win?.classList.contains("narrow"),
      overflow: document.documentElement.scrollWidth - innerWidth, clips, overlap,
      touch: actions.length ? Math.min(...actions.flatMap(a => [a.width, a.height])) : null,
      top: box.top, bottom: box.bottom, left: box.left, right: box.right, font: parseFloat(style.fontSize),
      label: el.textContent?.trim().length ?? 0,
      headingContrast: group && contrast(el),
      buttonContrast: main && contrast(main),
      boundary: main && ratio(surface(main), surface(main.parentElement)),
      bodyContrast: copy ? Math.min(...Array.from(copy).filter(e => e.getClientRects().length).map(contrast)) : null,
      marker: group?.querySelector("li") ? parseFloat(getComputedStyle(group.querySelector("li")!, "::before").height) : null,
    };
  });
  const paired = wide && /^(desktop|general)-/.test(name);
  if (output || paired) {
    if (output) mkdirSync(output, { recursive: true });
    const shot = (key: string) => page.screenshot({
      path: output ? join(output, `${key}.png`) : undefined, animations: "disabled", caret: "hide",
      mask: wide ? [page.locator("video"), page.getByText(/^(읽음|Read|既読|已读) · /)] : [],
    });
    let control: string | undefined;
    if (paired) {
      await desktopControl(page, true);
      try {
        control = fingerprint(await shot(`control-${name}`));
      } finally {
        await desktopControl(page, false);
      }
    }
    const digest = fingerprint(await shot(name));
    if (output) appendFileSync(join(output, "measurements.jsonl"), JSON.stringify({
      name, ...metrics, digest, control,
    }) + "\n");
    if (paired) expect.soft(digest, name).toBe(control);
  }
  expect.soft(metrics.overflow, name).toBe(0);
  expect.soft(metrics.narrow, name).toBe(!wide);
  expect.soft(metrics.clips, name).toEqual([]);
  expect.soft(metrics.overlap, name).toBe(0);
  if (metrics.touch !== null) expect.soft(metrics.touch, name).toBeGreaterThanOrEqual(44);
  if (metrics.headingContrast !== null) expect.soft(metrics.headingContrast, name).toBeGreaterThanOrEqual(3);
  if (metrics.buttonContrast != null) expect.soft(metrics.buttonContrast, name).toBeGreaterThanOrEqual(4.5);
  if (metrics.boundary != null) expect.soft(metrics.boundary, name).toBeGreaterThanOrEqual(3);
  if (metrics.bodyContrast !== null) expect.soft(metrics.bodyContrast, name).toBeGreaterThanOrEqual(4.5);
  return metrics;
}

for (const lang of ["ko", "en", "ja", "zh"]) for (const theme of ["light", "dark"]) {
  test.describe(`${lang} ${theme}`, () => {
    test.use({ ...phone, locale: lang, storageState: empty });
    // Keep each 18-shot batch inside the existing timeout even on a busy
    // worker. Both batches exercise the full route from Home into Settings.
    for (const widths of [phones.slice(0, 3), phones.slice(3)]) test(`reading matrix from ${widths[0][0]}`, async ({ page }) => {
      test.setTimeout(120_000);
      await mock("bots.rename", { bot: "default", name: longBot });
      await boot(page, lang, theme);
      await expect(page.getByTestId("phone-welcome")).toHaveAttribute("data-state", "connected");
      await expect(page.locator(".hm-profile strong").filter({ hasText: longBot })).toBeVisible();
      await page.getByTestId("phone-open").focus();
      await page.keyboard.press("Tab");
      await expect(page.getByTestId("phone-add-home")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByTestId("first-greeting")).toBeFocused();
      await page.getByTestId("first-greeting").blur();
      // Exercise an unbroken domain without resolving or navigating to it.
      await page.locator(".ps-host").evaluate((el, host) => el.textContent = host, longHost);
      for (const scene of ["start", "guide"]) {
        if (scene === "guide") {
          await page.getByTestId("phone-open").tap();
          await go(page, "nav-settings");
          await settingsSection(page, "general");
          await page.getByTestId("phone-add-home").tap();
          await expect(page.locator(".ps-steps li")).toHaveCount(3);
        }
        for (const [width, height] of widths) {
          await page.setViewportSize({ width, height });
          for (const scale of scales) {
            await typeSize(page, scale);
            const selector = scene === "start" ? ".ps h2" : ".ps-guide-h";
            await page.locator(selector).evaluate(el => el.scrollIntoView({ block: "start" }));
            const m = await frame(page, `${scene}-${width}-${lang}-${theme}-${scale}`, selector);
            if (lang === "ko" && theme === "light" && ((width === 320 && scale === 200) || (width === 390 && scale === 100))) {
              await proveObstruction(page, selector, width);
            }
            if (scene === "start") expect.soft(m.boundary).toBeGreaterThanOrEqual(3);
            expect.soft(m.font).toBe((scene === "start" ? 28 : 16) * scale / 100);
            expect.soft(m.label).toBeGreaterThan(0);
            expect.soft(m.bottom - m.top).toBeLessThan(height / 2);
            if (scene === "guide") {
              expect.soft(m.marker).toBeGreaterThanOrEqual(18 * scale / 100);
            }
            expect.soft(m.top).toBeGreaterThanOrEqual(0);
            expect.soft(m.bottom).toBeLessThanOrEqual(height);
          }
        }
        await typeSize(page, 100);
      }
    });
    test("wide controls", async ({ page }) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width: 700, height: 844 });
      await boot(page, lang, theme);
      await expect(page.getByTestId("composer")).toBeVisible();
      // SessionView is lazy. Include its phone sheet even on a fresh chat.
      await page.evaluate(async path => { await import(path); }, "/src/sessions/phone-head.css");
      await motionDone(page);
      for (const scene of ["desktop", "general"]) {
        if (scene === "general") {
          await page.getByTestId("nav-settings").click();
          await settingsSection(page, "general");
          await motionDone(page);
        }
        for (const width of [700, 768, 1440]) {
          await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
          for (const scale of scales) {
            await typeSize(page, scale);
            await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
            await frame(page, `${scene}-${width}-${lang}-${theme}-${scale}`, scene === "desktop" ? ".composer" : ".st-body", true);
          }
        }
      }
    });
  });
}
