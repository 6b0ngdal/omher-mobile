// Every phone screen, audited by e2e/narrow-audit.ts: no text spills out of its box or is cut short, no two controls
// lie on top of each other, nothing runs past the screen's side, and every control a finger presses is 44px to press
// (narrow-audit.ts: TOUCH_EXEMPT names the few that are not). Each
// screen group runs at 412 and 360px, dark and light, in Korean, and once in English (the long words).
// OMHER_AUDIT_OUT=<dir>: each screen's findings go to <dir>/findings.jsonl and its picture to <dir>/shots/.
import { expect, test, type Page } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { audit, failures } from "./narrow-audit";
import { mockOp, showRunGraph } from "./narrow-check";

const OUT = process.env.OMHER_AUDIT_OUT || "";
type Cfg = { width: number; theme: "dark" | "light"; lang: "ko" | "en" };
const CFGS: Cfg[] = [
  { width: 412, theme: "dark", lang: "ko" },
  { width: 412, theme: "light", lang: "ko" },
  { width: 390, theme: "dark", lang: "ko" },
  { width: 390, theme: "light", lang: "ko" },
  { width: 360, theme: "dark", lang: "ko" },
  { width: 360, theme: "light", lang: "ko" },
  { width: 412, theme: "dark", lang: "en" },
];
const id = (c: Cfg) => `${c.width}-${c.theme}-${c.lang}`;

type W = { __omherSessions: { startTerminal(agent: string, cwd?: string): string | null; ptyOf(id: string): number | null } };

/** One screen: audited, kept (OMHER_AUDIT_OUT), and failed softly so every screen of the group is seen. */
async function look(page: Page, c: Cfg, screen: string) {
  await page.waitForTimeout(450);
  const a = await audit(page);
  if (OUT) {
    mkdirSync(join(OUT, "shots"), { recursive: true });
    appendFileSync(join(OUT, "findings.jsonl"), JSON.stringify({ cfg: id(c), screen, ...a }) + "\n");
    await page.screenshot({ path: join(OUT, "shots", `${id(c)}-${screen}.png`) });
  }
  expect.soft(failures(a), `${id(c)} ${screen}`).toEqual([]);
}

/** The app with the demo's plan, a thread of kami's, long Korean bot names and an update waiting (1.2.5 -> 1.2.6). */
async function open(page: Page, c: Cfg) {
  await mockOp("mock.reset");
  await mockOp("mock.demo");
  await mockOp("mock.threads", { bot: "kami", threads: [{ title: "로그인 화면이 마지막 계정을 기억하게 하기", ago: 600, messages: [["user", "로그인 화면이 마지막으로 쓴 계정을 기억하게 해 줘."], ["assistant", "좋아요. 세션 저장소에 마지막 계정을 남기고, 로그인 화면이 그 값을 먼저 채우도록 바꿨어요."]] }] });
  if (c.lang === "ko") await Promise.all(Object.entries({ kami: "리트냥이 업무 비서", friren: "프리렌 리서치 담당", default: "Hermes 기본 프로필", "omh-tui": "OMH TUI 작업용" }).map(([bot, name]) => mockOp("bots.rename", { bot, name })));
  await page.addInitScript(
    ([lang, theme]) => {
      localStorage.setItem("omher.lang", lang);
      localStorage.setItem("omher.theme", theme);
      if (!sessionStorage.getItem("__kept")) {
        localStorage.removeItem("omher.sessions.recent");
        localStorage.removeItem("omher.sessions.open");
        localStorage.removeItem("omher.resume");
        sessionStorage.setItem("__kept", "1");
      }
      const w = window as unknown as Record<string, unknown>;
      w.__omherPickFolder = "/home/you/code/web-app";
      w.__omherMockAgents = ["claude", "codex", "omh"];
      w.__omherUpdateHost = {
        check: async () => ({ version: "1.2.6", download: async () => {}, cancel: async () => {}, install: async () => {}, later: async () => {} }),
        relaunch: async () => {},
        held: async () => null,
        version: async () => "1.2.5",
        mode: async () => "full",
        failed: async () => null,
      };
    },
    [c.lang, c.theme] as const,
  );
  await page.goto("/");
  await expect(page.locator(".window.narrow")).toBeVisible();
  await page.waitForTimeout(600);
}

const drawer = async (page: Page) => {
  if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").click();
  await page.waitForTimeout(350);
};
const nav = async (page: Page, testid: string) => {
  await drawer(page);
  await page.getByTestId(testid).click();
  await page.waitForTimeout(400);
};
const escape = async (page: Page) => {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
};

