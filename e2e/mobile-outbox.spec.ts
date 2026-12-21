import { expect, test, type Page } from "@playwright/test";
import { clipWrites, openApp, mock } from "./term-find-helpers";
import { delay, delivered, disconnect, installGate, offline, reconnect, release } from "./queue-helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function select(page: Page, id: string) {
  await page.getByTestId("menu").click();
  await page.getByTestId(id).click();
}

async function start(page: Page) {
  await installGate(page);
  await openApp(page);
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await expect(page.getByTestId("composer")).toBeEnabled();
  await page.waitForFunction(async () => (await import("/src/state/store.ts")).getStore().getState().chats.kami?.loaded);
}

test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await start(page);
});

async function clearElsewhere() {
  const { session_id, clear_version } = await mock<{ session_id: string; clear_version: string }>("chat.open", { bot: "kami" });
  await mock("chat.clear", { bot: "kami", expected_session_id: session_id, expected_clear_version: clear_version });
}

test("clearing the same Bot Chat elsewhere keeps earlier offline text for copy only", async ({ page }) => {
  await offline(page, "before clear");
  await clearElsewhere();
  await reconnect(page);
  await page.waitForFunction(async () => {
    const s = (await import("/src/state/store.ts")).getStore().getState();
    return s.conn === "open" && s.chats.kami?.loaded && !s.chats.kami.stale;
  });
  const copy = page.getByTestId("bot-outbox-copy");
  await expect.poll(async () => (await delivered()).length || await copy.count()).toBe(1);
  expect(await delivered()).toEqual([]);
  await copy.click();
  await expect.poll(() => clipWrites(page)).toContain("before clear");
  await page.getByTestId("bot-outbox-discard").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  await offline(page, "after clear");
  await reconnect(page);
  await expect.poll(delivered).toEqual([["kami", "after clear"]]);
});

