import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mockOp, SHOTS } from "./narrow-check";
import { installGate, release } from "./queue-helpers";
import { mock } from "./term-find-helpers";
import { chatFromHome } from "./phone-chat";
import type { OmherPushBridge } from "../src/settings/PushSettings";
import type { SessionsStore } from "../src/sessions/sessions";
import type { SessionHost } from "../src/sessions/host";
import type { ShellHost } from "../src/terminal/host";

const requestUpdate = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new CustomEvent("omher-before-update", { cancelable: true })));

async function capture(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `notice-${name}.png`) });
  writeFileSync(join(SHOTS, `notice-${name}.aria.txt`), await page.getByRole("main").ariaSnapshot());
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

test.describe("phone notices", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" });
      Object.defineProperty(navigator, "serviceWorker", { value: new EventTarget() });
    });
  });

  test("opens the account page and home from cold and warm quota alerts", async ({ page }) => {
    await page.goto("/?omherPage=accounts");
    await expect(page.getByTestId("accounts-page")).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
    await page.evaluate(() => {
      navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
        data: { type: "omher:notification-click", page: "home" },
      }));
    });
    await expect(page.getByTestId("home-summary")).toBeVisible();
  });

  test("reports the exact thread in view and never the main chat behind it", async ({ page }) => {
    const { threads } = await mockOp("mock.threads", {
      bot: "kami", threads: [{ title: "질문방", messages: [["assistant", "스레드 알림"]] }],
    }) as { threads: string[] };
    type Focus = Parameters<OmherPushBridge["focus"]>[0];
    type Reports = { focusReports: { target: Focus; inThread: boolean }[] };
    await page.addInitScript(() => {
      const focusReports: Reports["focusReports"] = [];
      Object.assign(window, { focusReports, __OMHER_PUSH__: {
        health: async () => ({ health: {}, prefs: {} }),
        focus: async (target: Focus) => {
          const timeline = document.querySelector('[data-testid="timeline"]');
          focusReports.push({ target, inThread: !!timeline?.textContent?.includes("스레드 알림") });
        },
      } });
    });
    await page.goto("/?omherBot=kami&omherFolder=" + encodeURIComponent(threads[0]));
    await expect(page.getByTestId("timeline").getByText("스레드 알림")).toBeVisible();
    const expected = { bot: "kami", session: threads[0], focused: true };
    await expect.poll(() => page.evaluate(() => (window as unknown as Reports).focusReports.at(-1)?.target))
      .toMatchObject(expected);
    const { reports, before } = await page.evaluate(() => {
      const reports = (window as unknown as Reports).focusReports;
      const before = reports.length;
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
      return { reports, before };
    });
    expect(reports.slice(before).map(r => r.target)).toContainEqual(expected);
    for (const { target, inThread } of reports) {
      if (inThread && target.focused) expect(target).toEqual(expected);
    }
  });

  for (const leave of [false, true]) {
    test("a cold thread notification " + (leave ? "yields to a later tap" : "waits for the first listing"), async ({ page }) => {
      const bot = "kami", mark = "이 스레드의 질문입니다";
      const { threads } = await mockOp("mock.threads", {
        bot, threads: [{ title: "질문방", messages: [["assistant", mark]] }],
      }) as { threads: string[] };
      await installGate(page, "thread.list");
      await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
      await page.goto("/?omherBot=kami&omherFolder=" + encodeURIComponent(threads[0]));
      await page.waitForFunction(() => !!window.queueGate.release);
      // Do not navigate to chat ourselves: that would cancel the pending notification.
      await expect(page.getByTestId("home-summary")).toBeVisible();
      await expect(page.getByTestId("composer")).toHaveCount(0);
      expect(new URL(page.url()).search).toBe("");
      await expect(page.getByText("이 기기에서 해당 대화를 찾을 수 없어요.")).toHaveCount(0);
      if (leave) {
        await page.getByTestId("menu").tap();
        await page.getByTestId("bot-friren").tap();
        await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
      }
      await release(page);
      await expect(page.getByTestId("thread-row-" + threads[0])).toHaveCount(1);
      const target = page.getByTestId("timeline").getByText(mark);
      if (leave) {
        await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
        await expect(target).toHaveCount(0);
        await page.evaluate(({ bot, session }) => {
          navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
            data: { type: "omher:notification-click", bot, session },
          }));
        }, { bot, session: threads[0] });
      }
      await expect(target).toBeVisible();
      await expect(page.getByTestId("composer")).toBeVisible();
      await capture(page, leave ? "thread-warm" : "thread-cold");
    });
  }

  test("unconfirmed closes, missing input and skipped output remain distinct and never dismiss each other", async ({ page }) => {
    await page.goto("/");
    await chatFromHome(page);
    const editor = page.getByTestId("composer");
    await editor.fill("keep me");
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("omher-output-gap"));
      window.dispatchEvent(new CustomEvent("omher-close-unknown"));
      window.dispatchEvent(new CustomEvent("omher-input-unknown"));
    });
    const status = page.getByRole("status");
    await expect(status.filter({ hasText: "Check the terminal before typing again" })).toBeVisible();
    await page.locator(".phone-notice button").tap();
    await expect(status.filter({ hasText: "Terminal close unconfirmed" })).toBeVisible();
    await page.locator(".phone-notice button").tap();
    await expect(status.filter({ hasText: "Some terminal output was lost" })).toBeVisible();
    await expect(editor).toHaveValue("keep me");
  });

  test("recovery follows each affected terminal across a switch and dismisses it once", async ({ page }) => {
    await page.goto("/");
    await chatFromHome(page);
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.evaluate(async () => {
      const host: SessionHost = (await import("/src/sessions/host.ts" as string)).getHost();
      const start = host.start.bind(host);
      host.start = async (...args) => {
        const id = await start(...args);
        if (typeof id !== "number") throw new Error("Missing mock PTY");
        return { id, localChannel: 900 + id };
      };
      const calls: string[] = [];
      Object.assign(window, { recoveryCalls: calls, __omherCloseGraceMs: 0 });
      host.write = async () => { calls.push("write"); throw new Error("lost reply"); };
      host.close = async () => { calls.push("close"); throw new Error("lost reply"); };
    });
    const start = async (label: string) => {
      const row = await page.evaluate(async label => {
        const s: SessionsStore = (await import("/src/sessions/sessions.ts" as string)).getSessions();
        await s.loadAgents();
        const id = s.startTerminal("claude", "/workspace/project")!;
        s.rename(id, label);
        return id;
      }, label);
      await page.waitForFunction(row => (window as unknown as { __omherSessions: SessionsStore }).__omherSessions.canType(row), row);
      return row;
    };
    const first = await start("Apollo");
    const second = await start("Beacon");
    await page.evaluate(([first, second]) => {
      const s = (window as unknown as { __omherSessions: SessionsStore }).__omherSessions;
      for (const id of [first, first, second]) s.pressKey(id, { kind: "text", text: "private input", ctrl: false });
    }, [first, second]);
    const status = page.locator('.phone-notice [role="status"]');
    const dismiss = page.locator(".phone-notice button");
    await expect(status).toContainText("Check the terminal before typing again");
    await capture(page, "two-sessions");
    await expect(status).toContainText("Apollo");
    await expect(status).not.toContainText("private input");
    await page.evaluate(([first, second]) => {
      const s = (window as unknown as { __omherSessions: SessionsStore }).__omherSessions;
      const id = s.ptyOf(first)!;
      const detail = { id, channel: 900 + id };
      window.dispatchEvent(new CustomEvent("omher-input-unknown", { detail }));
      window.dispatchEvent(new CustomEvent("omher-output-gap", { detail }));
      s.rename(second, "Changed");
      s.close(first);
    }, [first, second]);
    await dismiss.tap();
    await expect(status).toContainText("Beacon");
    await expect(status).toContainText("Check the terminal before typing again");
    await dismiss.tap();
    await expect(status).toContainText("Terminal close unconfirmed");
    await expect(status).toContainText("Apollo");
    await dismiss.tap();
    await expect(status).toContainText("Some terminal output was lost");
    await expect(status).toContainText("Apollo");
    await dismiss.tap();
    await expect(status).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { recoveryCalls: string[] }).recoveryCalls))
      .toEqual(["write", "write", "write", "close"]);
  });

  test("a panel write and replay gap identify the pane, while a stale binding stays anonymous", async ({ page }) => {
    await page.goto("/");
    await chatFromHome(page);
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.evaluate(async () => {
      const shell: ShellHost = (await import("/src/terminal/host.ts" as string)).getShellHost();
      const start = shell.start.bind(shell);
      shell.start = async (...args) => {
        const row = await start(...args);
        const detail = { id: row.id, channel: 477 };
        Object.assign(window, { panelTarget: detail });
        return { ...row, localChannel: detail.channel };
      };
      shell.write = async () => { throw new Error("lost reply"); };
      const panel = await import("/src/terminal/state.ts" as string);
      panel.setTerminalCwd("/workspace/Orion");
      panel.addTerminalTab();
    });
    const pane = page.getByTestId("termpanel-terminal");
    await expect(pane.locator(".xterm-rows")).toContainText("login shell in");
    await pane.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("x");
    const status = page.locator('.phone-notice [role="status"]');
    const dismiss = page.locator(".phone-notice button");
    await expect(status).toContainText("Check the terminal before typing again");
    await expect(status).toContainText("Bottom terminal 1 · Orion");
    await page.evaluate(() => {
      const { panelTarget } = window as unknown as { panelTarget: { id: number; channel: number } };
      window.dispatchEvent(new CustomEvent("omher-input-unknown", { detail: panelTarget }));
      window.dispatchEvent(new CustomEvent("omher-output-gap", { detail: panelTarget }));
      window.dispatchEvent(new CustomEvent("omher-output-gap", {
        detail: { ...panelTarget, channel: 478, name: "untrusted", data: "private input" },
      }));
    });
    await dismiss.tap();
    await expect(status).toContainText("Some terminal output was lost");
    await expect(status).toContainText("Bottom terminal 1 · Orion");
    await capture(page, "panel-gap");
    await dismiss.tap();
    await expect(status).toHaveText("Some terminal output was lost while reconnecting. Check the latest result.");
    await dismiss.tap();
    await expect(status).toHaveCount(0);
  });

  test("a notice keeps the latest message in view unless the reader scrolled back", async ({ page }) => {
    await page.goto("/");
    await chatFromHome(page);
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    const timeline = page.getByTestId("timeline");
    const gap = () => timeline.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    const status = page.getByRole("status").filter({ hasText: "Save your work" });
    await expect(page.getByTestId("bubble-user").last()).toBeVisible();
    await timeline.press("End");
    await expect.poll(gap).toBeLessThan(2);
    await capture(page, "pinned-before");
    expect(await requestUpdate(page)).toBe(false);
    await expect(status).toBeVisible();
    await capture(page, "pinned-after");
    await expect.poll(gap).toBeLessThan(2);
    await page.getByRole("button", { name: "Later", exact: true }).tap();
    await expect(status).toHaveCount(0);
    const text = Array.from({ length: 60 }, (_, i) => `Update log entry ${i + 1}.`).join("\n\n");
    await mock("mock.emit", { events: [{ event: "message", bot: "kami", id: "notice-history", text }] });
    await expect(timeline.getByText("Update log entry 60.")).toBeVisible();
    await expect.poll(gap).toBeLessThan(2);
    await timeline.evaluate(el => { el.scrollTop = 100; });
    await expect(page.getByTestId("jump-bottom")).toBeVisible();
    const before = await timeline.evaluate(el => el.scrollTop);
    expect(before).toBe(100);
    expect(await requestUpdate(page)).toBe(false);
    await expect(status).toBeVisible();
    await capture(page, "scrolled-back");
    await expect(page.getByTestId("jump-bottom")).toBeVisible();
    expect(await timeline.evaluate(el => el.scrollTop)).toBe(before);
  });

  test("updates wait for a tap without stealing the draft or hiding a higher priority warning", async ({ page }) => {
    await page.goto("/");
    await chatFromHome(page);
    const draft = page.getByTestId("composer");
    await draft.fill("아직 작성 중");
    await capture(page, "en-before");
    expect(await requestUpdate(page)).toBe(false);
    const status = page.getByRole("status").filter({ hasText: "Save your work" });
    await expect(status).toBeVisible();
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("아직 작성 중");
    await capture(page, "en-update");
    await page.evaluate(() => {
      const worker = navigator.serviceWorker;
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "omher:push-renew" } }));
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "omher:notification-click", unconfirmed: true } }));
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "omher:push-renew" } }));
    });
    const close = page.getByRole("main").getByRole("button", { name: "Close", exact: true });
    const reload = page.getByRole("button", { name: "Reload", exact: true });
    await expect(page.getByRole("status").filter({ hasText: "Answer unconfirmed" })).toBeVisible();
    await expect(reload).toHaveCount(0);
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("아직 작성 중");
    await capture(page, "en-answer");
    await close.tap();
    await expect(page.getByRole("status").filter({ hasText: "Enable push again in Settings" })).toBeVisible();
    await expect(reload).toHaveCount(0);
    await close.tap();
    await expect(status).toBeVisible();
    await page.getByRole("button", { name: "Later", exact: true }).tap();
    await expect(status).toHaveCount(0);
    await expect(draft).toHaveValue("아직 작성 중");
    expect(await requestUpdate(page)).toBe(false);
    const navigation = page.waitForEvent("framenavigated", frame => frame === page.mainFrame());
    await reload.tap();
    await navigation;
    await page.waitForLoadState("load");
    await chatFromHome(page);
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue("아직 작성 중");
    await expect(status).toHaveCount(0);
  });

  test("a Korean cold launch consumes the warning once and keeps the menu and controls reachable", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.lang", "ko");
      localStorage.setItem("omher.theme", "dark");
    });
    await page.goto("/?omherAnswer=unknown");
    await chatFromHome(page);
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    const warning = page.getByRole("status").filter({ hasText: "응답이 반영됐는지 확인되지 않았어요" });
    await expect(warning).toBeVisible();
    expect(new URL(page.url()).searchParams.has("omherAnswer")).toBe(false);
    await capture(page, "ko-answer");
    await page.getByRole("main").getByRole("button", { name: "닫기", exact: true }).tap();
    expect(await requestUpdate(page)).toBe(false);
    const menu = page.getByTestId("menu");
    const status = page.getByRole("status").filter({ hasText: "작업을 저장하세요" });
    const reload = page.getByRole("button", { name: "다시 불러오기", exact: true });
    const later = page.getByRole("button", { name: "나중에", exact: true });
    for (const [width, height] of [[320, 568], [360, 800], [390, 844], [412, 915], [844, 390], [375, 812]]) {
      await page.setViewportSize({ width, height });
      await expect(menu).toHaveCount(width < 700 ? 1 : 0);
      await expect(status).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId("composer")).toBeInViewport();
      expect(await status.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(13);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (width < 700) {
        expect((await menu.boundingBox())!.width).toBeLessThanOrEqual((await status.boundingBox())!.x);
        await menu.tap({ trial: true });
      }
      for (const button of [reload, later]) {
        await expect(button).toBeInViewport({ ratio: 1 });
        const rect = (await button.boundingBox())!;
        expect(Math.min(rect.height, rect.width)).toBeGreaterThanOrEqual(44);
        await button.tap({ trial: true });
      }
      await capture(page, `ko-${width}`);
    }
    await menu.tap();
    await expect(page.getByTestId("drawer-scrim")).toBeVisible();
    await page.getByTestId("nav-settings").tap();
    await expect(status).toBeVisible();
    await later.tap();
    await expect(status).toHaveCount(0);
  });
});

test("desktop leaves updates and launch parameters alone", async ({ page }) => {
  await page.goto("/?omherAnswer=unknown");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("composer")).toBeVisible();
  expect(await requestUpdate(page)).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("omher-input-unknown", { detail: { session: "s1" } })));
  await expect(page.locator(".phone-notice")).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("omherAnswer")).toBe("unknown");
  await expect(page.getByText(/Answer unconfirmed|Save your work before reloading/)).toHaveCount(0);
  await capture(page, "desktop");
});
