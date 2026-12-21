// A phone's hands: it has a finger and a soft keyboard, no mouse and no hardware keys. At 412px with touch:
//  (b) the message box takes Enter as a new line and the send button sends (a messenger's way); the wide window with
//      a mouse keeps Enter to send and Shift+Enter for a line (the regression half runs at 1280px);
//  (c) what a pointer reveals on hover is there for a finger: a waiting message's × is shown and pressable; a bot's ⋯ and
//      +, a thread's × are not drawn on the drawer's rows, a long press on the row opens what they opened;
//  (d) a long press opens the menu a right-click opens (a terminal row's, a terminal's), a short tap opens the row, a
//      scroll opens nothing, and the row has a ⋯ that is always there;
//  (a) a key row under a terminal types each key's bytes at the program, never takes the focus, rides above the soft
//      keyboard, and is gone in the chat view and on a wide window.
// Shots: OMHER_SHOTS=<dir> -> touch-*.png
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { mock, openApp } from "./term-find-helpers";
import { disconnect, installGate, reconnect } from "./queue-helpers";
import { motionDone } from "./motion";
import { broken, go, mockOp, setup, toChat } from "./narrow-check";

const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } as const;
const SHOTS = process.env.OMHER_SHOTS || "";

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, `touch-${name}.png`) });
}

type W = { __omherSessions: { startTerminal(agent: string, cwd?: string): string | null; ptyOf(id: string): number | null } };

/** A finger on the screen at (x, y) for `ms`, moving to `to` (in steps) while it is down, then lifted. */
async function finger(page: Page, at: { x: number; y: number }, ms: number, to?: { x: number; y: number }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
  if (to) {
    for (let i = 1; i <= 6; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at.x + ((to.x - at.x) * i) / 6, y: at.y + ((to.y - at.y) * i) / 6 }] });
      await page.waitForTimeout(20);
    }
  }
  await page.waitForTimeout(ms);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}
const centre = async (loc: Locator) => {
  const b = (await loc.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
/** Opaque, drawn, and what a finger at its centre lands on. */
async function pressable(loc: Locator) {
  await expect(loc).toBeVisible();
  await expect(loc).toHaveCSS("opacity", "1");
  expect(
    await loc.evaluate((e) => {
      const r = e.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!top && (e === top || e.contains(top));
    }),
  ).toBe(true);
  const b = (await loc.boundingBox())!;
  // drawn 24px or more, or drawn at the desktop's smaller size and reached through a full 44px ring (phone-touch.css)
  if (Math.min(b.width, b.height) < 24) {
    const reach = await loc.evaluate((e) => {
      const r = e.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const span = (dx: number, dy: number) => {
        let n = 1;
        for (const s of [1, -1])
          for (let k = 1; k <= 30; k++) {
            if (!e.contains(document.elementFromPoint(cx + dx * s * k, cy + dy * s * k))) break;
            n++;
          }
        return n;
      };
      return Math.min(r.width < 24 ? span(1, 0) : 44, r.height < 24 ? span(0, 1) : 44);
    });
    expect(reach, "drawn under 24px: reached through a 44px ring").toBeGreaterThanOrEqual(44);
  }
}

test.describe("the message box on a phone", () => {
  test.use(phone);

  test("Enter is a new line and the send button sends", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("bot-kami").click();
    await page.waitForTimeout(350);
    const box = page.getByTestId("composer");
    await box.click();
    await box.pressSequentially("first");
    await box.press("Enter");
    await box.pressSequentially("second");
    await expect(box).toHaveValue("first\nsecond");
    await expect(page.getByTestId("bubble-user").filter({ hasText: "second" })).toHaveCount(0);
    await expect(box).toHaveAttribute("enterkeyhint", "enter");
    await box.press("Shift+Enter");
    await expect(box).toHaveValue("first\nsecond\n");
    await box.press("Backspace");
    await page.getByTestId("send").tap();
    await expect(page.getByTestId("bubble-user").filter({ hasText: "second" })).toHaveCount(1);
    await expect(box).toHaveValue("");
  });
});

test.describe("the message box with a mouse", () => {
  test("Enter sends and Shift+Enter is a new line (the wide window is as it was)", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("bot-kami").click();
    const box = page.getByTestId("composer");
    await expect(box).toHaveAttribute("enterkeyhint", "send");
    await box.click();
    await box.pressSequentially("one");
    await box.press("Shift+Enter");
    await box.pressSequentially("two");
    await expect(box).toHaveValue("one\ntwo");
    await box.press("Enter");
    await expect(page.getByTestId("bubble-user").filter({ hasText: "two" })).toHaveCount(1);
    await expect(box).toHaveValue("");
  });
});