test("a saved item from before history tracking is never submitted by guessing its destination", async ({ page }) => {
  await page.evaluate(async () => {
    const { enqueueOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    await enqueueOutbox(makeItem({ kind: "bot", target: "kami", host: "local", session: "main-kami",
      text: "unbound", wire: "unbound", reply: null }));
  });
  await expect(page.getByTestId("bot-outbox-copy")).toBeVisible();
  expect(await delivered()).toEqual([]);
  await page.getByTestId("bot-outbox-discard").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
});

const addFile = (page: Page, name: string) => page.getByTestId("composer").evaluate((el, name) => {
  const data = new DataTransfer();
  data.items.add(new File(["example"], name, { type: "text/plain" }));
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
}, name);

// Hold the outgoing frame, before the bridge can accept it. delay() holds a reply instead.
async function holdRequest(page: Page, op: string) {
  await page.evaluate(op => {
    const socket = window.queueGate.sockets.find(s => s.readyState === WebSocket.OPEN)!;
    const send = socket.send.bind(socket);
    socket.send = data => {
      if (typeof data !== "string" || JSON.parse(data).op !== op) return send(data);
      socket.send = send;
      window.queueGate.release = () => send(data);
    };
  }, op);
}

for (const kind of ["text", "upload", "uploaded message", "steer", "deferred upload", "edited upload", "refreshed text"] as const) {
  test(`a same-session clear refuses an earlier online ${kind} and preserves the text`, async ({ page }) => {
    const running = kind === "steer" || kind === "deferred upload";
    const file = kind.includes("upload");
    const newTurn = kind === "steer" || kind === "refreshed text";
    const box = page.getByTestId("composer");
    const submit = page.getByTestId("send");
    if (running || newTurn) await mock("mock.manual", { bot: "kami" });
    if (running) {
      await mock("chat.send", { bot: "kami", text: "previous turn" });
      await expect(page.getByTestId("stop")).toBeVisible();
    }
    await holdRequest(page, kind === "steer" ? "chat.steer" : kind.endsWith("upload") ? "chat.attach" : "chat.send");
    await box.fill("from the previous chat");
    if (file) await addFile(page, "earlier.txt");
    await submit.click();
    if (kind === "deferred upload") {
      await expect(box).toHaveValue("");
      await mock("mock.endTurn", { bot: "kami", outcome: "done" });
    }
    await page.waitForFunction(() => !!window.queueGate.release);
    if (kind === "edited upload") await box.fill("my next draft");
    if (kind === "steer") await mock("mock.endTurn", { bot: "kami", outcome: "done" });
    await clearElsewhere();
    if (newTurn) {
      await mock("chat.send", { bot: "kami", text: "new turn" });
      await expect(page.getByTestId("stop")).toBeVisible();
    }
    if (kind === "edited upload" || kind === "refreshed text")
      await page.evaluate(async () => (await import("/src/state/store.ts")).getStore().actions.refreshMain("kami"));
    await release(page);
    const row = page.getByTestId("bubble-user").filter({ hasText: "from the previous chat" });
    const error = row.locator(".msg-err");
    const expected = running ? [["kami", "previous turn"]] : [];
    if (newTurn) expected.push(["kami", "new turn"]);
    await expect.poll(async () => (await delivered()).length > expected.length || await error.isVisible()).toBe(true);
    expect(await delivered()).toEqual(expected);
    await expect(error).toBeVisible();
    if (kind === "edited upload") await expect(box).toHaveValue("my next draft");
    if (file) await expect(row).toContainText("earlier.txt");
    if (newTurn) await mock("mock.endTurn", { bot: "kami", outcome: "done" });
    await page.evaluate(async () => (await import("/src/state/store.ts")).getStore().actions.refreshMain("kami"));
    await expect(error).toBeVisible();
    await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
    expect(await delivered()).toEqual(expected);
    const { calls } = await mock<{ calls: { op: string; params: { text?: string } }[] }>("mock.calls");
    const attempts = calls.filter(c => c.op === "chat.send" && c.params.text?.includes("from the previous chat"));
    expect(attempts).toHaveLength(kind.endsWith("text") || kind === "uploaded message" ? 1 : 0);
  });
}

async function fresh(page: Page, mode: "delay" | "reject" | "empty" | "lose") {
  await offline(page, "first", "second");
  await select(page, "nav-home");
  await delay(page, "chat.send", mode);
  await reconnect(page);
  await page.waitForFunction(async () => {
    const s = (await import("/src/state/store.ts")).getStore().getState();
    return s.conn === "open" && s.chats.kami?.loaded && !s.chats.kami.stale;
  });
  await select(page, "bot-kami");
  if (mode === "delay") await page.waitForFunction(() => !!window.queueGate.release);
}

test("discard during a delayed acceptance removes the next send", async ({ page }) => {
  await fresh(page, "delay");
  await page.getByTestId("bot-outbox-discard").last().click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(1);
  await release(page);
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([["kami", "first"]]);
});

test("switching targets pauses the FIFO until the original main chat returns", async ({ page }) => {
  await fresh(page, "delay");
  await select(page, "bot-friren");
  await release(page);
  await expect(page.locator('[data-pane="friren"]')).toBeVisible();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([["kami", "first"]]);
  await select(page, "bot-kami");
  await expect.poll(delivered).toEqual([["kami", "first"], ["kami", "second"]]);
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
});

for (const mode of ["reject", "empty", "lose"] as const) {
  test(mode + " stops the FIFO and never restores a duplicate draft", async ({ page }) => {
    await fresh(page, mode);
    await expect(page.getByTestId("bot-outbox-retry")).toBeVisible();
    await page.getByTestId("composer").fill("third");
    await page.getByTestId("send").click();
    await expect(page.getByTestId("bot-outbox-item")).toHaveCount(3);
    await page.reload();
    if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
    await expect(page.getByTestId("bot-outbox-retry")).toBeVisible();
    await expect(page.getByTestId("composer")).toHaveValue("");
    expect(await delivered()).toEqual(mode === "reject" ? [] : [["kami", "first"]]);
    if (mode === "reject") {
      page.on("dialog", dialog => dialog.accept());
      await page.getByTestId("bot-outbox-retry").click();
      await expect.poll(delivered, { timeout: 12000 }).toEqual([["kami", "first"], ["kami", "second"], ["kami", "third"]]);
    }
  });
}

test("another tab opening during acceptance cannot resend", async ({ page, context }) => {
  await offline(page, "one");
  await delay(page, "chat.send");
  await reconnect(page);
  await page.waitForFunction(() => !!window.queueGate.release);
  const other = await context.newPage();
  await start(other);
  await expect(other.getByTestId("bot-outbox-item")).toHaveCount(1);
  await release(page);
  await expect(other.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([["kami", "one"]]);
});

test("offline enqueue captures the reply and consumes only its chip", async ({ page }) => {
  await page.getByTestId("places").click();
  await page.locator('[data-testid="where-row"][data-session="slack-og-dev-502"] button.ew-ss').click();
  await page.getByTestId("where-reply").click();
  if (await page.getByTestId("panel-close-head").isVisible()) await page.getByTestId("panel-close-head").click();
  await expect(page.getByTestId("reply-chip")).toBeVisible();
  await offline(page, "reply");
  await expect(page.getByTestId("reply-chip")).toHaveCount(0);
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await expect.poll(delivered).toEqual([["kami",
    'reply\n\n[omher] Reply target: slack:C0123ABCD:1794186944.520669 (thread "#og-dev"). Post there only if ' +
    'the user asked; use your own messaging tool or `hermes send --to slack:C0123ABCD:1794186944.520669`.',
  ]]);
  const { calls } = await mock<{ calls: { op: string; params: unknown }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.send").map(c => c.params)).toEqual([
    { bot: "kami", expected_session_id: "main-kami", expected_history_id: expect.stringMatching(/^[a-f0-9-]{36}$/), queued: true, text: "reply", reply_to: "slack-og-dev-502" },
  ]);
});

test("an unreadable outbox does not claim zero queued or offer to resend a draft", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const queued = page.getByTestId("bot-offline-outbox");
  const box = page.getByTestId("composer");
  await box.fill("not submitted");
  await page.evaluate(() => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function(key) {
      if (key === "omher.offline.outbox.v1") throw new DOMException("denied", "SecurityError");
      return get.call(this, key);
    };
    window.addEventListener("restore-queue", () => { Storage.prototype.getItem = get; }, { once: true });
    window.dispatchEvent(new Event("pageshow"));
  });
  await expect(queued.getByRole("alert")).toBeVisible();
  await expect(queued).not.toContainText("(0)");
  const check = queued.getByRole("button", { name: "Check again" });
  await expect(check).toBeVisible();
  await expect(queued.getByTestId("bot-outbox-retry")).toHaveCount(0);
  expect((await check.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.evaluate(() => window.dispatchEvent(new Event("restore-queue")));
  await check.tap();
  await expect(queued).toHaveCount(0);
  await expect(box).toHaveValue("not submitted");
  expect(await delivered()).toEqual([]);
});

test("offline storage denial keeps the typed message", async ({ page }) => {
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "omher.offline.outbox.v1") throw new DOMException("full", "QuotaExceededError");
      return set.call(this, key, value);
    };
    IDBObjectStore.prototype.add = IDBObjectStore.prototype.put = () => { throw new DOMException("full", "QuotaExceededError"); };
  });
  await page.getByTestId("composer").fill("keep this");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(page.getByTestId("composer")).toHaveValue("keep this");
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
});

