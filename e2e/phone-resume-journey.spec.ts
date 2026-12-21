import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import { motionDone } from "./motion";
import { delay, delivered, disconnect, installGate, offline, queueScope, reconnect, release } from "./queue-helpers";
import { clipWrites, expectMockPrompt, openApp } from "./term-find-helpers";
import { allTerminalWrites } from "./term-writes";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await installGate(page);
});

const submissions = async () => (await mock<{ submits: { bot: string; text: string; session?: string }[] }>("mock.submits")).submits;
const greeting = "  연결이 돌아와도\n직접 보낼 인사  ";
const canUpdate = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new CustomEvent("omher-before-update", { cancelable: true })));

async function phone(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, { __OMHER_RELAY__: `ws://${location.host}/relay` });
  });
}

async function lockScreen(page: Page, locked: boolean) {
  await page.evaluate(hidden => {
    Object.defineProperties(document, {
      hidden: { configurable: true, value: hidden },
      visibilityState: { configurable: true, value: hidden ? "hidden" : "visible" },
    });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new PageTransitionEvent(hidden ? "pagehide" : "pageshow", { persisted: true }));
  }, locked);
}

async function select(page: Page, id: string) {
  await page.getByTestId("menu").click();
  await page.getByTestId(id).click();
}

async function chat(page: Page) {
  await openApp(page);
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await expect(page.getByTestId("composer")).toBeEnabled();
}

test("a pause already read before return keeps both offline messages unsent", async ({ page }) => {
  await chat(page);
  await offline(page, "accepted but waiting", "later");
  await select(page, "nav-home");
  await reconnect(page);
  await page.waitForFunction(async path => {
    const s = (await import(path)).getStore().getState();
    return s.conn === "open" && s.chats.kami?.loaded && !s.chats.kami.stale;
  }, "/src/state/store.ts");
  await mock("mock.lostTurn", { bot: "kami", text: "interrupted" });
  // Force the read-before-send ordering rather than racing the outbox lock.
  await page.evaluate(async path => (await import(path)).getStore().actions.refreshMain("kami"), "/src/state/store.ts");
  await select(page, "bot-kami");
  const discard = page.getByTestId("lost-turn-discard");
  await expect(discard).toBeVisible();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(2);
  expect(await delivered()).toEqual([]);
  await discard.click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0, { timeout: 12000 });
  expect(await delivered()).toEqual([["kami", "accepted but waiting"], ["kami", "later"]]);
});

async function compose(page: Page) {
  await phone(page);
  await page.goto("/");
  await page.getByTestId("first-greeting").click();
  const panel = page.getByTestId("first-reply");
  const bot = panel.locator("select");
  const original = await bot.inputValue();
  const chosen = original === "default" ? "omh-tui" : "default";
  await bot.selectOption(chosen);
  const input = panel.locator("textarea");
  await input.fill(greeting);
  return { panel, bot, original, chosen, input };
}