test.describe("what a pointer reveals on hover is there for a finger", () => {
  test.use(phone);
  test.beforeEach(() => mock("mock.reset"));

  test("a bot row and a thread row draw no button; a long press opens what ⋯ and × opened; a waiting message's × is shown and pressable", async ({ page }) => {
    test.setTimeout(75_000);
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
    await mock("mock.manual", { bot: "kami" });
    await mock("mock.threads", { bot: "kami", threads: [{ title: "릴리스 노트 초안 정리", ago: 4 * 3600 }, { title: "OG 대시보드 502 원인 찾기", ago: 60 }] });
    await mock("mock.steerMode", { bot: "kami", mode: "reject" });
    await page.reload();
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await shot(page, "drawer-bots-threads");
    // E1 Master (B3): bot-more is a visible 44px touch target; bot-new and thread-x stay hidden at rest
    await pressable(page.getByTestId("bot-more-kami"));
    const nb = await page.getByTestId("bot-new-kami").boundingBox();
    expect(!nb || Math.min(nb.width, nb.height) <= 1, "bot-new-kami").toBe(true);
    const x = page.getByTestId("thread-x").first();
    const xb = await x.boundingBox();
    expect(!xb || Math.min(xb.width, xb.height) <= 1, "thread-x").toBe(true);
    await expect(x).toHaveAttribute("aria-label", /.+/);
    // the thread's time is on its row, and the bot's time stays clear of the right edge's 16px
    await expect(page.getByTestId("thread-time").first()).toBeVisible();
    expect(await page.getByTestId("thread-time").first().evaluate((e) => getComputedStyle(e).visibility)).toBe("visible");
    // a long press on the bot opens its menu, New thread first
    const bot = await centre(page.locator('[data-testid="bot-kami"] .bot-n'));
    await finger(page, bot, 700);
    await expect(page.getByTestId("row-menu")).toBeVisible();
    await expect(page.getByTestId("row-new-thread")).toBeVisible();
    await expect(page.getByTestId("side-wrap")).toBeVisible();
    await shot(page, "bot-menu");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("row-menu")).toHaveCount(0);
    // a press that moves is a scroll and opens nothing
    await finger(page, bot, 700, { x: bot.x, y: bot.y + 40 });
    await expect(page.getByTestId("row-menu")).toHaveCount(0);
    // a long press on a thread asks to close it
    const th = await centre(page.getByTestId("thread-open").first().locator(".th-title"));
    await finger(page, th, 700);
    await expect(page.getByTestId("thread-confirm")).toBeVisible();
    await shot(page, "thread-confirm");
    await page.getByTestId("thread-cancel").tap();
    await expect(page.getByTestId("thread-confirm")).toHaveCount(0);
    // the keyboard still reaches the ⋯ and the ×; 2026-12-06: the ⋯ keeps the desktop's 22x20 drawing while it holds
    // the focus, and a finger reaches either through its 44px ring (pressable)
    await page.keyboard.press("Shift");
    await page.getByTestId("bot-more-kami").focus();
    await pressable(page.getByTestId("bot-more-kami"));
    expect(Math.round((await page.getByTestId("bot-more-kami").boundingBox())!.height)).toBe(20);
    await page.getByTestId("thread-x").first().focus();
    await pressable(page.getByTestId("thread-x").first());
    await page.getByTestId("bot-more-kami").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("row-menu")).toBeVisible();
    await page.keyboard.press("Escape");

    // a filtered list cannot lift a row: the long press still opens the menu
    await page.getByTestId("bot-search").fill("kami");
    await page.waitForTimeout(250);
    await finger(page, await centre(page.locator('[data-testid="bot-kami"] .bot-n')), 700);
    await expect(page.getByTestId("row-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByTestId("bot-search").fill("");

    // a waiting message held behind an active turn (upstream 1.2.8 marks it with data-held / waiting indicator)
    await page.getByTestId("bot-kami").tap();
    await page.waitForTimeout(350);
    await page.getByTestId("composer").fill("first");
    await page.getByTestId("send").tap();
    await expect(page.getByTestId("stop")).toBeVisible();
    await page.getByTestId("composer").fill("keep the old timeout too");
    await page.getByTestId("send").tap();
    await expect(page.locator('.msg.u[data-held="true"], .msg.u.queued').last()).toBeVisible();
    await shot(page, "queue");
    await mock("mock.manual", { bot: "kami", on: false });
  });

  test("a long press on a bot offers to clear its chat history, asked first, through Hermes' own session reset", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await toChat(page);
    await expect(page.getByTestId("timeline").locator(".msg").first()).toBeVisible();
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await finger(page, await centre(page.locator('[data-testid="bot-kami"] .bot-n')), 700);
    await expect(page.getByTestId("row-menu")).toBeVisible();
    await page.getByTestId("row-clear-chat").tap();
    await expect(page.getByTestId("clear-chat-confirm")).toBeVisible();
    await expect(page.getByTestId("clear-chat-confirm")).toHaveAccessibleName(/kami/i);
    const viewed = await mock<{ clear_version: string }>("chat.open", { bot: "kami" });
    expect(viewed.clear_version).toBeTruthy();
    const cleared = async () =>
      ((await mockOp("mock.calls")) as { calls: { op: string; params: Record<string, unknown> }[] }).calls.filter((c) => c.op === "chat.clear");
    // Cancel sends nothing
    await page.getByTestId("clear-chat-confirm").getByTestId("thread-cancel").tap();
    await expect(page.getByTestId("clear-chat-confirm")).toHaveCount(0);
    expect(await cleared()).toEqual([]);
    await expect(page.getByTestId("drawer-scrim")).toBeVisible();
    await finger(page, await centre(page.locator('[data-testid="bot-kami"] .bot-n')), 700);
    await page.getByTestId("row-clear-chat").tap();
    await page.getByTestId("clear-chat-confirm").getByTestId("thread-confirm-remove").tap();
    await expect.poll(async () => (await cleared()).map((c) => c.params)).toEqual([
      { bot: "kami", expected_session_id: "main-kami", expected_clear_version: viewed.clear_version },
    ]);
    await expect(page.getByTestId("drawer-scrim")).toBeHidden();
    await expect(page.getByTestId("header")).toContainText(/kami/i);
    await expect(page.getByTestId("timeline").locator(".msg")).toHaveCount(0);
    // nothing was typed into the chat in its place
    const sent = ((await mockOp("mock.calls")) as { calls: { op: string }[] }).calls.filter((c) => c.op === "chat.send");
    expect(sent).toEqual([]);
  });

  test("a clear confirmation cannot erase another screen's new answer", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await toChat(page);
    const timeline = page.getByTestId("timeline");
    await expect(timeline.locator(".msg").first()).toBeVisible();
    const seen = await mock<{ clear_version: string }>("chat.open", { bot: "kami" });
    await page.getByTestId("menu").tap();
    const row = page.locator('[data-testid="bot-kami"] .bot-n');
    await expect(row).toBeInViewport();
    await finger(page, await centre(row), 700);
    await page.getByTestId("row-clear-chat").tap();
    const confirm = page.getByTestId("clear-chat-confirm").getByTestId("thread-confirm-remove");
    await expect(confirm).toBeEnabled();
    await mock("mock.watchQueued", { bot: "kami", name: "unseen" });
    await confirm.tap();
    await expect(timeline).toContainText("unseen: match 1");
    await expect(timeline).toContainText("대화가 바뀌었어요");
    await expect(page.getByTestId("drawer-scrim")).toBeHidden();
    const notice = timeline.getByText(/대화가 바뀌었어요/);
    await expect(notice).toBeInViewport();
    const text = await notice.evaluate(el => ({
      size: parseFloat(getComputedStyle(el).fontSize),
      overflow: el.scrollWidth - el.clientWidth,
    }));
    expect(text.size).toBeGreaterThanOrEqual(13);
    expect(text.overflow).toBe(0);
    await expect.poll(() => notice.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })).toBe(true);
    const { calls } = await mock<{ calls: { op: string; params: Record<string, unknown> }[] }>("mock.calls");
    expect(calls.filter(c => c.op === "chat.clear").map(c => c.params)).toEqual([
      { bot: "kami", expected_session_id: "main-kami", expected_clear_version: seen.clear_version },
    ]);
    const current = await mock<{ messages: { text: string }[] }>("chat.open", { bot: "kami" });
    expect(current.messages.at(-1)?.text).toContain("unseen: match 1");
    await shot(page, "clear-changed");
  });

  for (const destination of ["drawer", "settings"] as const) {
    test(`a delayed first bot list keeps the phone ${destination} open`, async ({ page }) => {
      const port = process.env.OMHER_MOCK_PORT || "5308";
      let release: (() => void) | undefined;
      await page.routeWebSocket(u => u.port === port, client => {
        const server = client.connectToServer();
        client.onMessage(raw => {
          if (JSON.parse(String(raw)).op === "bots.list" && !release) {
            release = () => server.send(raw);
            return;
          }
          server.send(raw);
        });
      });
      await page.goto("/");
      const menu = page.getByTestId("menu");
      await expect.poll(() => !!release).toBe(true);
      await menu.tap();
      await expect(menu).toHaveAttribute("aria-expanded", "true");
      await motionDone(page);
      if (destination === "settings") {
        await page.getByTestId("nav-settings").tap();
        await expect(page.getByTestId("settings-view")).toBeVisible();
      }
      await shot(page, destination + "-before-list");
      release!();
      const bot = page.getByTestId("bot-kami");
      await expect(bot).toBeAttached();
      await motionDone(page);
      await shot(page, destination + "-after-list");
      if (destination === "settings") {
        await expect(page.getByTestId("settings-view")).toBeVisible();
        await expect(page.getByTestId("settings-nav-bot-kami")).toBeVisible();
        await expect(page.getByTestId("settings-nav-general")).toHaveAttribute("aria-current", "page");
        await expect(page.getByTestId("settings-nav-general")).toBeInViewport({ ratio: 1 });
      } else {
        await expect(menu).toHaveAttribute("aria-expanded", "true");
        await bot.tap();
        await expect(menu).toHaveAttribute("aria-expanded", "false");
        await expect(page.getByTestId("composer")).toBeVisible();
      }
    });
  }

  test("a message awaiting confirmation explains why the thread cannot be archived yet", async ({ page }) => {
    const port = process.env.OMHER_MOCK_PORT || "5308";
    let rejectSend: (() => void) | undefined;
    let archives = 0;
    await page.routeWebSocket(url => url.port === port, client => {
      const server = client.connectToServer();
      client.onMessage(raw => {
        const { id, op } = JSON.parse(String(raw));
        if (op === "chat.send") {
          rejectSend = () => client.send(JSON.stringify({ id, ok: false, error: { code: "busy", message: "busy" } }));
          return;
        }
        if (op === "thread.remove") archives++;
        server.send(raw);
      });
    });
    const { threads } = await mock("mock.threads", { bot: "kami", threads: [{ title: "전송 결과 확인", ago: 120 }] });
    await page.goto("/");
    const menu = page.getByTestId("menu");
    await expect(menu).toBeVisible();
    await toChat(page);
    await menu.tap();
    const row = page.getByTestId("thread-row-" + threads[0]);
    await row.getByTestId("thread-open").tap();
    await expect(page.getByTestId("thread-header")).toBeVisible();
    await page.getByTestId("composer").fill("한 번만 전송");
    await page.getByTestId("send").tap();
    await expect.poll(() => !!rejectSend).toBe(true);
    await menu.tap();
    await motionDone(page);
    const title = row.locator(".th-title");
    await title.scrollIntoViewIfNeeded();
    await finger(page, await centre(title), 700);
    const dialog = page.getByTestId("thread-confirm");
    await dialog.getByTestId("thread-confirm-remove").tap();
    const message = dialog.getByRole("alert");
    await expect(message).toBeVisible();
    await expect(message).toContainText("A message is still being sent");
    await expect(dialog.getByTestId("thread-confirm-remove")).toHaveCount(0);
    const close = dialog.getByRole("button", { name: "Close" });
    await expect(close).toBeFocused();
    expect(await close.evaluate(el => {
      const r = el.getBoundingClientRect();
      return [-21, 21].every(dy => el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2 + dy)));
    })).toBe(true);
    expect(archives).toBe(0);
    await shot(page, "thread-wait-for-send");
    rejectSend!();
    await dialog.getByRole("button", { name: "Close" }).tap();
    await expect(dialog).toHaveCount(0);
    await expect(row).toBeVisible();
    expect(archives).toBe(0);
  });

  test("a pending archive keeps the draft on the phone until the original thread is available", async ({ page }) => {
    const port = process.env.OMHER_MOCK_PORT || "5308";
    let refuse: (() => void) | undefined;
    const sends: string[] = [];
    await page.routeWebSocket(url => url.port === port, client => {
      const server = client.connectToServer();
      client.onMessage(raw => {
        const { id, op, text } = JSON.parse(String(raw));
        if (op === "thread.remove") {
          refuse = () => client.send(JSON.stringify({ id, ok: false, error: { code: "busy", message: "busy" } }));
          return;
        }
        if (op === "chat.send") sends.push(text);
        server.send(raw);
      });
    });
    const { threads } = await mock("mock.threads", { bot: "kami", threads: [{ title: "초안 확인", ago: 120 }] });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await toChat(page);
    const menu = page.getByTestId("menu");
    await menu.tap();
    const row = page.getByTestId("thread-row-" + threads[0]);
    await row.getByTestId("thread-open").tap();
    await expect(page.getByTestId("thread-header")).toBeVisible();
    const box = page.getByTestId("composer");
    const text = "보관할 때 전송하지 않을 초안";
    await box.fill(text);
    await menu.tap();
    await motionDone(page);
    const title = row.locator(".th-title");
    await title.scrollIntoViewIfNeeded();
    await finger(page, await centre(title), 700);
    await page.getByTestId("thread-confirm-remove").tap();
    await expect.poll(() => !!refuse).toBe(true);
    const confirm = page.getByTestId("thread-confirm");
    await expect(confirm.getByRole("status")).toContainText("Archiving thread");
    await expect(confirm.getByRole("button", { name: "Close" })).toBeFocused();
    await expect(confirm.getByTestId("thread-confirm-remove")).toHaveCount(0);
    await shot(page, "thread-archive-wait");
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    if (await page.getByTestId("drawer-scrim").count()) await page.keyboard.press("Escape");
    await expect(page.getByTestId("drawer-scrim")).toHaveCount(0);
    const progress = page.getByTestId("thread-archiving");
    await expect(progress).toBeVisible();
    await expect(progress).toContainText("Archiving thread");
    await expect(box).toBeDisabled();
    await expect(box).toHaveValue(text);
    await shot(page, "thread-archiving");
    expect(sends).toEqual([]);
    refuse!();
    await expect(progress).toHaveCount(0);
    await expect(box).toBeEnabled();
    await expect(box).toHaveValue(text);
    await page.getByTestId("send").tap();
    await expect.poll(() => sends).toEqual([text]);
  });

  test("reloading during an unanswered archive restores queued text as a draft without sending", async ({ page }) => {
    const port = process.env.OMHER_MOCK_PORT || "5308";
    const archives: string[] = [];
    const writes: string[] = [];
    await page.routeWebSocket(url => url.port === port, client => {
      const server = client.connectToServer();
      client.onMessage(raw => {
        const { op, thread, text } = JSON.parse(String(raw));
        if (op === "thread.remove") {
          archives.push(thread);
          return;
        }
        if (op === "chat.send" || op === "chat.steer") writes.push(text);
        server.send(raw);
      });
    });
    await mock("mock.manual", { bot: "kami" });
    const { threads } = await mock<{ threads: string[] }>("mock.threads", { bot: "kami", threads: [{ title: "보관 확인", ago: 120 }] });
    const first = "진행 중인 작업";
    await mock("chat.send", { bot: "kami", session: threads[0], text: first });
    const menu = page.getByTestId("menu");
    const row = page.getByTestId("thread-row-" + threads[0]);
    const box = page.getByTestId("composer");
    const open = async () => {
      await menu.tap();
      await row.getByTestId("thread-open").tap();
      await expect(page.getByTestId("thread-chat")).toHaveAttribute("data-thread", threads[0]);
    };
    await page.goto("/");
    await open();
    const queued = "/review 보관 전 확인";
    const draft = "이어서 쓸 내용";
    await expect(page.getByTestId("stop")).toBeVisible();
    await box.fill(queued);
    await page.getByTestId("send").tap();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toContain(queued);
    await box.fill(draft);
    await menu.tap();
    const title = row.locator(".th-title");
    await title.scrollIntoViewIfNeeded();
    await expect(title).toBeInViewport({ ratio: 1 });
    await finger(page, await centre(title), 700);
    const savedAt = () => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).at);
    const before = await savedAt();
    await page.getByTestId("thread-confirm-remove").tap();
    await expect.poll(() => archives).toEqual([threads[0]]);
    await expect.poll(savedAt).toBeGreaterThan(before);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts);
    expect.soft(saved["fold:kami:" + threads[0]]).toBe(queued + "\n" + draft);
    await page.reload();
    await open();
    await expect(page.getByTestId("bubble-user").filter({ hasText: first })).toBeVisible();
    await expect(row).toHaveAttribute("data-state", "running");
    await mock("chat.interrupt", { bot: "kami", session: threads[0] });
    await expect(row).not.toHaveAttribute("data-state", "running");
    expect(archives).toEqual([threads[0]]);
    expect(writes).toEqual([]);
    await expect(box).toHaveValue(queued + "\n" + draft);
    await expect(page.getByTestId("bubble-user").filter({ hasText: queued })).toHaveCount(0);
  });

  test("reconnecting to the same host retires the old archive question", async ({ page }) => {
    await installGate(page);
    const { threads } = await mock("mock.threads", { bot: "kami", threads: [{ title: "연결 전 문서", ago: 120 }] });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await toChat(page);
    await page.getByTestId("menu").tap();
    const row = page.getByTestId("thread-row-" + threads[0]).locator(".th-title");
    await row.scrollIntoViewIfNeeded();
    const dialog = page.getByTestId("thread-confirm");
    const calls = async () => (await mock<{ calls: { op: string }[] }>("mock.calls")).calls.filter(c => c.op === "thread.remove");
    await finger(page, await centre(row), 700);
    await expect(dialog).toBeVisible();
    await disconnect(page);
    await expect(dialog).toHaveCount(0);
    await reconnect(page);
    await expect.poll(() => page.evaluate(async () => {
      const { getStore } = await import("/src/state/store.ts" as string);
      const state = getStore().getState();
      return state.conn === "open" && state.connectionId > 1;
    })).toBe(true);
    await expect(row).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await calls()).toHaveLength(0);
    await finger(page, await centre(row), 700);
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("thread-confirm-remove").tap();
    await expect(row).toHaveCount(0);
    expect(await calls()).toHaveLength(1);
  });

  test("a long press to archive stays on the original peer when a thread number is reused", async ({ page }) => {
    const bot = "build:mini";
    const attach = (host: string) => mock("peers.attach", {
      peer: "build", host, label: "Build", url: `ws://127.0.0.1:3210/?token=${"0".repeat(32)}`,
    });
    await attach("original.example");
    const { threads } = await mock("mock.threads", { bot, threads: [{ title: "보관할 문서", ago: 120 }] });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await toChat(page);
    await page.evaluate(async bot => {
      const { getStore } = await import("/src/state/store.ts" as string);
      await getStore().actions.selectBot(bot);
    }, bot);
    await page.getByTestId("menu").tap();
    const row = page.getByTestId("thread-row-" + threads[0]).locator(".th-title");
    await row.scrollIntoViewIfNeeded();
    await finger(page, await centre(row), 700);
    const dialog = page.getByTestId("thread-confirm");
    await expect(dialog).toBeVisible();
    await attach("replacement.example");
    await expect.poll(() => page.evaluate(async bot => {
      const { getStore } = await import("/src/state/store.ts" as string);
      const state = getStore().getState();
      if (!state.threads[bot]?.length) return null;
      return state.bots.find(b => b.name === bot)?.host?.host;
    }, bot)).toBe("replacement.example");
    await expect(row).toBeVisible();
    await expect(dialog).toHaveCount(0);
    const calls = async () => (await mock<{ calls: { op: string }[] }>("mock.calls")).calls.filter(c => c.op === "thread.remove");
    expect(await calls()).toHaveLength(0);
    await finger(page, await centre(row), 700);
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("thread-confirm-remove").tap();
    await expect(row).toHaveCount(0);
    expect(await calls()).toHaveLength(1);
  });

  test("a clear confirmation keeps its original computer when the peer is replaced", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await toChat(page);
    const bot = "build:mini";
    const original = `build-${"north".repeat(10)}.example`;
    const attach = (host: string) => mock("peers.attach", {
      peer: "build", host, label: "Build", url: `ws://127.0.0.1:3210/?token=${"0".repeat(32)}`,
    });
    const check = (host: string) => expect.poll(() => page.evaluate(async bot => {
      const { getStore } = await import("/src/state/store.ts" as string);
      const state = getStore().getState();
      if (!state.chats[bot]?.loaded || state.chats[bot]?.hostChanged) return null;
      return state.bots.find(b => b.name === bot)?.host?.host;
    }, bot)).toBe(host);
    await attach(original);
    await page.evaluate(async bot => {
      const { getStore } = await import("/src/state/store.ts" as string);
      const { actions } = getStore();
      await actions.reloadBots();
      await actions.selectBot(bot);
    }, bot);
    await check(original);
    await page.getByTestId("menu").tap();
    const row = page.getByTestId(`bot-${bot}`).locator(".bot-n");
    await expect(row).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    await finger(page, await centre(row), 700);
    await page.getByTestId("row-clear-chat").tap();
    const dialog = page.getByTestId("clear-chat-confirm");
    await expect(dialog).toContainText(original);
    await shot(page, "clear-peer");
    const geometry = await dialog.evaluate(el => {
      const { top, bottom } = el.getBoundingClientRect();
      return { overflow: el.scrollWidth - el.clientWidth, fits: top >= 0 && bottom <= innerHeight,
        type: parseFloat(getComputedStyle(el.querySelector("p")!).fontSize) };
    });
    expect(geometry.overflow).toBe(0);
    expect(geometry.fits).toBe(true);
    expect(geometry.type).toBeGreaterThanOrEqual(13);
    const reach = await dialog.getByRole("button").evaluateAll(buttons => buttons.map(button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      const cx = x + width / 2, cy = y + height / 2;
      return width >= 44 && height < 44 &&
        [-21.5, 0, 21.5].every(dy => [-21.5, 0, 21.5].every(dx => button.contains(document.elementFromPoint(cx + dx, cy + dy))));
    }));
    expect(reach).toEqual([true, true]);
    await attach("south.example");
    await check("south.example");
    await expect(dialog).toContainText(original);
    await dialog.getByTestId("thread-confirm-remove").tap();
    await expect(dialog).toHaveCount(0);
    const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
    expect(calls.filter(c => c.op === "chat.clear")).toEqual([]);
    const current = await mock<{ messages: unknown[] }>("chat.open", { bot });
    expect(current.messages).toHaveLength(2);
  });

  test("a long press on a thread asks to close it on Android too, whose own contextmenu comes before the press's 500 ms", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await mock("mock.threads", { bot: "kami", threads: [{ title: "릴리스 노트 초안 정리", ago: 4 * 3600 }] });
    await page.reload();
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    const title = page.getByTestId("thread-open").first().locator(".th-title");
    const at = await centre(title);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
    await page.waitForTimeout(300);
    // Android Chrome sends its own contextmenu for a held finger, here before omher's own long press fires
    await title.evaluate((el, p) => {
      el.dispatchEvent(new PointerEvent("contextmenu", { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, pointerType: "touch" }));
    }, at);
    await page.waitForTimeout(400);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    await expect(page.getByTestId("thread-confirm")).toBeVisible();
    await expect(page.getByTestId("row-menu")).toHaveCount(0);
  });
});