test("an older attachment ACK cannot erase a new draft and chip", async ({ page }) => {
  const box = page.getByTestId("composer");
  await delay(page, "chat.attach");
  await box.fill("earlier");
  await addFile(page, "earlier.txt");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  await box.fill("newer");
  await addFile(page, "newer.txt");
  await expect(page.getByTestId("attach-chip")).toHaveCount(2);
  await release(page);
  await expect.poll(delivered).toEqual([["kami", expect.stringContaining("earlier.txt")]]);
  await expect(page.getByTestId("attach-chip").filter({ hasText: "earlier.txt" })).toHaveCount(0);
  await expect(box).toHaveValue("newer");
  await expect(page.getByTestId("attach-chip")).toContainText("newer.txt");
});

test("failed cleanup after acceptance cannot replay on reload", async ({ page }) => {
  await offline(page, "once");
  await delay(page, "chat.send");
  await reconnect(page);
  await page.waitForFunction(() => !!window.queueGate.release);
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "omher.offline.outbox.v1") throw new DOMException("full", "QuotaExceededError");
      return set.call(this, key, value);
    };
    IDBObjectStore.prototype.delete = IDBObjectStore.prototype.put = () => { throw new DOMException("full", "QuotaExceededError"); };
  });
  await release(page);
  await expect(page.getByTestId("bot-outbox-cleanup")).toBeVisible();
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await expect(page.getByTestId("bot-outbox-retry")).toBeVisible();
  expect(await delivered()).toEqual([["kami", "once"]]);
});

test("old items without a reply or delivery record need review", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("omher.offline.outbox.v1", JSON.stringify([
    { kind: "bot", id: "v1", target: "kami", text: "legacy", createdAt: 1 },
  ])));
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await expect(page.getByTestId("bot-outbox-item")).toContainText("legacy");
  await page.getByTestId("bot-outbox-copy").click();
  expect(await clipWrites(page)).toEqual(["legacy"]);
  await page.getByTestId("bot-outbox-discard").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([]);
});

test("a private old entry shows masked, copies its original and discard clears the old key", async ({ page }) => {
  const secret = ["token", "synthetic"].join("=");
  const oldKey = () => page.evaluate(() => localStorage.getItem("omher.offline.outbox.v1"));
  await page.evaluate(secret => localStorage.setItem("omher.offline.outbox.v1", JSON.stringify([
    { kind: "bot", id: "safe", target: "kami", text: "legacy", createdAt: 1 },
    { kind: "bot", id: "private", target: "kami", text: secret, createdAt: 2 },
  ])), secret);
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  const items = page.getByTestId("bot-outbox-item");
  await expect(items).toHaveCount(2);
  await expect(items.last()).not.toContainText("synthetic");
  expect(JSON.parse(await oldKey() ?? "[]").map((v: { id: string }) => v.id)).toEqual(["private"]);
  await page.getByTestId("bot-outbox-copy").last().click();
  await expect.poll(() => clipWrites(page)).toEqual([secret]);
  await page.getByTestId("bot-outbox-discard").last().click();
  await expect(items).toHaveCount(1);
  await expect.poll(oldKey).toBeNull();
  expect(await delivered()).toEqual([]);
});

test("full outbox refuses a new draft without displacing another target", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("omher.offline.outbox.v1", JSON.stringify(
    Array.from({ length: 100 }, (_, i) => ({ kind: "term", id: "t" + i, target: "s1", text: "old-" + i, createdAt: i })),
  )));
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  await page.getByTestId("composer").fill("101st");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(page.getByTestId("composer")).toHaveValue("101st");
  const rows = await page.evaluate(async () => (await import("/src/chat/offlineOutbox.ts")).listOutbox());
  expect(rows.map((x: { text: string }) => x.text)).toEqual(Array.from({ length: 100 }, (_, i) => "old-" + i));
});

test("changing conversations during upload keeps the next file with its own draft", async ({ page }) => {
  const box = page.getByTestId("composer");
  await delay(page, "chat.attach");
  await box.fill("earlier");
  await addFile(page, "earlier.txt");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  await box.fill("draft two");
  await addFile(page, "next.txt");
  await expect(page.getByTestId("attach-chip")).toHaveCount(2);
  await select(page, "bot-friren");
  await expect(page.getByTestId("attach-chip")).toHaveCount(0);
  await release(page);
  await expect.poll(delivered).toEqual([["kami", expect.stringContaining("earlier.txt")]]);
  await select(page, "bot-kami");
  await expect(box).toHaveValue("draft two");
  await expect(page.getByTestId("attach-chip")).toHaveCount(1);
  await expect(page.getByTestId("attach-chip")).toContainText("next.txt");
});