async function interruption(page: Page, reason: "cleared" | "review", message: string) {
  const notice = page.getByTestId("first-interruption");
  await expect(notice).toHaveAttribute("data-reason", reason);
  await expect(notice.getByRole("status")).toContainText(message);
  await expect(notice).not.toContainText(greeting.trim());
  await expect(notice.locator("select, textarea, blockquote")).toHaveCount(0);
  for (const id of ["first-reply", "first-send", "first-next"]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await expect(page.getByTestId("first-new")).toBeVisible();
  await expect(page.getByTestId("first-close")).toBeVisible();
  return notice;
}

test.describe("first visit", () => {
  test.use({ storageState: { cookies: [], origins: [] }, locale: "ko-KR" });

  test("a pending update cannot discard a typed greeting", async ({ page }) => {
    const { input, bot, chosen } = await compose(page);
    expect(await canUpdate(page)).toBe(false);
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    expect(await submissions()).toEqual([]);
  });

  test("a delayed greeting receipt never creates a second send on re-entry", async ({ page, context }) => {
    const { chosen, panel } = await compose(page);
    await delay(page, "chat.send");
    await page.getByTestId("first-send").click();
    await expect.poll(submissions).toEqual([expect.objectContaining({ bot: chosen, text: greeting.trim() })]);
    await context.setOffline(true);
    await expect(panel).toBeHidden();
    await context.setOffline(false);
    await page.getByTestId("first-greeting").click();
    await expect(page.getByTestId("first-send")).toHaveCount(0);
    await page.waitForFunction(() => !!window.queueGate.release);
    await release(page);
    await expect(page.getByTestId("first-next")).toBeVisible();
    expect(await submissions()).toHaveLength(1);
  });

  test("an uncertain greeting stays read-only across an offline and wake cycle", async ({ page, context }) => {
    const { panel, chosen } = await compose(page);
    await delay(page, "chat.send", "lose");
    await page.getByTestId("first-send").click();
    await expect(panel).toHaveAttribute("data-state", "unknown");
    await context.setOffline(true);
    await expect(panel).toBeHidden();
    await context.setOffline(false);
    await page.getByTestId("first-greeting").click();
    await expect(panel).toHaveAttribute("data-state", "unknown");
    await expect(page.getByTestId("first-send")).toHaveCount(0);
    await expect(page.getByTestId("first-next")).toHaveCount(0);
    expect(await submissions()).toEqual([expect.objectContaining({ bot: chosen, text: greeting.trim() })]);
  });

  test("a replacement server with identical bot names cannot inherit either field", async ({ page }) => {
    const { input, bot, original } = await compose(page);
    await disconnect(page);
    await expect(page.getByTestId("phone-state")).toHaveAttribute("data-state", /connecting|unreachable/);
    await mock("mock.reset");
    await reconnect(page);
    await page.getByTestId("first-greeting").click();
    await interruption(page, "cleared", "봇을 다시 고르고");
    await page.getByTestId("first-new").click();
    await expect(input).toHaveValue(/731/);
    await expect(bot).toHaveValue(original);
    expect(await submissions()).toEqual([]);
  });

  test("a brief offline interval keeps the unsent greeting and explicit bot for re-entry", async ({ page, context }) => {
    const { input, bot, chosen } = await compose(page);
    await context.setOffline(true);
    await expect(page.getByTestId("phone-state")).toHaveAttribute("data-state", "offline");
    await expect(page.getByTestId("first-send")).toBeHidden();
    await context.setOffline(false);
    await page.getByTestId("first-greeting").click();
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    expect(await submissions()).toEqual([]);
    await page.getByTestId("first-send").click();
    await expect(page.getByTestId("first-next")).toBeVisible();
    expect(await submissions()).toEqual([expect.objectContaining({
      bot: chosen, session: expect.any(String), text: greeting.trim(),
    })]);
  });
});

test("wake and network handover preserve draft, attachment and reply destination", async ({ page }) => {
  await phone(page);
  await chat(page);
  await page.getByTestId("places").click();
  // The phone relay rejects slack: links, so reply is the row's only action.
  const row = page.locator('[data-testid="where-row"][data-session="slack-og-dev-502"]');
  await row.locator("button.ew-ss").click();
  const close = page.getByTestId("panel-close-head");
  if (await close.isVisible()) await close.click();
  const reply = page.getByTestId("reply-chip");
  await expect(reply).toContainText("#og-dev");
  const box = page.getByTestId("composer");
  await box.fill("not sent yet");
  await box.evaluate(el => {
    const data = new DataTransfer();
    data.items.add(new File(["fixture"], "draft.txt", { type: "text/plain" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  });
  const file = page.getByTestId("attach-chip");
  await expect(file).toContainText("draft.txt");
  await lockScreen(page, true);
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  await reconnect(page);
  await lockScreen(page, false);
  await expect(page.getByTestId("bot-offline-outbox")).toBeHidden();
  expect(await canUpdate(page)).toBe(false);
  await expect(box).toHaveValue("not sent yet");
  await expect(reply).toContainText("#og-dev");
  await expect(file).toContainText("draft.txt");
  expect(await delivered()).toEqual([]);
});

test("a deferred update and screen lock keep the reader away from the bottom", async ({ page }) => {
  await phone(page);
  await chat(page);
  const timeline = page.getByTestId("timeline");
  const text = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}.`).join("\n\n");
  await mock("mock.emit", { events: [{ event: "message", bot: "kami", id: "history", text }] });
  await expect(timeline.getByText("Line 60.")).toBeVisible();
  await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
  await timeline.evaluate(el => { el.scrollTop = 100; });
  await expect(page.getByTestId("jump-bottom")).toBeVisible();
  await lockScreen(page, true);
  await lockScreen(page, false);
  expect(await canUpdate(page)).toBe(false);
  await expect(page.getByTestId("jump-bottom")).toBeVisible();
  expect(await timeline.evaluate(el => el.scrollTop)).toBe(100);
});

test("a replacement page keeps a lost receipt for review and never repeats the send", async ({ page }) => {
  await phone(page);
  await chat(page);
  await offline(page, "one request");
  await delay(page, "chat.send", "lose");
  await reconnect(page);
  const retry = page.getByTestId("bot-outbox-retry");
  await expect(retry).toBeVisible();
  expect(await delivered()).toEqual([["kami", "one request"]]);
  expect(await canUpdate(page)).toBe(false);
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await expect(retry).toBeVisible();
  await expect(page.getByTestId("bot-outbox-item")).toContainText("one request");
  await page.getByTestId("bot-outbox-discard").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([["kami", "one request"]]);
});

test("full storage leaves the only copy in the composer across reconnect", async ({ page }) => {
  await chat(page);
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    const full = () => { throw new DOMException("full", "QuotaExceededError"); };
    Storage.prototype.setItem = function(key, value) {
      if (key === "omher.offline.outbox.v1") return full();
      return set.call(this, key, value);
    };
    IDBObjectStore.prototype.add = IDBObjectStore.prototype.put = full;
  });
  const box = page.getByTestId("composer");
  await box.fill("only copy");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  await reconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeHidden();
  await expect(box).toHaveValue("only copy");
  expect(await delivered()).toEqual([]);
});

for (const change of ["history", "computer"] as const) {
  test(`same bot, different ${change}: copy or discard but never retry`, async ({ page }) => {
    await chat(page);
    await offline(page, "only for the original");
    if (change === "history") {
      await mock("mock.clearHistory", { bot: "kami" });
    } else {
      // Only the roster changes. The bot, session and history ids still match.
      const port = process.env.OMHER_MOCK_PORT || "5308";
      await page.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${port}/`), socket => {
        const server = socket.connectToServer();
        const lists = new Set<string>();
        socket.onMessage(raw => {
          const request = JSON.parse(String(raw));
          if (request.op === "bots.list") lists.add(request.id);
          server.send(raw);
        });
        server.onMessage(raw => {
          const frame = JSON.parse(String(raw));
          if (!lists.delete(frame.id)) return socket.send(raw);
          const bot = frame.result.bots.find((b: { name: string }) => b.name === "kami");
          if (!bot) throw new Error("Missing original bot in fixture");
          bot.host = { kind: "ssh", peer: "another", host: "fixture", label: "Other" };
          socket.send(JSON.stringify(frame));
        });
      });
    }
    await reconnect(page);
    const copy = page.getByTestId("bot-outbox-copy");
    await expect(copy).toBeVisible();
    await expect(page.getByTestId("bot-outbox-retry")).toHaveCount(0);
    await copy.click();
    await expect.poll(() => clipWrites(page)).toContain("only for the original");
    await page.getByTestId("bot-outbox-discard").click();
    await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
    expect(await delivered()).toEqual([]);
  });
}

