import { expect, test, type Page } from "@playwright/test";
import { delay, delivered, disconnect, installGate, reconnect, release } from "./queue-helpers";
import { mock, openApp } from "./term-find-helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test.beforeEach(async () => mock("mock.reset"));

async function openKami(page: Page) {
  await openApp(page);
  if (!await page.getByTestId("composer").isVisible()) {
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-kami").click();
  }
  await expect(page.getByTestId("composer")).toBeEnabled();
}

async function waitForChat(page: Page) {
  await page.waitForFunction(async () =>
    (await import("/src/state/store.ts" as string)).getStore().getState().chats.kami?.sessionId === "main-kami");
  await expect(page.getByTestId("timeline").locator(".msg").first()).toBeVisible();
}

async function pasteFile(page: Page, name: string) {
  await page.getByTestId("composer").evaluate((el, name) => {
    const data = new DataTransfer();
    data.items.add(new File(["example"], name, { type: "text/plain" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  }, name);
  await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", name);
}

test("a full queue keeps the next message in the box and another bot's draft survives reload", async ({ page }) => {
  await mock("mock.manual", { bot: "kami" });
  await openKami(page);
  await waitForChat(page);
  const box = page.getByTestId("composer");
  await box.fill("run");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("stop")).toBeVisible();
  const texts = Array.from({ length: 21 }, (_, i) => `/wait ${i} `.padEnd(20_000, "한"));
  await page.evaluate(async rows => {
    sessionStorage.setItem("__kept", "1");
    const { actions, getState } = (await import("/src/state/store.ts" as string)).getStore();
    for (const text of rows) await actions.send(text, getState().chats.kami.guardedSend.historyId);
  }, texts.slice(0, 20));
  await box.fill(texts[20]);
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toContainText(/queue/i);
  expect((await box.inputValue()) === texts[20]).toBe(true);
  await box.fill("끝");
  await page.getByTestId("menu").click();
  await page.getByTestId("bot-friren").click();
  await expect(page.locator('[data-pane="friren"]')).toBeVisible();
  await box.fill("다른 초안");
  await page.reload();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts.friren)).toBe("다른 초안");
  await expect(page.locator('[data-pane="friren"]')).toBeVisible();
  await expect(box).toHaveValue("다른 초안");
  await page.getByTestId("menu").click();
  await page.getByTestId("bot-kami").click();
  await expect(box).toHaveValue("끝");
  const held = await page.evaluate(() => JSON.parse(sessionStorage.getItem("omher.heldQueue")!).kami);
  expect(held).toHaveLength(20);
  expect(held.map((item: { text: string }) => item.text)).toEqual(texts.slice(0, 20));
  expect(await delivered()).toEqual([["kami", "run"]]);
});

async function mixedQueue(page: Page) {
  await mock("mock.manual", { bot: "kami" });
  await openKami(page);
  await waitForChat(page);
  const box = page.getByTestId("composer");
  const send = async (text: string) => {
    await box.fill(text);
    await page.getByTestId("send").click();
    await expect(box).toHaveValue("");
  };
  await send("run");
  await expect(page.getByTestId("stop")).toBeVisible();
  const caption = "앞\n검토\n뒤";
  const typed = "초안\n검토\n끝";
  await pasteFile(page, "notes.txt");
  await send(caption);
  await send("검토");
  await box.fill(typed);
  await expect(page.locator('[data-testid="bubble-user"][data-held]')).toHaveCount(2);
  return { caption, typed };
}

test("reloading a mixed queue leaves matching lines in the file caption and typed draft", async ({ page }) => {
  const { caption, typed } = await mixedQueue(page);
  const held = page.locator('[data-testid="bubble-user"][data-held]');
  for (let reload = 0; reload < 2; reload++) {
    await page.reload();
    await expect(held).toHaveCount(1);
    await expect(held).toContainText("검토");
    await expect(page.getByTestId("composer")).toHaveValue(caption + "\n" + typed);
  }
  expect(await delivered()).toEqual([["kami", "run"]]);
});