test("a missing reply context stops the queue with its original text", async ({ page }) => {
  await page.evaluate(async () => {
    const store = (await import("/src/state/store.ts")).getStore();
    store.actions.setReplyTo({ session_id: "missing", source: "channel", kind: "thread", place: "gone" }, "kami");
  });
  await offline(page, "reply to gone", "later");
  await reconnect(page);
  await expect(page.getByTestId("bot-outbox-retry")).toBeEnabled();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(2);
  await expect(page.getByTestId("bot-outbox-item").first()).toContainText("gone");
  expect(await delivered()).toEqual([]);
});

test("a previous main chat never drains into a replacement with the same name", async ({ page }) => {
  await page.evaluate(async () => {
    const { enqueueOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    await enqueueOutbox(makeItem({ kind: "bot", target: "kami", host: "local", session: "prior",
      text: "older message", wire: "older message", reply: null }));
  });
  await expect(page.getByTestId("bot-outbox-copy")).toBeVisible();
  await page.getByTestId("composer").fill("later");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(2);
  expect(await delivered()).toEqual([]);
});

test("ordinary online sends leave the composer ready before a slow ACK", async ({ page }) => {
  await delay(page, "chat.send");
  const box = page.getByTestId("composer");
  await box.fill("ordinary");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  await expect(box).toHaveValue("");
  await box.fill("after");
  await expect(page.getByTestId("send")).toBeEnabled();
  await release(page);
  await expect.poll(delivered).toEqual([["kami", "ordinary"]]);
  await expect(box).toHaveValue("after");
});


test("refusing a thread after another edit preserves both drafts", async ({ page }) => {
  await mock("mock.threadCreate", { line: "synthetic refusal" });
  await delay(page, "thread.create");
  const box = page.getByTestId("composer");
  await box.fill("./thread original task");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  await box.fill("later task");
  await release(page);
  await expect(box).toHaveValue("./thread original task\nlater task");
  expect(await delivered()).toEqual([]);
});

test("a bridge checking only the session ID cannot resume a saved send", async ({ page }) => {
  await offline(page, "previous destination");
  await page.evaluate(() => { window.queueGate.sessionOnly = true; });
  await reconnect(page);
  await page.waitForFunction(async () => {
    const s = (await import("/src/state/store.ts")).getStore().getState();
    const chat = s.chats.kami;
    return s.conn === "open" && chat?.loaded && !chat.stale && !!chat.guardedSend && !chat.guardedSend.historyId;
  });
  await expect(page.getByTestId("bot-outbox-copy")).toBeVisible();
  expect(await delivered()).toEqual([]);
});

test("a bridge without target verification never receives an unattended send", async ({ page }) => {
  await offline(page, "withhold");
  await page.evaluate(() => { window.queueGate.oldBridge = true; });
  await reconnect(page);
  await page.waitForFunction(async () => {
    const s = (await import("/src/state/store.ts")).getStore().getState();
    return s.conn === "open" && s.chats.kami?.loaded && !s.chats.kami.stale;
  });
  await expect(page.getByTestId("bot-outbox-copy")).toBeVisible();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(1);
  expect(await delivered()).toEqual([]);
});

test("two rapid taps and one separately typed identical message make two submissions", async ({ page }) => {
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  const box = page.getByTestId("composer");
  await box.fill("same");
  await page.getByTestId("send").evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
  await expect(box).toHaveValue("");
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(1);
  await box.fill("same");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(2);
  await reconnect(page);
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0, { timeout: 12000 });
  expect(await delivered()).toEqual([["kami", "same"], ["kami", "same"]]);
});

test("a server pause holds later sends until the interrupted turn is resolved", async ({ page }) => {
  await offline(page, "accepted but waiting", "later");
  await select(page, "nav-home");
  await reconnect(page);
  await page.waitForFunction(async () => {
    const s = (await import("/src/state/store.ts")).getStore().getState();
    return s.conn === "open" && s.chats.kami?.loaded && !s.chats.kami.stale;
  });
  // If the return read sees lostTurn first, the outbox correctly sends nothing.
  // Stop the actual frame after admission but before the server receives it.
  await holdRequest(page, "chat.send");
  await select(page, "bot-kami");
  await page.waitForFunction(() => !!window.queueGate.release);
  await mock("mock.lostTurn", { bot: "kami", text: "interrupted" });
  await release(page);
  await expect.poll(delivered).toEqual([["kami", "accepted but waiting"]]);
  await page.evaluate(async path => (await import(path)).getStore().actions.refreshMain("kami"), "/src/state/store.ts");
  const releaseTurn = page.getByTestId("lost-turn-discard");
  await expect(releaseTurn).toBeVisible();
  expect(await delivered()).toEqual([["kami", "accepted but waiting"]]);
  await expect(page.getByTestId("bot-outbox-discard").first()).toBeDisabled();
  await releaseTurn.click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0, { timeout: 12000 });
  expect(await delivered()).toEqual([["kami", "accepted but waiting"], ["kami", "later"]]);
});