test("a lost steer receipt does not turn a follow-up into another main send", async ({ page }) => {
  await mock("mock.manual", { bot: "kami" });
  await chat(page);
  const box = page.getByTestId("composer");
  const send = page.getByTestId("send");
  await box.fill("original task");
  await send.click();
  await expect(page.getByTestId("stop")).toBeVisible();
  await delay(page, "chat.steer", "lose");
  await box.fill("one extra instruction");
  await send.click();
  await expect(page.getByTestId("bubble-steer-unknown")).toBeVisible();
  await mock("mock.endTurn", { bot: "kami" });
  await expect(page.getByTestId("stop")).toHaveCount(0);
  await expect(page.getByTestId("bubble-user").filter({ hasText: "original task" })).toHaveCount(1);
  await expect(page.getByTestId("bubble-steer-unknown")).toBeVisible();
  expect(await mock("mock.steers")).toEqual({ steers: [{ bot: "kami", text: "one extra instruction" }] });
  expect(await submissions()).toEqual([expect.objectContaining({ bot: "kami", text: "original task" })]);
});

test("removing a recovered follow-up keeps its original words and the newer draft", async ({ page }) => {
  await chat(page);
  const text = "follow-up from the previous version";
  await page.evaluate(text => {
    sessionStorage.setItem("omher.heldQueue", JSON.stringify({ kami: [{ text, wire: text, tsMs: Date.now() }] }));
  }, text);
  await page.reload();
  const row = page.getByTestId("bubble-user").filter({ hasText: text });
  await expect(row.getByTestId("bubble-target-changed")).toBeVisible();
  const box = page.getByTestId("composer");
  await box.fill("different draft");
  await row.getByTestId("bubble-unqueue").click();
  await expect(row.getByTestId("bubble-unqueue")).toHaveCount(0);
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(text);
  await expect(row.getByTestId("bubble-retry")).toHaveCount(0);
  await expect(box).toHaveValue("different draft");
  expect(await delivered()).toEqual([]);
});