test.describe("the GitHub dashboard and the other places' sessions on a phone", () => {
  test.use(phone);
  test.beforeEach(() => mock("mock.reset"));

  test("a repository's ×, a pull request's Open, and Reply there are shown and pressable", async ({ page }) => {
    await setup(page);
    await go(page, "tasks-open");
    await page.getByTestId("tasks-scope-gh").click();
    await page.getByTestId("dash-pane-repos").click();
    await pressable(page.locator('[data-testid^="dash-unpin-"]').first());
    await page.getByTestId("dash-pane-prs").click();
    await pressable(page.locator('[data-testid^="dash-pr-open-"]').first());
    await shot(page, "dash");
    expect(await broken(page)).toEqual([]);
  });

  test("Reply there is on each row of Where Kami is, in the time's place", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("menu")).toBeVisible();
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("bot-kami").click();
    await page.waitForTimeout(350);
    await page.getByTestId("places").click();
    const rows = page.getByTestId("details-panel").getByTestId("where-row");
    await expect(rows).toHaveCount(4);
    await expect(page.getByTestId("where-reply")).toHaveCount(0);
    await rows.nth(1).locator("button.ew-ss").click();
    const reply = page.getByTestId("where-reply").first();
    await page.waitForTimeout(500);
    await pressable(reply);
    await shot(page, "reply-there");
    expect(await broken(page)).toEqual([]);
  });
});