test("a fresh tab recovers the complete mixed queue as text in its original order", async ({ page, context }) => {
  const { caption, typed } = await mixedQueue(page);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const fresh = await context.newPage();
  await openKami(fresh);
  await waitForChat(fresh);
  await expect(fresh.getByTestId("composer")).toHaveValue([caption, "검토", typed].join("\n"));
  await expect(fresh.locator('[data-testid="bubble-user"][data-held]')).toHaveCount(0);
  expect(await delivered()).toEqual([["kami", "run"]]);
});

test("an oversized set of unconfirmed rows survives with another bot's draft and never resends", async ({ page }) => {
  await openKami(page);
  await waitForChat(page);
  const rows = Array.from({ length: 21 }, (_, i) => `pending ${i} `.padEnd(i === 0 ? 19_999 : 20_000, "나"));
  await page.evaluate(async rows => {
    sessionStorage.setItem("__kept", "1");
    const { dispatch } = (await import("/src/state/store.ts" as string)).getStore();
    for (const [i, text] of rows.entries()) {
      const id = "local-uncertain-" + i;
      dispatch({ type: "local.user", bot: "kami", id, text, now: Date.now() });
      dispatch({ type: "send.unconfirmed", bot: "kami", id });
    }
    const { setDraft } = await import("/src/app/drafts.ts" as string);
    setDraft("friren", "또 다른 초안");
    setDraft("default", ["token", "synthetic"].join("="));
  }, rows);
  await page.getByTestId("composer").fill("끝");
  for (let reload = 0; reload < 2; reload++) {
    await page.reload();
    await waitForChat(page);
    expect(await page.evaluate(() => {
      const { kami, ...other } = JSON.parse(localStorage.getItem("omher.resume")!).drafts;
      return other;
    })).toEqual({ friren: "또 다른 초안" });
    const text = await page.getByTestId("composer").inputValue();
    const expected = [...rows, "끝"].join("\n");
    expect(text.length).toBe(420_021);
    expect(text === expected).toBe(true);
    expect(await delivered()).toEqual([]);
  }
});

test("a stale tab editing another bot preserves a saved draft and an explicit deletion", async ({ page, context }) => {
  await openKami(page);
  await waitForChat(page);
  const box = page.getByTestId("composer");
  await box.fill("erase this");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts.kami)).toBe("erase this");
  const second = await context.newPage();
  await second.goto("/");
  await waitForChat(second);
  await expect(second.getByTestId("composer")).toHaveValue("erase this");
  await box.fill("");
  await page.getByTestId("menu").click();
  await page.getByTestId("bot-default").click();
  await expect(page.locator('[data-pane="default"]')).toBeVisible();
  await box.fill("first tab's edit");
  const closed = page.waitForEvent("close");
  await page.close({ runBeforeUnload: true });
  await closed;
  const drafts = (p: Page) => p.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts);
  expect(await drafts(second)).toEqual({ default: "first tab's edit" });
  await second.getByTestId("menu").click();
  await second.getByTestId("bot-friren").click();
  await expect(second.locator('[data-pane="friren"]')).toBeVisible();
  await second.getByTestId("composer").fill("second tab's edit");
  const otherClosed = second.waitForEvent("close");
  await second.close({ runBeforeUnload: true });
  await otherClosed;
  const fresh = await context.newPage();
  await fresh.goto("/");
  await expect(fresh.getByTestId("composer")).toHaveValue("second tab's edit");
  expect(await drafts(fresh)).toEqual({ default: "first tab's edit", friren: "second tab's edit" });
  await fresh.getByTestId("menu").click();
  await fresh.getByTestId("bot-default").click();
  await expect(fresh.getByTestId("composer")).toHaveValue("first tab's edit");
  await fresh.getByTestId("menu").click();
  await fresh.getByTestId("bot-kami").click();
  await expect(fresh.getByTestId("composer")).toHaveValue("");
  expect(await delivered()).toEqual([]);
});

test("reloading during the first open keeps a new draft without sending it", async ({ page }) => {
  await installGate(page, "chat.open");
  await openKami(page);
  await page.waitForFunction(() => !!window.queueGate.release);
  await page.evaluate(() => sessionStorage.setItem("__kept", "1"));
  const box = page.getByTestId("composer");
  const text = "작성 중 🙂\n두 번째 줄";
  await box.fill(text);
  await page.reload();
  await page.waitForFunction(() => !!window.queueGate.release);
  await expect(box).toHaveValue(text);
  await release(page);
  await waitForChat(page);
  await expect(box).toHaveValue(text);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume") || "null")?.drafts.kami)).toBe(text);
  expect(await page.evaluate(() => sessionStorage.getItem("omher.bootDrafts"))).toBeNull();
  expect(await delivered()).toEqual([]);
});