test("two phones reusing one row number cannot run each other's offline input on wake", async ({ page, browser }) => {
  async function terminal(p: Page) {
    await openApp(p);
    const id = await p.evaluate(() => {
      const host: Window & { __omherSessions?: { startTerminal(agent: string, dir: string): string } } = window;
      if (!host.__omherSessions) throw new Error("Missing mock terminal");
      return host.__omherSessions.startTerminal("claude", "/home/you/code/practice");
    });
    await expectMockPrompt(p, id);
    await p.getByTestId("session-terminal-toggle").click();
    await expect(p.getByTestId("term-chat")).toBeVisible();
    return { id, scope: await queueScope(p), writes: await allTerminalWrites(p) };
  }
  const first = await terminal(page);
  await disconnect(page);
  await expect(page.getByTestId("term-pending-queue")).toBeVisible();
  await page.getByTestId("composer").fill("manual 732");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("term-queue-item")).toContainText("manual 732");
  await lockScreen(page, true);
  const other = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await installGate(other);
    const second = await terminal(other);
    expect(second.id).toBe(first.id);
    expect(second.scope).not.toBe(first.scope);
    await reconnect(page);
    await lockScreen(page, false);
    await expect(page.getByTestId("term-queue-send-now")).toBeEnabled();
    await expect(other.getByTestId("term-queue-item")).toHaveCount(0);
    await page.getByTestId("term-queue-discard").click();
    await expect(page.getByTestId("term-queue-item")).toHaveCount(0);
    expect(await allTerminalWrites(page)).toEqual(first.writes);
    expect(await allTerminalWrites(other)).toEqual(second.writes);
    expect(await delivered()).toEqual([]);
  } finally {
    await other.close();
  }
});