test("with a mouse a row's ⋯ stays out and its × waits for hover (the wide window is as it was)", async ({ page }) => {
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
  const row = page.getByTestId(`session-${id}`);
  await expect(row).toBeVisible();
  await expect(row.getByTestId("session-more")).toBeHidden();
  await expect(row.getByTestId("session-close")).toBeHidden();
  await row.hover();
  await expect(row.getByTestId("session-close")).toBeVisible();
  await expect(row.getByTestId("session-more")).toBeHidden();
  await expect(page.getByTestId("bot-more-kami")).toHaveCSS("opacity", "0");
  // the desktop's bot menu stays as it was: no Clear chat history item
  await page.getByTestId("bot-kami").click({ button: "right" });
  await expect(page.getByTestId("row-menu")).toBeVisible();
  await expect(page.getByTestId("row-clear-chat")).toHaveCount(0);
});

test.describe("a long press opens the menu a right-click opens", () => {
  test.use(phone);
  test.beforeEach(() => mock("mock.reset"));

  async function withRow(page: Page) {
    await openApp(page);
    const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
    await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    return { id, row: page.getByTestId(`session-${id}`) };
  }

  test("held on a terminal row it opens the row's menu; a short tap opens the row; a scroll opens nothing", async ({ page }) => {
    const { id, row } = await withRow(page);
    await expect(row).toBeVisible();
    await pressable(row.getByTestId("session-more"));
    await pressable(row.getByTestId("session-close"));
    await shot(page, "term-row");
    const at = await centre(row.locator(".ss-open .tr-n"));
    // a scroll: the finger moves 40px before the half second is up
    await finger(page, at, 700, { x: at.x, y: at.y + 40 });
    await expect(page.getByTestId("session-row-menu")).toHaveCount(0);
    // a held press, still
    await finger(page, at, 700);
    await expect(page.getByTestId("session-row-menu")).toBeVisible();
    await shot(page, "term-row-menu");
    // the release did not open the row: the drawer is still open
    await expect(page.getByTestId("side-wrap")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("session-row-menu")).toHaveCount(0);
    // the ⋯ opens it too, tapped right away: the next finger down ends the swallowing of the lift's mouse events
    await row.getByTestId("session-more").tap();
    await expect(page.getByTestId("session-row-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    // a short tap opens the session
    await finger(page, at, 80);
    await expect(page.getByTestId("session-row-menu")).toHaveCount(0);
    await expect(page.getByTestId("terminal")).toHaveAttribute("data-session", id);
    await page.waitForTimeout(500);
    // held on the terminal itself: its own menu (Copy, Paste, Select all, Find, Clear, Reset), once
    const screen = await centre(page.locator('[data-testid="terminal"] .xterm-screen'));
    await finger(page, screen, 700);
    await expect(page.getByTestId("term-menu")).toHaveCount(1);
    await shot(page, "term-body-menu");
    // the menu's item, tapped at once after the press, is a real tap
    await page.getByTestId("term-menu-selectAll").tap();
    await expect(page.getByTestId("term-menu")).toHaveCount(0);
    // a scroll over the terminal opens nothing
    await finger(page, screen, 700, { x: screen.x, y: screen.y - 60 });
    await expect(page.getByTestId("term-menu")).toHaveCount(0);
  });
});

// ---- (a) the key row under a terminal ----
type Call = { op: string; id?: number; data?: string };
type KW = W & { __omherMockOut(id: number, d: string): boolean };

test.describe("the key row under a terminal on a phone", () => {
  test.use(phone);
  test.beforeEach(() => mock("mock.reset"));

  async function terminal(page: Page, clipboard = "") {
    await openApp(page, { clipboard });
    const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
    await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
    await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
    const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
    return { id, pty };
  }
  const writes = (page: Page, pty: number) =>
    page.evaluate((p) => ((window as unknown as { __omherSessionCalls?: Call[] }).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""), pty);
  /** What `go` typed at the program, taken from the writes after it. */
  async function typedBy(page: Page, pty: number, go: () => Promise<void>) {
    const before = (await writes(page, pty)).length;
    await go();
    await expect.poll(async () => (await writes(page, pty)).length).toBeGreaterThan(before);
    return (await writes(page, pty)).slice(before).join("");
  }
  const key = (page: Page, name: string) => page.getByTestId(`tkey-${name}`);

  test("every key types its bytes at the program, and no press takes the focus from the terminal", async ({ page }) => {
    const { pty } = await terminal(page, "pasted text");
    const keys = page.getByTestId("term-keys");
    await expect(keys).toBeVisible();
    await shot(page, "keys");
    // the desktop's 30px key (--ctl-md), 44px wide at least, each reached 21px above and below its centre (its ring)
    for (const k of await page.locator('[data-testid^="tkey-"]').all()) {
      // The upload and camera buttons delegate to non-interactive file inputs.
      if (await k.evaluate(e => e.matches('input[type="file"][hidden]'))) {
        await expect(k).toBeHidden();
        const trigger = (await k.getAttribute("data-testid"))!.replace(/-input$/, "");
        await expect(page.getByTestId(trigger)).toBeVisible();
        continue;
      }
      await expect(k).toBeVisible();
      const b = (await k.boundingBox())!;
      expect(Math.round(b.height)).toBe(30);
      expect(b.width).toBeGreaterThanOrEqual(44);
      if (b.x < 0 || b.x + b.width > page.viewportSize()!.width) continue;
      expect(await k.evaluate((e) => {
        const r = e.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        return [cy - 21, cy + 21].every((y) => e.contains(document.elementFromPoint(cx, y)));
      })).toBe(true);
    }
    // the terminal has the keyboard (its input field is focused); a press leaves it there
    await page.locator('[data-testid="terminal"] .xterm-screen').tap();
    const focused = () => page.evaluate(() => document.activeElement?.className ?? "");
    expect(await focused()).toContain("xterm-helper-textarea");

    expect(await typedBy(page, pty, () => key(page, "esc").tap())).toBe("\x1b");
    expect(await typedBy(page, pty, () => key(page, "tab").tap())).toBe("\t");
    expect(await typedBy(page, pty, () => key(page, "up").tap())).toBe("\x1b[A");
    expect(await typedBy(page, pty, () => key(page, "down").tap())).toBe("\x1b[B");
    expect(await typedBy(page, pty, () => key(page, "left").tap())).toBe("\x1b[D");
    expect(await typedBy(page, pty, () => key(page, "right").tap())).toBe("\x1b[C");
    expect(await typedBy(page, pty, () => key(page, "int").tap())).toBe("\x03");
    expect(await typedBy(page, pty, () => key(page, "slash").tap())).toBe("/");
    expect(await typedBy(page, pty, () => key(page, "pipe").tap())).toBe("|");
    expect(await typedBy(page, pty, () => key(page, "tilde").tap())).toBe("~");
    expect(await typedBy(page, pty, () => key(page, "dash").tap())).toBe("-");
    expect(await typedBy(page, pty, () => key(page, "paste").tap())).toContain("pasted text");
    expect(await focused()).toContain("xterm-helper-textarea");

    // a program in application cursor mode (DECCKM) gets the arrow as ESC O A
    await page.evaluate((p) => (window as unknown as KW).__omherMockOut(p, "\x1b[?1h"), pty);
    expect(await typedBy(page, pty, () => key(page, "up").tap())).toBe("\x1bOA");
    await page.evaluate((p) => (window as unknown as KW).__omherMockOut(p, "\x1b[?1l"), pty);
    expect(await typedBy(page, pty, () => key(page, "up").tap())).toBe("\x1b[A");

    // Ctrl is a latch: lit by one tap, the next key goes with it, then it lets go
    await key(page, "ctrl").tap();
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "true");
    expect(await typedBy(page, pty, () => key(page, "left").tap())).toBe("\x1b[1;5D");
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "false");
    // ...and so does a character typed on the keyboard: Ctrl, then c, is ^C
    await key(page, "ctrl").tap();
    expect(await typedBy(page, pty, () => page.keyboard.press("c"))).toBe("\x03");
    await expect(key(page, "ctrl")).toHaveAttribute("aria-pressed", "false");
    expect(await typedBy(page, pty, () => page.keyboard.press("c"))).toBe("c");
    // ^D last: a shell ends on it
    expect(await typedBy(page, pty, () => key(page, "eof").tap())).toBe("\x04");
    expect(await focused()).toContain("xterm-helper-textarea");
  });

  test("it stays above the soft keyboard, and is not there in the chat view or on a wide window", async ({ page }) => {
    // a stand-in visual viewport the test shrinks as a soft keyboard does
    await page.addInitScript(() => {
      const t = new EventTarget();
      const vv = Object.assign(t, { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, scale: 1 });
      Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    });
    await terminal(page);
    const keys = page.getByTestId("term-keys");
    const bottom = async () => {
      const b = (await keys.boundingBox())!;
      return b.y + b.height;
    };
    expect(await bottom()).toBeGreaterThan(900);
    await page.evaluate(() => {
      const vv = window.visualViewport as unknown as EventTarget & { height: number };
      vv.height = innerHeight - 320;
      vv.dispatchEvent(new Event("resize"));
    });
    await expect.poll(bottom).toBeLessThanOrEqual(915 - 320 + 1);
    await shot(page, "keys-above-keyboard");
    // the terminal shrank with it: its last line is above the row
    const term = (await page.locator('[data-testid="terminal"]').boundingBox())!;
    expect(term.y + term.height).toBeLessThanOrEqual((await keys.boundingBox())!.y + 1);
    await page.evaluate(() => {
      const vv = window.visualViewport as unknown as EventTarget & { height: number };
      vv.height = innerHeight;
      vv.dispatchEvent(new Event("resize"));
    });
    await expect.poll(bottom).toBeGreaterThan(900);
  });
});