test("a pause in a replaced conversation can be cleared without resubmitting it", async ({ page }) => {
  await page.evaluate(async () => {
    const { enqueueOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    const item = makeItem({ kind: "bot", target: "kami", host: "local", session: "prior",
      text: "accepted elsewhere", wire: "accepted elsewhere", reply: null });
    await enqueueOutbox({ ...item, phase: "paused", attempt: 1 });
  });
  await expect(page.getByTestId("bot-outbox-copy")).toBeVisible();
  const discard = page.getByTestId("bot-outbox-discard");
  await expect(discard).toBeEnabled();
  await discard.click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([]);
});

test("a private entry in an old terminal queue does not stop a different bot", async ({ page }) => {
  const neverStored = await page.evaluate(async () => {
    const raw = JSON.stringify([{ id: "original", session_id: "s1", text: ["token", "synthetic"].join("="), created_at: 1 }]);
    const old = "omher.term.queue.local.v1";
    localStorage.setItem(old, raw);
    const { listOutbox } = await import("/src/chat/offlineOutbox.ts");
    const rows = await listOutbox();
    return rows.some(it => it.kind === "legacy") && !JSON.stringify(rows).includes("synthetic") &&
      localStorage.getItem(old) === raw;
  });
  expect(neverStored).toBe(true);
  await page.getByTestId("composer").fill("ordinary message");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["kami", "ordinary message"]]);
});

test("a paused receipt can be checked again after its first read fails, without resending", async ({ page }) => {
  await page.evaluate(async () => {
    const { getStore } = await import("/src/state/store.ts");
    const actions = getStore().actions;
    const original = actions.refreshMain;
    actions.refreshMain = async (target: string) => {
      actions.refreshMain = original;
      throw new Error("read interrupted");
    };
    const { enqueueOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    const historyId = getStore().getState().chats.kami.guardedSend?.historyId;
    const item = makeItem({ kind: "bot", target: "kami", host: "local", session: "main-kami", historyId,
      text: "waiting for receipt", wire: "waiting for receipt", reply: null });
    await enqueueOutbox({ ...item, phase: "paused", attempt: 1 });
  });
  const warning = page.getByTestId("bot-offline-outbox").getByRole("alert");
  await expect(warning).toContainText("read interrupted");
  await warning.getByRole("button").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([]);
});

test("discarding a masked old entry while another tab imports clears the discarded secret without losing an unimported entry", async ({ page, context }) => {
  const firstSecret = ["token", "first"].join("=");
  const laterSecret = ["token", "later"].join("=");
  const p1 = { kind: "bot", id: "p1", target: "kami", text: firstSecret, createdAt: 1 };
  const s2 = { kind: "bot", id: "s2", target: "kami", text: "imported by other tab", createdAt: 2 };
  const u3 = { kind: "bot", id: "u3", target: "kami", text: laterSecret, createdAt: 3 };
  await page.evaluate(row => localStorage.setItem("omher.offline.outbox.v1", JSON.stringify([row])), p1);
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(1);

  const other = await context.newPage();
  await start(other);
  await select(other, "nav-home");

  await page.evaluate(rows => {
    localStorage.setItem("omher.offline.outbox.v1", JSON.stringify(rows));
    const open = indexedDB.open.bind(indexedDB);
    let paused = false;
    indexedDB.open = ((name: string, version?: number) => {
      if (paused || name !== "omher.outbox") return open(name, version);
      paused = true;
      (window as unknown as { __discardWaiting: boolean }).__discardWaiting = true;
      const proxy: Record<string, unknown> = {};
      window.addEventListener("resume-discard-open", () => {
        indexedDB.open = open;
        const real = open(name, version);
        real.onblocked = () => (proxy.onblocked as (() => void) | undefined)?.();
        real.onerror = () => (proxy.onerror as (() => void) | undefined)?.();
        real.onupgradeneeded = () => {
          proxy.result = real.result;
          (proxy.onupgradeneeded as (() => void) | undefined)?.();
        };
        real.onsuccess = () => {
          proxy.result = real.result;
          (proxy.onsuccess as (() => void) | undefined)?.();
        };
      }, { once: true });
      return proxy as unknown as IDBOpenDBRequest;
    }) as typeof indexedDB.open;
  }, [p1, s2]);

  await page.getByTestId("bot-outbox-discard").click();
  await page.waitForFunction(() => (window as unknown as { __discardWaiting?: boolean }).__discardWaiting === true);
  await other.evaluate(async () => (await import("/src/chat/offlineOutbox.ts")).listOutbox());
  await other.evaluate(rows => localStorage.setItem("omher.offline.outbox.v1", JSON.stringify(rows)), [p1, u3]);
  await page.evaluate(() => window.dispatchEvent(new Event("resume-discard-open")));
  await expect(page.getByTestId("bot-outbox-item")).toContainText("imported by other tab");

  const remainingIds = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("omher.offline.outbox.v1") ?? "[]").map((v: { id: string }) => v.id));
  expect(remainingIds).toEqual(["u3"]);

  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  const items = page.getByTestId("bot-outbox-item");
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText("imported by other tab");
  await expect(items.last()).not.toContainText("later");
  await page.getByTestId("bot-outbox-copy").last().click();
  await expect.poll(() => clipWrites(page)).toEqual([laterSecret]);
  await page.getByTestId("bot-outbox-discard").last().click();
  await expect(items).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("omher.offline.outbox.v1"))).toBeNull();
  await other.close();
});