test("early draft edits survive reload alongside the saved session, held message and other drafts", async ({ page }) => {
  const prior = {
    v: 1, at: 1, bot: "kami", view: "chat", session: null, panelOpen: false, panelTab: "runs", runsFull: false, runId: "run1",
    sessions: [{ id: "s8", agent: "claude", cwd: "/example", startedAt: 1, view: "terminal", running: false }],
    drafts: { kami: "held\nold", friren: "복".repeat(20_001), "agent:s8": "terminal draft" },
  };
  const held = { kami: [{ text: "held", wire: "held", tsMs: 1 }] };
  await page.addInitScript(({ prior, held }) => {
    if (sessionStorage.getItem("__kept")) return;
    sessionStorage.setItem("__kept", "1");
    sessionStorage.setItem("omher.heldQueue", JSON.stringify(held));
    localStorage.setItem("omher.resume", JSON.stringify(prior));
  }, { prior, held });
  await installGate(page, "chat.open");
  await openKami(page);
  await page.waitForFunction(() => !!window.queueGate.release);
  const box = page.getByTestId("composer");
  await expect(box).toHaveValue("old");
  const updated = JSON.stringify({ ...prior, at: 2, runId: "another tab's selection" });
  await page.evaluate(value => localStorage.setItem("omher.resume", value), updated);
  await box.fill("edited");
  await page.reload();
  await page.waitForFunction(() => !!window.queueGate.release);
  await expect(box).toHaveValue("edited");
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem("omher.heldQueue")!))).toEqual(held);
  expect(await page.evaluate(value => localStorage.getItem("omher.resume") === value, updated)).toBe(true);
  await box.fill("");
  await page.reload();
  await page.waitForFunction(() => !!window.queueGate.release);
  await expect(box).toHaveValue("");
  expect(await delivered()).toEqual([]);
});

test("the first open excludes sensitive edits and freezes autosave while ending", async ({ page }) => {
  await installGate(page, "chat.open");
  await openKami(page);
  await page.waitForFunction(() => !!window.queueGate.release);
  const box = page.getByTestId("composer");
  const pending = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("omher.bootDrafts") || "{}").kami);
  await box.fill("before ending");
  await expect.poll(pending).toBe("before ending");
  await page.evaluate(async () => {
    const { onEndNotice } = await import("/src/app/sessionEnd.ts" as string);
    await onEndNotice({ ending: true, ttlMs: 60_000 });
  });
  await box.fill("during ending");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  expect(await pending()).toBe("before ending");
  await page.evaluate(async () => {
    const { onEndNotice } = await import("/src/app/sessionEnd.ts" as string);
    await onEndNotice({ ending: false, ttlMs: 0 });
  });
  await box.fill(["token", "synthetic"].join("="));
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  expect(await pending()).toBe("");
  expect(await page.evaluate(() => localStorage.getItem("omher.resume"))).toBeNull();
  expect(await delivered()).toEqual([]);
});

test("files and pasted text added during the first open reach the same chat with their caption", async ({ page }) => {
  await installGate(page, "chat.open");
  await openKami(page);
  await page.waitForFunction(() => !!window.queueGate.release);
  expect(await page.evaluate(async () =>
    (await import("/src/state/store.ts" as string)).getStore().getState().chats.kami?.sessionId ?? null)).toBeNull();
  await expect(page.getByTestId("timeline").locator(".msg")).toHaveCount(0);
  const box = page.getByTestId("composer");
  await box.fill("caption");
  await pasteFile(page, "first.txt");
  await box.evaluate(el => {
    const data = new DataTransfer();
    data.setData("text/plain", "line\n".repeat(40));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const paste = page.getByTestId("long-paste-chip");
  await expect(paste).toHaveCount(1);
  await release(page);
  await waitForChat(page);
  await expect(box).toHaveValue("caption");
  await expect(page.getByTestId("attach-chip")).toHaveCount(1);
  await expect(paste).toHaveCount(1);
  expect(await delivered()).toEqual([]);
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([
    ["kami", "@file:.hermes/attachments/first.txt\n\n@file:.hermes/attachments/pasted-text.txt\n\ncaption"],
  ]);
  const { calls } = await mock<{ calls: { op: string; params: { data_base64: string; expected_session_id: string } }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.attach").map(({ params }) => [
    params.expected_session_id, Buffer.from(params.data_base64, "base64").toString(),
  ])).toEqual([["main-kami", "example"], ["main-kami", "line\n".repeat(40)]]);
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  await expect(box).toHaveValue("");
});