test.describe("socket boundary", () => {
  test.use({ storageState: { cookies: [], origins: [] }, locale: "ko-KR" });

  const connection = (page: Page) => page.evaluate(async path => {
    const state = (await import(path)).getStore().getState();
    return state.conn === "open" ? Number(state.connectionId) : null;
  }, "/src/state/store.ts");

  // Keep the mock server, page, browser storage and roster unchanged. No
  // navigator.onLine override, mock.reset, or simulated sign-in in this gap.
  async function reopenSocket(page: Page, primaryOnly = false) {
    const before = await connection(page);
    expect(before).not.toBeNull();
    const roster = await mock("bots.list");
    const primary = await page.evaluateHandle(() => window.queueGate.sockets[0]);
    expect(await primary.evaluate(s => s.readyState)).toBe(1);
    if (primaryOnly) {
      // The separate greeting client must not have to fail first.
      await primary.evaluate(s => {
        window.queueGate.offline = true;
        s.close();
      });
    } else {
      await disconnect(page);
    }
    await expect.poll(() => primary.evaluate(s => s.readyState)).toBe(3);
    await expect.poll(() => connection(page)).toBeNull();
    await expect(page.getByTestId("phone-state")).toHaveAttribute("data-state", /connecting|unreachable/);
    await reconnect(page);
    await expect.poll(() => connection(page)).toBeGreaterThan(Number(before));
    await expect(page.getByTestId("first-greeting")).toBeVisible();
    expect(await mock("bots.list")).toEqual(roster);
    expect(await page.evaluate(() => navigator.onLine)).toBe(true);
    await primary.dispose();
  }

  test("socket close on the same mock PC cannot prove ownership of an unsent greeting", async ({ page }) => {
    const { input, bot, original, chosen } = await compose(page);
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    await reopenSocket(page);
    await page.getByTestId("first-greeting").click();
    await interruption(page, "cleared", "봇을 다시 고르고");
    expect(await submissions()).toEqual([]);
    await page.getByTestId("first-new").click();
    // Privacy boundary, NOT evidence of same-owner recovery.
    await expect(input).toHaveValue("첫 연결 확인 731에 731로 답해 줘");
    await expect(bot).toHaveValue(original);
    expect(await submissions()).toEqual([]);
  });

  test("socket close after receipt loss on the same mock PC never replays the greeting", async ({ page }) => {
    const { input, chosen, panel, bot, original } = await compose(page);
    await delay(page, "chat.send", "lose");
    await page.getByTestId("first-send").click();
    await expect(panel).toHaveAttribute("data-state", "unknown");
    const received = await submissions();
    expect(received).toEqual([expect.objectContaining({ bot: chosen, session: expect.any(String), text: greeting.trim() })]);
    await reopenSocket(page);
    await page.getByTestId("first-greeting").click();
    await interruption(page, "review", "다시 보내기 전에");
    await page.getByTestId("first-close").click();
    await expect(page.getByTestId("first-interruption")).toHaveCount(0);
    await expect(page.getByTestId("first-send")).toHaveCount(0);
    await page.getByTestId("first-greeting").click();
    await interruption(page, "review", "다시 보내기 전에");
    expect(await submissions()).toEqual(received);
    await page.getByTestId("first-new").click();
    await expect(panel).toHaveAttribute("data-state", "draft");
    await expect(input).toHaveValue("첫 연결 확인 731에 731로 답해 줘");
    await expect(bot).toHaveValue(original);
    await expect(page.getByTestId("first-next")).toHaveCount(0);
    expect(await submissions()).toEqual(received);
  });

  for (const stage of ["sending", "checking"] as const) {
    test(`primary socket alone closes while ${stage} and never enables a silent retry`, async ({ page }) => {
      const { panel, input, bot, original, chosen } = await compose(page);
      if (stage === "sending") await delay(page, "chat.send");
      else await mock("mock.manual", { bot: chosen });
      await page.getByTestId("first-send").click();
      if (stage === "sending") await page.waitForFunction(() => !!window.queueGate.release);
      await expect(panel).toHaveAttribute("data-state", stage);
      const received = await submissions();
      expect(received).toEqual([expect.objectContaining({ bot: chosen, text: greeting.trim() })]);
      await reopenSocket(page, true);
      await page.getByTestId("first-greeting").click();
      if (stage === "sending") await release(page);
      await interruption(page, "review", "다시 보내기 전에");
      expect(await submissions()).toEqual(received);
      await page.getByTestId("first-new").click();
      await expect(bot).toHaveValue(original);
      await expect(input).toHaveValue("첫 연결 확인 731에 731로 답해 줘");
      await expect(page.getByTestId("first-send")).toBeEnabled();
      expect(await submissions()).toEqual(received);
    });
  }

  for (const prior of ["untouched", "received"] as const) {
    test(`an ${prior} greeting needs no warning after socket replacement`, async ({ page }) => {
      await phone(page);
      await page.goto("/");
      await page.getByTestId("first-greeting").click();
      if (prior === "received") {
        await page.getByTestId("first-send").click();
        await expect(page.getByTestId("first-next")).toBeVisible();
      }
      const rows = await submissions();
      expect(rows).toHaveLength(prior === "received" ? 1 : 0);
      await reopenSocket(page);
      await page.getByTestId("first-greeting").click();
      await expect(page.getByTestId("first-send")).toBeEnabled();
      await expect(page.getByTestId("first-interruption")).toHaveCount(0);
      expect(await submissions()).toEqual(rows);
    });
  }

  for (const [language, theme, width, reason, message] of [
    ["ko", "light", 320, "review", "다시 보내기 전에"],
    ["en", "dark", 320, "cleared", "Choose a bot"],
    ["ja", "light", 390, "cleared", "ボットを選び直し"],
    ["zh", "dark", 390, "review", "再次发送前"],
  ] as const) {
    test(`socket notice in ${language} at ${width} in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await page.addInitScript(({ language, theme }) => {
        localStorage.setItem("omher.lang", language);
        localStorage.setItem("omher.theme", theme);
      }, { language, theme });
      const { panel } = await compose(page);
      if (reason === "review") {
        await delay(page, "chat.send", "lose");
        await page.getByTestId("first-send").click();
        await expect(panel).toHaveAttribute("data-state", "unknown");
      }
      await reopenSocket(page);
      await page.getByTestId("first-greeting").click();
      const notice = await interruption(page, reason, message);
      await motionDone(page);
      await expect(notice).toBeInViewport({ ratio: 1 });
      expect(await notice.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      for (const button of await notice.getByRole("button").all()) {
        expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
      if (process.env.OMHER_SHOTS) {
        await page.screenshot({ path: `${process.env.OMHER_SHOTS}/resume-${reason}-${language}-${width}.png`, animations: "disabled" });
      }
      expect(await submissions()).toHaveLength(reason === "review" ? 1 : 0);
    });
  }

  test("an unrelated roster addition and removal keep the explicit greeting target", async ({ page }) => {
    const { input, bot, chosen } = await compose(page);
    const before = await connection(page);
    const list = (on: boolean) => page.evaluate(async ({ path, on }) => {
      const store = (await import(path)).getStore();
      store.actions.listBot("kami", on);
      return store.getState().ui.roster.includes("kami");
    }, { path: "/src/state/store.ts", on });
    const extra = bot.locator('option[value="kami"]');
    await expect(extra).toHaveCount(0);
    expect(await list(true)).toBe(true);
    await expect(extra).toHaveCount(1);
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    expect(await list(false)).toBe(false);
    await expect(extra).toHaveCount(0);
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    expect(await connection(page)).toBe(before);
    expect(await submissions()).toEqual([]);
  });

  test("removing the selected bot cannot move its greeting to the next bot", async ({ page }) => {
    const { input, bot, original, chosen, panel } = await compose(page);
    await page.evaluate(async ({ path, chosen }) => {
      (await import(path)).getStore().actions.listBot(chosen, false);
    }, { path: "/src/state/store.ts", chosen });
    await expect(panel).toBeHidden();
    await page.getByTestId("first-greeting").click();
    await expect(bot).toHaveValue(original);
    await expect(input).toHaveValue("첫 연결 확인 731에 731로 답해 줘");
    expect(await submissions()).toEqual([]);
  });

  async function routeOwner(page: Page, getOwner: () => string | null, dropBot?: () => string | null) {
    const port = process.env.OMHER_MOCK_PORT || "5308";
    const opened = { count: 0 };
    await page.addInitScript((p) => {
      const bridgeUrl = `ws://127.0.0.1:${p}/bridge?token=dev`;
      Object.assign(window, {
        __OMHER_REMOTE_BRIDGE__: bridgeUrl,
        __OMHER_BRIDGE_URL__: async () => bridgeUrl,
      });
    }, port);
    await page.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${port}/bridge`), socket => {
      opened.count += 1;
      const url = new URL(socket.url());
      const optIn = url.searchParams.get("scope") === "1" && !url.searchParams.has("link");
      const server = socket.connectToServer();
      let sentMeta = false;
      const emitMetaOnce = () => {
        if (!optIn || sentMeta) return;
        sentMeta = true;
        socket.send(JSON.stringify({ __omher_phone_scope__: getOwner() }));
      };
      // Emit one-time upgrade metadata before any upstream frame (including null when not attested).
      queueMicrotask(emitMetaOnce);
      const hellos = new Set<string>();
      const lists = new Set<string>();
      socket.onMessage(raw => {
        try {
          const req = JSON.parse(String(raw));
          if (req.op === "hello" && typeof req.id === "string") hellos.add(req.id);
          if (req.op === "bots.list" && typeof req.id === "string") lists.add(req.id);
        } catch { /* forward raw */ }
        server.send(raw);
      });
      server.onMessage(raw => {
        emitMetaOnce();
        try {
          const frame = JSON.parse(String(raw));
          if (hellos.delete(frame.id) && frame.ok && frame.result) {
            // Plant a spoofed raw hello.owner_scope to prove the client ignores raw hello scope.
            frame.result.owner_scope = "f".repeat(64);
            return socket.send(JSON.stringify(frame));
          }
          if (lists.delete(frame.id) && frame.ok && Array.isArray(frame.result?.bots)) {
            const dropped = dropBot?.();
            if (dropped) frame.result.bots = frame.result.bots.filter((b: { name: string }) => b.name !== dropped);
            return socket.send(JSON.stringify(frame));
          }
        } catch { /* forward raw */ }
        socket.send(raw);
      });
    });
    return opened;
  }

  for (const replacement of ["different", "unverified"] as const) {
    test(`a ${replacement} owner on the send connection cannot receive a restored greeting`, async ({ page }) => {
      let owner: string | null = "a".repeat(64);
      await routeOwner(page, () => owner);
      const { chosen, panel, input } = await compose(page);
      await page.reload();
      await page.getByTestId("first-greeting").click();
      await expect(input).toHaveValue(greeting);
      const before = await mock("thread.list", { bot: chosen });
      owner = replacement === "different" ? "b".repeat(64) : null;
      await page.getByTestId("first-send").click();
      await expect(panel).toHaveAttribute("data-state", "unavailable");
      await expect(page.getByTestId("first-edit")).toHaveCount(0);
      expect(await page.evaluate(() => sessionStorage.getItem("omher.firstReply.draft.v1"))).toBeNull();
      expect(await submissions()).toEqual([]);
      expect(await mock("thread.list", { bot: chosen })).toEqual(before);
    });
  }

  test("a pre-send account refusal keeps the chosen bot and editable greeting without retrying", async ({ page }) => {
    await routeOwner(page, () => "a".repeat(64));
    const { chosen, panel, input, bot } = await compose(page);
    await mock("mock.ready", { bot: chosen, ok: false });
    await page.getByTestId("first-send").click();
    await expect(panel).toHaveAttribute("data-state", "account");
    await expect(page.getByTestId("first-edit")).toHaveText("인사 다시 수정");
    await page.getByTestId("first-edit").click();
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    await input.fill("다시 쓴 인사");
    await mock("mock.ready", { bot: chosen, ok: true });
    expect(await submissions()).toEqual([]);
    await page.getByTestId("first-send").click();
    await expect(page.getByTestId("first-next")).toBeVisible();
    expect(await submissions()).toEqual([expect.objectContaining({ bot: chosen, text: "다시 쓴 인사" })]);
  });

  test("same verified owner preserves unsent greeting across socket replacement and page reload without replay", async ({ page }) => {
    const ownerA = "a".repeat(64);
    const opened = await routeOwner(page, () => ownerA);
    const { input, bot, chosen } = await compose(page);
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    const beforeReplace = opened.count;

    await reopenSocket(page);
    // Re-attestation happens on the single replacement primary bridge socket (no extra BridgeClient).
    expect(opened.count).toBe(beforeReplace + 1);
    await page.getByTestId("first-greeting").click();
    await expect(page.getByTestId("first-interruption")).toHaveCount(0);
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    expect(await submissions()).toEqual([]);

    await page.reload();
    await expect(page.getByTestId("first-greeting")).toBeVisible();
    await page.getByTestId("first-greeting").click();
    await expect(page.getByTestId("first-interruption")).toHaveCount(0);
    await expect(input).toHaveValue(greeting);
    await expect(bot).toHaveValue(chosen);
    expect(await submissions()).toEqual([]);

    await page.getByTestId("first-send").click();
    await expect(page.getByTestId("first-next")).toBeVisible();
    expect(await submissions()).toEqual([expect.objectContaining({
      bot: chosen, session: expect.any(String), text: greeting.trim(),
    })]);
    expect(await page.evaluate(() => sessionStorage.getItem("omher.firstReply.draft.v1"))).toBeNull();
  });

  test("different verified owner or unverified replacement purges the greeting draft on reconnect and reload", async ({ page }) => {
    let currentOwner: string | null = "a".repeat(64);
    await routeOwner(page, () => currentOwner);
    const { input, bot, original } = await compose(page);
    await expect(input).toHaveValue(greeting);

    currentOwner = "b".repeat(64);
    await reopenSocket(page);
    await page.getByTestId("first-greeting").click();
    await interruption(page, "cleared", "봇을 다시 고르고");
    expect(await page.evaluate(() => sessionStorage.getItem("omher.firstReply.draft.v1"))).toBeNull();
    await page.getByTestId("first-new").click();
    await expect(input).toHaveValue(/731/);
    await expect(bot).toHaveValue(original);
    expect(await submissions()).toEqual([]);

    await input.fill("second owner draft");
    currentOwner = null;
    await page.reload();
    await expect(page.getByTestId("first-greeting")).toBeVisible();
    await page.getByTestId("first-greeting").click();
    await expect(input).toHaveValue(/731/);
    await expect(input).not.toHaveValue("second owner draft");
    expect(await page.evaluate(() => sessionStorage.getItem("omher.firstReply.draft.v1"))).toBeNull();
    expect(await submissions()).toEqual([]);
  });

  test("uncertain greeting stays read-only across reload for the same verified owner and never replays", async ({ page }) => {
    const ownerA = "a".repeat(64);
    await routeOwner(page, () => ownerA);
    const { panel, chosen } = await compose(page);
    await delay(page, "chat.send", "lose");
    await page.getByTestId("first-send").click();
    await expect(panel).toHaveAttribute("data-state", "unknown");
    await expect(page.getByTestId("first-edit")).toHaveCount(0);
    const received = await submissions();
    expect(received).toEqual([expect.objectContaining({ bot: chosen, text: greeting.trim() })]);

    await page.reload();
    await expect(page.getByTestId("first-greeting")).toBeVisible();
    await page.getByTestId("first-greeting").click();
    await interruption(page, "review", "다시 보내기 전에");
    expect(await submissions()).toEqual(received);
  });

  test("secret greeting draft is never persisted across reload and missing bot is purged without shifting", async ({ page }) => {
    const ownerA = "a".repeat(64);
    let dropped: string | null = null;
    await routeOwner(page, () => ownerA, () => dropped);
    const { input, bot, chosen, original } = await compose(page);
    const secretText = ["token", "synthetic987654"].join("=");
    await input.fill(secretText);
    expect(await page.evaluate(() => sessionStorage.getItem("omher.firstReply.draft.v1"))).toBeNull();
    await page.reload();
    await page.getByTestId("first-greeting").click();
    await expect(input).toHaveValue(/731/);
    await expect(input).not.toContainText("synthetic987654");

    await bot.selectOption(chosen);
    await input.fill("draft for removed bot");
    expect(await page.evaluate(() => sessionStorage.getItem("omher.firstReply.draft.v1"))).toContain("draft for removed bot");
    dropped = chosen;
    await page.reload();
    await page.getByTestId("first-greeting").click();
    await interruption(page, "cleared", "봇을 다시 고르고");
    await page.getByTestId("first-new").click();
    await expect(bot).toHaveValue(original);
    await expect(input).toHaveValue(/731/);
    expect(await submissions()).toEqual([]);
  });
});