test("an old queue with over 100 entries imports every entry without loss while blocking new offline writes", async ({ page }) => {
  const secret = ["token", "synthetic"].join("=");
  await page.evaluate(secret => localStorage.setItem("omher.term.queue.local.v1", JSON.stringify(
    Array.from({ length: 105 }, (_, i) => ({
      session_id: "s1",
      id: "t" + i,
      text: i === 104 ? secret : "old-" + i,
      created_at: i,
    })),
  )), secret);
  await page.reload();
  if (!await page.getByTestId("composer").isVisible()) await select(page, "bot-kami");
  const summary = await page.evaluate(async () => {
    const rows = await (await import("/src/chat/offlineOutbox.ts")).listOutbox();
    const kept = JSON.parse(localStorage.getItem("omher.term.queue.local.v1") ?? "[]");
    return {
      count: rows.length,
      hasSecret: JSON.stringify(rows).includes("synthetic"),
      keptIds: kept.map((v: { id: string }) => v.id),
    };
  });
  expect(summary).toEqual({ count: 105, hasSecret: false, keptIds: ["t104"] });
  await page.getByTestId("composer").fill("online still works");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["kami", "online still works"]]);
  await disconnect(page);
  await page.getByTestId("composer").fill("106th offline");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(page.getByTestId("composer")).toHaveValue("106th offline");
});

test("a malformed old queue shows the storage error without deleting the raw value and recovers once fixed", async ({ page }) => {
  const queued = page.getByTestId("bot-offline-outbox");
  for (const raw of ['{"not":"an array"}', JSON.stringify([{ kind: "bot", id: "bad", target: "kami", text: "   ", createdAt: 1 }])]) {
    await page.evaluate(value => {
      localStorage.setItem("omher.offline.outbox.v1", value);
      window.dispatchEvent(new Event("pageshow"));
    }, raw);
    await expect(queued.getByRole("alert")).toContainText("Check browser storage");
    expect(await page.evaluate(() => localStorage.getItem("omher.offline.outbox.v1"))).toBe(raw);
  }
  await page.evaluate(() => localStorage.removeItem("omher.offline.outbox.v1"));
  await queued.getByRole("button", { name: "Check again" }).click();
  await expect(queued).toHaveCount(0);
  await page.getByTestId("composer").fill("recovered");
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([["kami", "recovered"]]);
});

test("ordinary online sends proceed without a storage warning when outbox storage cannot open", async ({ page, context }) => {
  const errors: string[] = [];
  page.on("pageerror", err => errors.push(err.message));

  const fresh = await context.newPage();
  fresh.on("pageerror", err => errors.push(err.message));
  await fresh.addInitScript(() => {
    IDBFactory.prototype.open = function() {
      throw new DOMException("denied", "SecurityError");
    };
  });
  await start(fresh);
  await expect(fresh.getByTestId("bot-offline-outbox")).toHaveCount(0);
  await fresh.close();

  const breakOpen = () => page.evaluate(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function() {
      throw new DOMException("denied", "SecurityError");
    };
    window.addEventListener("restore-idb", () => { IDBFactory.prototype.open = open; }, { once: true });
  });
  await breakOpen();
  const box = page.getByTestId("composer");
  await box.fill("online despite broken storage");
  await page.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await expect.poll(delivered).toEqual([["kami", "online despite broken storage"]]);
  await expect(page.getByTestId("bot-offline-outbox")).toHaveCount(0);
  await expect(page.getByTestId("attach-error")).toHaveCount(0);

  await page.evaluate(() => {
    window.dispatchEvent(new Event("restore-idb"));
    window.dispatchEvent(new Event("pageshow"));
  });
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await delivered()).toEqual([["kami", "online despite broken storage"]]);
  expect(errors).toEqual([]);
});

test("storage failure in an unread tab or a truncated legacy key refuses to overtake queued rows", async ({ page, context }) => {
  const errors: string[] = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.evaluate(async () => {
    const { enqueueOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    await enqueueOutbox(makeItem({ kind: "bot", target: "kami", host: "local", session: "prior",
      text: "earlier queued", wire: "earlier queued", reply: null }));
  });
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(1);

  const unread = await context.newPage();
  unread.on("pageerror", err => errors.push(err.message));
  await unread.addInitScript(() => {
    IDBFactory.prototype.open = function() {
      throw new DOMException("denied", "SecurityError");
    };
  });
  await start(unread);
  const unreadBox = unread.getByTestId("composer");
  await unreadBox.fill("must not overtake unread tab");
  await unread.getByTestId("send").click();
  await expect(unread.getByTestId("attach-error")).toBeVisible();
  await expect(unreadBox).toHaveValue("must not overtake unread tab");
  expect(await delivered()).toEqual([]);
  await unread.close();

  await page.getByTestId("bot-outbox-discard").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);

  await page.evaluate(() => {
    localStorage.setItem("omher.offline.outbox.v1", '[{"id":"v1","kind":"bot","target":"kami"');
    IDBFactory.prototype.open = function() {
      throw new DOMException("denied", "SecurityError");
    };
  });
  const box = page.getByTestId("composer");
  await box.fill("must not overtake truncated v1");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(box).toHaveValue("must not overtake truncated v1");
  expect(await delivered()).toEqual([]);
  expect(errors).toEqual([]);
});