test("clearing a chat detaches its files even when the bridge reuses the session ID", async ({ page }) => {
  await openKami(page);
  await waitForChat(page);
  await pasteFile(page, "before-clear.txt");
  await page.evaluate(async () => (await import("/src/state/store.ts" as string)).getStore().actions.chatClear("kami"));
  await expect(page.getByTestId("timeline").locator(".msg")).toHaveCount(0);
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  await page.getByTestId("composer").fill("after clear");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["kami", "after clear"]]);
});

test("discarding a lost turn leaves the current draft and attachment intact", async ({ page }) => {
  await mock("mock.lostTurn", { bot: "kami", text: "interrupted" });
  await openKami(page);
  await waitForChat(page);
  await page.getByTestId("composer").fill("continue");
  await pasteFile(page, "continue.txt");
  await page.getByTestId("lost-turn-discard").click();
  await expect(page.getByTestId("lost-turn")).toHaveCount(0);
  await expect(page.getByTestId("composer")).toHaveValue("continue");
  await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "continue.txt");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["kami", "@file:.hermes/attachments/continue.txt\n\ncontinue"]]);
});

test("the same conversation keeps its attachment on reconnect", async ({ page }) => {
  await installGate(page);
  await openKami(page);
  await waitForChat(page);
  await pasteFile(page, "offline.txt");
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "offline.txt");
  expect(await delivered()).toEqual([]);
  await reconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toHaveCount(0);
  await page.waitForFunction(async () => {
    const s = (await import("/src/state/store.ts" as string)).getStore().getState();
    return s.conn === "open" && s.chats.kami?.loaded && !s.chats.kami.stale && !s.chats.kami.openError &&
      s.bots.find((bot: { name: string }) => bot.name === "kami")?.status === "online";
  });
  await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "offline.txt");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["kami", "@file:.hermes/attachments/offline.txt"]]);
});

test("returning to a bot restores the unsent file in this tab only", async ({ page, context }) => {
  await openKami(page);
  await waitForChat(page);
  await page.getByTestId("composer").fill("draft");
  await pasteFile(page, "draft.txt");
  const other = await context.newPage();
  await openKami(other);
  await waitForChat(other);
  await expect(other.getByTestId("attach-chips")).toHaveCount(0);
  await other.close();
  for (const bot of ["friren", "kami"]) {
    await page.getByTestId("menu").click();
    await page.getByTestId(`bot-${bot}`).click();
    await expect(page.locator(`[data-pane="${bot}"]`)).toBeVisible();
    if (bot === "friren") await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  }
  await expect(page.getByTestId("composer")).toHaveValue("draft");
  await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "draft.txt");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["kami", "@file:.hermes/attachments/draft.txt\n\ndraft"]]);
});

for (const change of ["clear", "remove bot"] as const) {
  test(`${change} releases a hidden preview and keeps the selected bot's file`, async ({ page }) => {
    await openKami(page);
    await waitForChat(page);
    await page.getByTestId("attach-file-input").setInputFiles("e2e/fixtures/media/chart.png");
    const image = page.getByTestId("attach-chip").locator("img");
    await expect(image).toBeVisible();
    const url = await image.evaluate(img => (img as HTMLImageElement).src);
    const readable = () => page.evaluate(url => fetch(url).then(r => r.ok, () => false), url);
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-friren").click();
    await expect(page.locator('[data-pane="friren"]')).toBeVisible();
    await pasteFile(page, "other.txt");
    expect(await readable()).toBe(true);
    if (change === "clear") {
      await page.evaluate(async () => (await import("/src/state/store.ts" as string)).getStore().actions.chatClear("kami"));
    } else {
      await mock("bots.delete", { bot: "kami", confirm: "kami" });
      await expect(page.getByTestId("bot-kami")).toHaveCount(0);
    }
    expect(await readable()).toBe(false);
    await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "other.txt");
    if (change === "remove bot") return;
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-kami").click();
    await expect(page.locator('[data-pane="kami"]')).toBeVisible();
    await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  });
}