for (const c of CFGS) {
  test.describe(`${id(c)}`, () => {
    test.describe.configure({ timeout: 90_000 });
    test.use({ viewport: { width: c.width, height: 820 }, isMobile: true, hasTouch: true, colorScheme: c.theme });
    test.afterAll(async () => {
      await mockOp("mock.reset");
      await Promise.all(["kami", "friren", "default", "omh-tui"].map((bot) => mockOp("bots.rename", { bot, name: "" })));
    });

    test("the drawer and its menus, usage and the update card", async ({ page }) => {
      await open(page, c);
      await look(page, c, "chat-initial");
      await drawer(page);
      await look(page, c, "drawer");
      // DESIGN.md, layer 3, 7: an update waits (open() sets one), and the drawer's foot is still its two rows over 8px
      // of air, 101px of bottom chrome; there is no drag handle between bots and terminals on a phone
      const foot = await page.locator(".side-foot").evaluate((f) => Math.round(innerHeight - f.getBoundingClientRect().top));
      expect(foot, "drawer: bottom chrome with an update waiting").toBeGreaterThanOrEqual(99);
      expect(foot, "drawer: bottom chrome with an update waiting").toBeLessThanOrEqual(102);
      await expect(page.getByTestId("update-btn")).toBeVisible();
      await expect(page.getByTestId("side-split")).toHaveCount(0);
      await page.getByTestId("bot-more-kami").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("row-menu")).toBeVisible();
      await look(page, c, "drawer-row-menu");
      // Clear conversation's confirm if present in row menu
      const rowClear = page.getByTestId("row-clear");
      if (await rowClear.count()) {
        await rowClear.click();
        await expect(page.getByTestId("clear-confirm")).toBeVisible();
        await look(page, c, "drawer-clear-confirm");
        await page.getByTestId("clear-cancel").click();
      } else {
        await escape(page);
      }
      await page.getByTestId("bot-add").click();
      await look(page, c, "drawer-add-menu");
      const role = page.getByTestId("addbot-role");
      await role.scrollIntoViewIfNeeded();
      const bounds = await role.boundingBox();
      if (!bounds) throw new Error("Missing role field");
      await page.touchscreen.tap(bounds.x + bounds.width / 2, Math.ceil(bounds.y));
      await expect(role).toBeFocused();
      await expect(page.getByTestId("addbot-template-none")).toHaveAttribute("aria-checked", "true");
      await escape(page);
      const usage = page.getByTestId("usage-codex");
      if (await usage.count()) {
        await usage.click();
        await look(page, c, "usage-card");
        await escape(page);
      }
      await drawer(page);
      const up = page.getByTestId("update-btn");
      await expect(up).toBeVisible();
      await up.click();
      await look(page, c, "update-card");
      await escape(page);
      // a thread's × is out of sight on a phone (a long press asks the same); the keyboard still reaches it
      const x = page.getByTestId("thread-x").first();
      if (await x.count()) {
        await x.focus();
        await page.keyboard.press("Enter");
        if (await page.getByTestId("thread-confirm").isVisible()) {
          await look(page, c, "thread-confirm");
          // a tap outside it, on a bot's row clear of it, only cancels: the drawer stays open and no chat opens beneath
          const box = (await page.getByTestId("thread-confirm").boundingBox())!;
          const rows = await page.locator("button.bot").evaluateAll((els) =>
            els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height })).filter((r) => r.h > 0 && r.y >= 0 && r.y + r.h <= innerHeight),
          );
          const clear = rows.find((r) => r.y + r.h <= box.y || r.y >= box.y + box.height || r.x + r.w <= box.x || r.x >= box.x + box.width);
          expect(clear, "a bot's row in view and clear of the confirm").toBeTruthy();
          await page.touchscreen.tap(clear!.x + clear!.w / 2, clear!.y + clear!.h / 2);
          await expect(page.getByTestId("thread-confirm")).toBeHidden();
          await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "true");
        }
      }
    });

    test("a bot's chat, its model menu, and a thread", async ({ page }) => {
      await open(page, c);
      await nav(page, "bot-kami");
      await look(page, c, "chat");
      await page.getByTestId("model-pill").click();
      await expect(page.getByTestId("model-pop")).toBeVisible();
      await look(page, c, "model-menu");
      await escape(page);
      await page.getByTestId("composer").fill("./");
      const picker = page.getByTestId("thread-picker");
      const summary = page.getByTestId("turn-files-toggle");
      await expect(picker).toBeVisible();
      await expect(summary).toBeVisible();
      await expect.poll(async () => {
        const [button, list] = await Promise.all([summary.boundingBox(), picker.boundingBox()]);
        return !!button && !!list && button.y + button.height <= list.y;
      }, { message: "The thread suggestion leaves room for the file actions" }).toBe(true);
      await look(page, c, "chat-picker");
      // Navigating the conversation cancels bottom following, including on picker resize.
      const timeline = page.getByTestId("timeline");
      await timeline.evaluate(node => new Promise<void>(resolve => {
        if (node.scrollTop < 180) throw new Error("The chat fixture needs scrollable history");
        node.addEventListener("scroll", () => resolve(), { once: true });
        node.scrollTop -= 160;
      }));
      const reading = await timeline.evaluate(node => node.scrollTop);
      await page.getByTestId("composer").fill("");
      await expect(picker).toBeHidden();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(Math.abs(await timeline.evaluate(node => node.scrollTop) - reading)).toBeLessThanOrEqual(1);
      await drawer(page);
      await page.locator('[data-testid^="thread-row-"]').first().click();
      await page.waitForTimeout(400);
      await look(page, c, "thread");
    });

    test("terminals: the row, the screen and its menus, the chat view", async ({ page }) => {
      await open(page, c);
      await nav(page, "bot-kami");
      for (const agent of ["claude", "omh"]) {
        const sid = (await page.evaluate((a) => (window as unknown as W).__omherSessions.startTerminal(a, "/home/you/code/web-app"), agent))!;
        await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), sid)).not.toBeNull();
        await page.waitForTimeout(600);
        await look(page, c, `terminal-${agent}`);
        await drawer(page);
        await look(page, c, `drawer-terminal-${agent}`);
        await page.getByTestId(`session-${sid}`).getByTestId("session-more").click();
        await expect(page.getByTestId("session-row-menu")).toBeVisible();
        await look(page, c, `session-row-menu-${agent}`);
        await escape(page);
        await page.getByTestId(`session-${sid}`).locator(".ss-open").click();
        await page.waitForTimeout(400);
      }
    });

    test("the right panel: every tab, and a plan node's detail", async ({ page }) => {
      await open(page, c);
      await nav(page, "bot-kami");
      await page.getByTestId("panel-button").click();
      await expect(page.getByTestId("details")).toBeVisible();
      const tabs = await page.locator('[data-testid^="panel-tab-"]').evaluateAll((es) => es.map((e) => e.getAttribute("data-testid") as string));
      for (const tab of tabs) {
        await page.getByTestId(tab).dispatchEvent("click");
        await look(page, c, tab);
      }
      await page.getByTestId("panel-tab-runs").dispatchEvent("click");
      await expect(page.getByTestId("panel-runs")).toBeVisible();
      await showRunGraph(page);
      await page.getByTestId("run-node").nth(1).click();
      await expect(page.getByTestId("run-drawer")).toBeVisible();
      await look(page, c, "plan-node");
    });

    test("Settings: every page, and General with an update found", async ({ page }) => {
      test.setTimeout(120_000);
      await open(page, c);
      await nav(page, "nav-settings");
      const pages = await page.locator('[data-testid^="settings-nav-"]').evaluateAll((es) => es.map((e) => e.getAttribute("data-testid") as string));
      expect(pages.length).toBeGreaterThan(3);
      for (const p of pages) {
        await page.getByTestId(p).click();
        await page.waitForTimeout(300);
        await look(page, c, p.replace("settings-nav-", "settings-"));
      }
      // Delete bot's confirm, at the bottom of an idle bot's page
      await page.getByTestId("settings-nav-bot-friren").click();
      await page.getByTestId("bp-delete-open").scrollIntoViewIfNeeded();
      await page.getByTestId("bp-delete-open").click();
      await expect(page.getByTestId("delete-dialog")).toBeVisible();
      await page.getByTestId("delete-name").scrollIntoViewIfNeeded();
      await look(page, c, "settings-bot-delete-confirm");
      await page.getByTestId("delete-cancel").click();
      await page.getByTestId("settings-nav-general").click();
      const check = page.getByTestId("set-update-check");
      if (await check.count()) {
        await check.scrollIntoViewIfNeeded();
        await check.click();
        await page.waitForTimeout(500);
        await check.scrollIntoViewIfNeeded();
        await look(page, c, "settings-update-found");
      }
    });

    test("Automations, Plugins (every tab), Apps and Tasks", async ({ page }) => {
      await open(page, c);
      await nav(page, "nav-automations");
      await look(page, c, "automations");
      await nav(page, "nav-plugins");
      const tabs = page.getByTestId("plug-tabs").locator("[role='tab']");
      const n = await tabs.count();
      for (let i = 0; i < n; i++) {
        await tabs.nth(i).click();
        await look(page, c, `plugins-${i}`);
      }
      await nav(page, "nav-apps");
      await look(page, c, "apps");
      await nav(page, "tasks-open");
      await look(page, c, "tasks");
    });
  });
}