test("ordinary online sends work without Web Locks while refusing busy, offline, or queued sends", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.evaluate(() => {
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
  });
  const box = page.getByTestId("composer");
  await delay(page, "chat.send");
  await box.fill("online without web locks");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  await expect(box).toHaveValue("");

  await box.fill("second while first pending");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(box).toHaveValue("second while first pending");
  await release(page);
  await expect.poll(delivered).toEqual([["kami", "online without web locks"]]);
  await expect.poll(() => page.evaluate(async () => {
    const { getStore, mustHold } = await import("/src/state/store.ts");
    return !mustHold(getStore().getState(), "kami");
  }), { timeout: 8000 }).toBe(true);
  await page.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await expect.poll(delivered).toEqual([["kami", "online without web locks"], ["kami", "second while first pending"]]);

  await disconnect(page);
  await box.fill("offline without locks");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(box).toHaveValue("offline without locks");
  await box.fill("");
  await reconnect(page);
  await expect.poll(() => page.evaluate(async () => {
    const { getStore, mustHold } = await import("/src/state/store.ts");
    const s = getStore().getState();
    return s.conn === "open" && !!s.chats.kami?.loaded && !s.chats.kami.stale && !mustHold(s, "kami");
  }), { timeout: 8000 }).toBe(true);

  await page.evaluate(async () => {
    const { enqueueOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    const session = (await import("/src/state/store.ts")).getStore().getState().chats.kami?.sessionId ?? "main-kami";
    await enqueueOutbox(makeItem({ kind: "bot", target: "kami", host: "local", session,
      text: "queued item", wire: "queued item", reply: null }));
  });
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(1);
  await expect(page.getByTestId("bot-outbox-copy")).toBeVisible();

  await box.fill("after queued");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(box).toHaveValue("after queued");
  expect(await delivered()).toEqual([["kami", "online without web locks"], ["kami", "second while first pending"]]);

  await page.getByTestId("bot-outbox-discard").click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  await page.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await expect.poll(delivered).toEqual([
    ["kami", "online without web locks"],
    ["kami", "second while first pending"],
    ["kami", "after queued"],
  ]);
  expect(errors).toEqual([]);
});