for (const change of ["clear", "clear elsewhere", "forget"] as const) {
  test(`a late attachment reply after ${change} cannot submit or replace the new draft`, async ({ page }) => {
    await installGate(page);
    await openKami(page);
    await waitForChat(page);
    await pasteFile(page, "old.txt");
    await delay(page, "chat.attach");
    await page.getByTestId("send").click();
    await page.waitForFunction(() => !!window.queueGate.release);
    const snapshot = await mock<Record<string, unknown>>("chat.open", { bot: "kami" });
    await page.evaluate(async ({ change, snapshot }) => {
      const store = (await import("/src/state/store.ts" as string)).getStore();
      if (change === "clear") await store.actions.chatClear("kami");
      else if (change === "forget") {
        store.dispatch({ type: "chat.forget", bot: "kami" });
        await store.actions.refreshMain("kami");
      } else {
        const res = { ...snapshot, messages: [], last_clear_id: "other-screen" };
        store.dispatch({ type: "chat.opened", bot: "kami", res, now: Date.now() });
      }
    }, { change, snapshot });
    await expect(page.getByTestId("attach-chips")).toHaveCount(0);
    await page.getByTestId("composer").fill("second");
    await pasteFile(page, "new.txt");
    await release(page);
    await expect(page.getByTestId("composer")).toHaveValue("second");
    await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "new.txt");
    await page.getByTestId("send").click();
    await expect.poll(delivered).toEqual([["kami", "@file:.hermes/attachments/new.txt\n\nsecond"]]);
  });
}

test("a server round trip cannot reclaim attachments from the previous visit", async ({ page }) => {
  const attach = (host: string) => mock("peers.attach", {
    peer: "mac", label: "Mac mini", host, url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
  });
  await attach("first.local");
  await installGate(page);
  await openKami(page);
  await page.evaluate(async () => (await import("/src/state/store.ts" as string)).getStore().actions.selectBot("mac:mini"));
  await pasteFile(page, "first.txt");
  await delay(page, "chat.attach");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  for (const host of ["second.local", "first.local"]) {
    await attach(host);
    await page.waitForFunction(async host => {
      const state = (await import("/src/state/store.ts" as string)).getStore().getState();
      return state.bots.find((bot: { name: string }) => bot.name === "mac:mini")?.host.host === host &&
        state.selectedBot === "mac:mini" && !state.chats["mac:mini"]?.hostChanged;
    }, host);
    await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  }
  await release(page);
  await pasteFile(page, "current.txt");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["mac:mini", "@file:.hermes/attachments/current.txt"]]);
});

test("a reread keeps the file only while the same conversation is open", async ({ page }) => {
  let replace = false;
  await page.routeWebSocket(url => url.port === (process.env.OMHER_MOCK_PORT || "5308"), client => {
    const server = client.connectToServer();
    server.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (replace && frame.result?.session_id === "main-kami") {
        frame.result.session_id = "another-kami";
        client.send(JSON.stringify(frame));
      } else client.send(raw);
    });
  });
  await openKami(page);
  await waitForChat(page);
  await pasteFile(page, "original.txt");
  const refresh = () => page.evaluate(async () => {
    const store = (await import("/src/state/store.ts" as string)).getStore();
    await store.actions.refreshMain("kami");
    return store.getState().chats.kami.sessionId;
  });
  expect(await refresh()).toBe("main-kami");
  await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "original.txt");
  replace = true;
  expect(await refresh()).toBe("another-kami");
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  expect(await delivered()).toEqual([]);
});