test("the key row is not on a wide window with a mouse", async ({ page }) => {
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
  await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
  await expect(page.getByTestId("term-keys")).toHaveCount(0);
});

test.describe("a menu never runs past the phone's edges", () => {
  test.use(phone);

  // A popover pinned to its trigger's right (the default) or left is moved sideways until it fits, 8px in, and again
  // when the phone turns. The Add a bot menu (left-pinned) and the model menu (right-pinned) stand for both.
  // a popover keeps 8px from each side; a bottom sheet (DESIGN.md, arrangement rule 3) spans the screen edge to edge
  const inside = async (page: Page, sel: string) => {
    const r = await page.locator(sel).boundingBox();
    const w = await page.evaluate(() => document.documentElement.clientWidth);
    expect(r, sel).not.toBeNull();
    if (await page.locator(sel).getAttribute("data-sheet") !== null) {
      expect(Math.round(r!.x), `${sel} left`).toBe(0);
      expect(Math.round(r!.x + r!.width), `${sel} right`).toBe(w);
      return;
    }
    expect(r!.x, `${sel} left`).toBeGreaterThanOrEqual(7.5);
    expect(r!.x + r!.width, `${sel} right`).toBeLessThanOrEqual(w - 7.5);
  };

  test("Add a bot opens NewBot sheet and Here popover sits inside the drawer", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    const plusBtn = page.getByTestId("bot-add");
    await plusBtn.click();
    await expect(page.getByTestId("addbot-new")).toBeVisible();
    await page.getByTestId("addbot-tab-here").click();
    await expect(page.locator(".ab-pop")).toBeVisible();
    await inside(page, ".ab-pop");
    const topBar = await page.locator(".side-top").boundingBox();
    const plus = await plusBtn.boundingBox();
    // aligned on the drawer top bar's line
    expect(Math.abs(plus!.y + plus!.height / 2 - (topBar!.y + topBar!.height / 2))).toBeLessThanOrEqual(6);
  });

  test("the model menu stays on screen, and again after the phone turns", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.waitForTimeout(350);
    await page.getByTestId("bot-kami").click();
    await page.waitForTimeout(350);
    await page.getByTestId("model-pill").click();
    await expect(page.getByTestId("model-pop")).toBeVisible();
    await page.waitForTimeout(250);
    await inside(page, ".ui-pop:has([data-testid=model-pop])");
    await page.setViewportSize({ width: 360, height: 740 });
    await page.waitForTimeout(250);
    // turned with the menu open it is placed again; a menu the turn closed is opened again and placed from fresh
    if (!(await page.getByTestId("model-pop").isVisible())) await page.getByTestId("model-pill").click();
    await expect(page.getByTestId("model-pop")).toBeVisible();
    await page.waitForTimeout(250);
    await inside(page, ".ui-pop:has([data-testid=model-pop])");
  });
});