test("discarding one bot's unreadable queue leaves a bot named constructor intact", async ({ page }) => {
  const left = await page.evaluate(async () => {
    const { enqueueOutbox, listOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    for (const target of ["other", "constructor"]) {
      await enqueueOutbox(makeItem({ kind: "bot", target, session: "s", host: "local", text: "keep", wire: "keep", reply: null }));
    }
    localStorage.setItem("omher.outbox.cleared", JSON.stringify({ other: Date.now() }));
    return (await listOutbox()).map(it => it.target);
  });
  expect(left).toEqual(["constructor"]);
});

test("an unreadable queue marker scopes warnings per bot and clears only after confirmation", async ({ page, context }) => {
  const errors: string[] = [];
  const other = await context.newPage();
  other.on("pageerror", err => errors.push(err.message));
  await page.evaluate(() => localStorage.setItem("omher.outbox.bots", JSON.stringify(["friren"])));
  await other.addInitScript(() => {
    IDBFactory.prototype.open = function() {
      throw new DOMException("denied", "SecurityError");
    };
  });
  await start(other);
  await expect(other.getByTestId("bot-offline-outbox")).toHaveCount(0);
  const box = other.getByTestId("composer");
  await box.fill("kami unaffected by friren marker");
  await other.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await expect.poll(delivered).toEqual([["kami", "kami unaffected by friren marker"]]);
  await expect(other.getByTestId("bot-offline-outbox")).toHaveCount(0);

  await expect.poll(() => other.evaluate(async () => {
    const { getStore, mustHold } = await import("/src/state/store.ts");
    return !mustHold(getStore().getState(), "kami");
  }), { timeout: 8000 }).toBe(true);

  await other.evaluate(() => {
    localStorage.setItem("omher.outbox.bots", '["kami","friren"');
    window.dispatchEvent(new Event("pageshow"));
  });
  await expect(other.getByTestId("bot-offline-outbox").getByRole("alert")).toBeVisible();
  await expect(other.getByTestId("bot-outbox-discard")).toHaveCount(0);

  await other.evaluate(() => {
    localStorage.setItem("omher.outbox.bots", JSON.stringify(["kami", "friren"]));
    window.dispatchEvent(new Event("pageshow"));
  });
  await expect(other.getByTestId("bot-offline-outbox").getByRole("alert")).toBeVisible();
  await box.fill("after stale marker");
  await other.getByTestId("send").click();
  await expect(other.getByTestId("attach-error")).toBeVisible();
  await expect(box).toHaveValue("after stale marker");

  let acceptNext = false;
  other.on("dialog", dialog => acceptNext ? dialog.accept() : dialog.dismiss());
  await other.getByTestId("bot-outbox-discard").click();
  await expect(other.getByTestId("bot-offline-outbox")).toHaveCount(1);
  expect(await other.evaluate(() => localStorage.getItem("omher.outbox.bots"))).toBe(JSON.stringify(["kami", "friren"]));

  acceptNext = true;
  await other.getByTestId("bot-outbox-discard").click();
  await expect(other.getByTestId("bot-offline-outbox")).toHaveCount(0);
  expect(await other.evaluate(() => localStorage.getItem("omher.outbox.bots"))).toBe(JSON.stringify(["friren"]));

  await other.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await expect.poll(delivered).toEqual([
    ["kami", "kami unaffected by friren marker"],
    ["kami", "after stale marker"],
  ]);
  await other.close();
  expect(errors).toEqual([]);
});

test("marker write failures reject offline queueing without clearing the draft while direct sends, drain and discard still work", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    const removeItem = Storage.prototype.removeItem;
    (window as unknown as { blockStorage: boolean }).blockStorage = true;
    Storage.prototype.setItem = function(key: string, value: string) {
      if (this === localStorage && (window as unknown as { blockStorage: boolean }).blockStorage)
        throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
    Storage.prototype.removeItem = function(key: string) {
      if (this === localStorage && (window as unknown as { blockStorage: boolean }).blockStorage)
        throw new DOMException("full", "QuotaExceededError");
      return removeItem.call(this, key);
    };
  });

  const box = page.getByTestId("composer");
  await box.fill("direct send while storage full");
  await page.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await expect.poll(delivered).toEqual([["kami", "direct send while storage full"]]);
  await expect.poll(() => page.evaluate(async () => {
    const { getStore, mustHold } = await import("/src/state/store.ts");
    return !mustHold(getStore().getState(), "kami");
  }), { timeout: 8000 }).toBe(true);

  await disconnect(page);
  await box.fill("offline draft kept on marker failure");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toBeVisible();
  await expect(page.getByTestId("bot-offline-outbox").getByRole("alert")).toBeVisible();
  await expect(box).toHaveValue("offline draft kept on marker failure");
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("omher.outbox.bots"))).toBeNull();

  await page.evaluate(() => { (window as unknown as { blockStorage: boolean }).blockStorage = false; });
  await page.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await box.fill("queued second");
  await page.getByTestId("send").click();
  await expect(box).toHaveValue("");
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(2);

  await page.evaluate(() => { (window as unknown as { blockStorage: boolean }).blockStorage = true; });
  await page.getByTestId("bot-outbox-discard").last().click();
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(1);
  await reconnect(page);
  await expect.poll(delivered).toEqual([
    ["kami", "direct send while storage full"],
    ["kami", "offline draft kept on marker failure"],
  ]);
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a delayed outbox receipt places the question before the completed answer", async ({ page }) => {
  const question = "Which project is open on this machine?";
  const answer = "The open project is the library.";
  await mock("mock.answer", { bot: "kami", text: answer });
  await offline(page, question);
  await delay(page, "chat.send");
  await reconnect(page);
  await page.waitForFunction(() => !!window.queueGate.release);
  const bubble = page.getByTestId("bubble-user").filter({ hasText: question });
  const reply = page.getByTestId("bubble-bot").filter({ hasText: answer });
  await expect(reply).toBeVisible();
  await page.waitForFunction(async () => !(await import("/src/state/store.ts")).getStore().getState().chats.kami.turn);
  await expect(bubble).toHaveCount(0);
  await release(page);
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
  await expect(bubble).toHaveCount(1);
  await expect(bubble).toBeVisible();
  await expect(reply).toBeVisible();
  expect(await delivered()).toEqual([["kami", question]]);
  await expect(bubble.or(reply)).toContainText([question, answer]);
  await reply.scrollIntoViewIfNeeded();
  await expect(reply).toBeInViewport({ ratio: 1 });
  await expect(bubble).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath("receipt-order.png") });
});

test("offline file send refuses with file-queue guidance even when IndexedDB cannot open", async ({ page }) => {
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  await page.evaluate(() => {
    indexedDB.open = () => { throw new DOMException("blocked", "SecurityError"); };
  });
  const box = page.getByTestId("composer");
  await box.fill("caption with file");
  await addFile(page, "offline.txt");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toContainText(/Files can’t be queued|파일은 대기열/);
  await expect(page.getByTestId("bot-offline-outbox").getByRole("alert")).toHaveCount(0);
  await expect(box).toHaveValue("caption with file");
  await expect(page.getByTestId("attach-chip")).toContainText("offline.txt");
  expect(await delivered()).toEqual([]);
});

test("file send during a slow online direct text ACK warns sending and preserves attachment until ready", async ({ page }) => {
  await delay(page, "chat.send");
  const box = page.getByTestId("composer");
  await box.fill("first text");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  await expect(box).toHaveValue("");

  await box.fill("with file");
  await addFile(page, "race.txt");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("attach-error")).toContainText(/Sending queued messages|대기 메시지를 보내는 중/);
  await expect(box).toHaveValue("with file");
  await expect(page.getByTestId("attach-chip")).toContainText("race.txt");

  await release(page);
  await expect.poll(delivered).toEqual([["kami", "first text"]]);
  await page.getByTestId("send").click();
  await expect.poll(delivered).toEqual([
    ["kami", "first text"],
    ["kami", expect.stringContaining("race.txt")],
  ]);
});