for (const closing of [false, true]) {
  test("overlapping saves keep both bots' drafts " + (closing ? "when one tab closes" : "with both tabs open"), async ({ page, context }) => {
    await page.goto("/");
    await waitForChat(page);
    const second = await context.newPage();
    await second.goto("/");
    await waitForChat(second);
    await second.getByTestId("menu").click();
    await second.getByTestId("bot-friren").click();
    await expect(second.locator('[data-pane="friren"]')).toBeVisible();

    // Hold the first tab between reading a snapshot and committing its edit.
    // Its sibling may start saving meanwhile. Let the first finish either way.
    let reading!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    let done!: () => void;
    const resume = new Promise<void>(resolve => { done = resolve; });
    await page.route("**/__hold_draft_read__", async route => {
      reading();
      await resume;
      await route.fulfill({ status: 200, body: "ok" });
    });
    const box = page.getByTestId("composer");
    await page.evaluate(() => {
      const read = Storage.prototype.getItem;
      Storage.prototype.getItem = function(key) {
        const prior = read.call(this, key);
        if (this === localStorage && key === "omher.resume" &&
            document.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')?.value === "first tab in progress") {
          Storage.prototype.getItem = read;
          const wait = new XMLHttpRequest();
          wait.open("GET", "/__hold_draft_read__", false);
          wait.send();
        }
        return prior;
      };
    });
    try {
      await box.fill("first tab in progress");
      await started;
      await second.getByTestId("composer").fill("second tab in progress");
      if (closing) {
        const closed = second.waitForEvent("close");
        await second.close({ runBeforeUnload: true });
        await closed;
      } else {
        await expect.poll(() => second.evaluate(() =>
          JSON.parse(localStorage.getItem("omher.resume")!).drafts.friren === "second tab in progress",
        )).toBe(true);
      }
    } finally { done(); }
    const both = { kami: "first tab in progress", friren: "second tab in progress" };
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts)).toEqual(both);
    await page.reload();
    for (const [bot, text] of Object.entries(both)) {
      await page.getByTestId("menu").click();
      await page.getByTestId("bot-" + bot).click();
      await expect(page.getByTestId("composer")).toHaveValue(text);
    }
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts)).toEqual(both);
    expect(await delivered()).toEqual([]);
  });
}

test("live draft edits exclude filtered input and attachments from both recovery copies", async ({ page }) => {
  await page.goto("/");
  await waitForChat(page);
  const box = page.getByTestId("composer");
  await box.fill("ordinary edit");
  const values = () => page.evaluate(() => [
    JSON.parse(localStorage.getItem("omher.resume") || "null")?.drafts.kami,
    JSON.parse(localStorage.getItem("omher.resume.draft.kami") || "null"),
  ]);
  await expect.poll(values).toEqual(["ordinary edit", "ordinary edit"]);
  await pasteFile(page, "unsent-example.txt");
  await box.fill(["token", "synthetic"].join("="));
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect.poll(values).toEqual([undefined, null]);
  const raw = await page.evaluate(() => Object.entries(localStorage)
    .filter(([key]) => key.startsWith("omher.resume")).map(([, value]) => value).join("\n"));
  expect(raw).not.toContain("synthetic");
  expect(raw).not.toContain("unsent-example.txt");
  expect(await delivered()).toEqual([]);
});

test("switching away saves the last input before mobile timers can freeze", async ({ page }) => {
  await openKami(page);
  await waitForChat(page);
  const box = page.getByTestId("composer");
  await box.fill("earlier");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts.kami)).toBe("earlier");
  const latest = "전화가 와도 남길 문장";
  const saved = await box.evaluate((field, value) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    return [
      JSON.parse(localStorage.getItem("omher.resume")!).drafts.kami,
      JSON.parse(localStorage.getItem("omher.resume.draft.kami")!),
    ];
  }, latest);
  await expect(box).toHaveValue(latest);
  expect(saved).toEqual([latest, latest]);
  expect(await delivered()).toEqual([]);
});

const mockPort = process.env.OMHER_MOCK_PORT || "5308";

for (const next of ["", "다음 초안"]) {
  test(`reloading before startup and a receipt keeps the first send ${next ? "with another draft" : "alone"}`, async ({ page }) => {
    const attempts: string[] = [];
    let loading = true;
    await page.routeWebSocket(url => url.port === mockPort, socket => {
      const server = socket.connectToServer();
      socket.onMessage(raw => {
        const q = JSON.parse(String(raw));
        if (q.op === "chat.send") attempts.push(q.text);
        else if (!(loading && q.op === "models.options")) server.send(raw);
      });
    });
    const text = "처음 보낸 글";
    await page.addInitScript(text => {
      if (sessionStorage.getItem("__kept")) return;
      sessionStorage.setItem("__kept", "1");
      localStorage.setItem("omher.resume", JSON.stringify({
        v: 1, at: 1, bot: "kami", view: "chat", session: null, panelOpen: false, panelTab: "runs",
        runsFull: false, runId: null, sessions: [], drafts: { kami: text },
      }));
    }, text);
    await openKami(page);
    await waitForChat(page);
    const field = page.getByTestId("composer");
    await expect(field).toHaveValue(text);
    await page.getByTestId("send").click();
    await expect.poll(() => attempts).toEqual([text]);
    await expect(field).toHaveValue("");
    if (next) await field.fill(next);
    loading = false;
    await page.reload();
    await waitForChat(page);
    await expect(field).toHaveValue([text, next].filter(Boolean).join("\n"));
    expect(attempts).toEqual([text]);
    expect(await delivered()).toEqual([]);
  });
}

test("a failed first local chat read keeps held text for a fresh tab", async ({ page, context }) => {
  const prior = {
    v: 1, at: 1, bot: "kami", view: "chat", session: null, panelOpen: false, panelTab: "runs", runsFull: false, runId: null,
    sessions: [], drafts: { kami: "보류한 글\n작성 중" },
  };
  await page.addInitScript(prior => {
    sessionStorage.setItem("__kept", "1");
    sessionStorage.setItem("omher.heldQueue", JSON.stringify({ kami: [{ text: "보류한 글", wire: "보류한 글", tsMs: 1 }] }));
    localStorage.setItem("omher.resume", JSON.stringify(prior));
  }, prior);
  await page.routeWebSocket(url => url.port === mockPort, socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const q = JSON.parse(String(raw));
      if (q.op === "chat.open" && q.bot === "kami") {
        socket.send(JSON.stringify({ id: q.id, ok: false, error: { code: "busy", message: "offline" } }));
      } else server.send(raw);
    });
  });
  await openKami(page);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume") || "{}").at)).toBeGreaterThan(1);
  await expect(page.getByTestId("composer")).toHaveValue("작성 중");
  const closed = page.waitForEvent("close");
  await page.close({ runBeforeUnload: true });
  await closed;
  const fresh = await context.newPage();
  await fresh.goto("/");
  await waitForChat(fresh);
  await expect(fresh.getByTestId("composer")).toHaveValue(prior.drafts.kami);
  expect(await delivered()).toEqual([]);
});

test("closing the tab before startup finishes preserves only the edits and the unconfirmed send", async ({ page, context }) => {
  const prior = {
    v: 1, at: 1, bot: "kami", view: "chat", session: null, panelOpen: false, panelTab: "runs", runsFull: false, runId: null,
    sessions: [], drafts: { friren: "그대로 둘 문장" },
  };
  await page.addInitScript(prior => {
    sessionStorage.setItem("__kept", "1");
    localStorage.setItem("omher.resume", JSON.stringify(prior));
  }, prior);
  const attempts: string[] = [];
  await page.routeWebSocket(url => url.port === mockPort, socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const q = JSON.parse(String(raw));
      if (q.op === "chat.send") attempts.push(q.text);
      else if (q.op !== "models.options") server.send(raw);
    });
  });
  await openKami(page);
  await waitForChat(page);
  const text = "두 번 쓴 문장";
  const field = page.getByTestId("composer");
  await field.fill(text);
  await page.getByTestId("send").click();
  await expect.poll(() => attempts).toEqual([text]);
  await expect(field).toHaveValue("");
  await field.fill(text);
  const closed = page.waitForEvent("close");
  await page.close({ runBeforeUnload: true });
  await closed;
  const fresh = await context.newPage();
  await fresh.goto("/");
  await waitForChat(fresh);
  await expect(fresh.getByTestId("composer")).toHaveValue(text + "\n" + text);
  await fresh.getByTestId("menu").click();
  await fresh.getByTestId("bot-friren").click();
  await expect(fresh.getByTestId("composer")).toHaveValue(prior.drafts.friren);
  expect(attempts).toEqual([text]);
  expect(await delivered()).toEqual([]);
});
