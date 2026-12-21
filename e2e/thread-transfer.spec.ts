import { expect, test, type Page } from "@playwright/test";
import { delay, delivered, installGate, release } from "./queue-helpers";
import { mock, openApp } from "./term-find-helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test.beforeEach(async () => mock("mock.reset"));

async function openThread(page: Page, thread: string, bot = "kami") {
  await page.evaluate(async ({ bot, thread }) => {
    const { getStore } = await import("/src/state/store.ts" as string);
    await getStore().actions.openThread(bot, thread);
  }, { bot, thread });
  await expect(page.getByTestId("thread-chat")).toHaveAttribute("data-thread", thread);
  await expect(page.getByTestId("composer")).toBeEnabled();
}

async function selectBot(page: Page, bot: string) {
  await page.getByTestId("menu").tap();
  await page.getByTestId(`bot-${bot}`).tap();
  await expect(page.locator(`[data-pane="${bot}"]`)).toBeVisible();
}

async function openDraft(page: Page, bot = "kami") {
  const { threads } = await mock<{ threads: string[] }>("mock.threads", {
    bot, threads: [{ title: "초안" }, { title: "다른 작업" }],
  });
  await openApp(page);
  await openThread(page, threads[0], bot);
  return threads;
}

async function addPreview(page: Page) {
  await page.getByTestId("attach-file-input").setInputFiles("e2e/fixtures/media/chart.png");
  const image = page.getByTestId("attach-chip").locator("img");
  await expect(image).toBeVisible();
  const url = await image.evaluate((img: HTMLImageElement) => img.src);
  return () => page.evaluate(url => fetch(url).then(r => r.ok, () => false), url);
}

test("the original thread alone keeps its unsent paste and file through navigation", async ({ page }) => {
  const [thread, sibling] = await openDraft(page);
  const box = page.getByTestId("composer");
  await box.fill("caption");
  const text = "붙여넣기\n".repeat(40);
  await box.evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  await page.getByTestId("attach-file-input").setInputFiles({
    name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes"),
  });
  const paste = page.getByTestId("long-paste-chip");
  const file = page.getByTestId("attach-chip");
  await expect(paste).toBeVisible();
  await expect(file).toHaveAttribute("data-name", "notes.txt");
  await selectBot(page, "friren");
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  await openThread(page, sibling);
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  await openThread(page, thread);
  await expect(box).toHaveValue("caption");
  await expect(paste).toBeVisible();
  await expect(file).toHaveAttribute("data-name", "notes.txt");
  expect(await delivered()).toEqual([]);
  await page.getByTestId("send").tap();
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  await expect(box).toHaveValue("");
  const { calls } = await mock<{ calls: { op: string; params: { bot: string; session: string; data_base64: string; text: string } }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.attach").map(({ params }) => [
    params.bot, params.session, Buffer.from(params.data_base64, "base64").toString(),
  ])).toEqual([["kami", thread, text], ["kami", thread, "notes"]]);
  expect(calls.filter(c => c.op === "chat.send").map(c => c.params)).toMatchObject([
    { bot: "kami", session: thread, text: "@file:.hermes/attachments/pasted-text.txt\n\n@file:.hermes/attachments/notes.txt\n\ncaption" },
  ]);
});

test("a hidden preview stays in this tab until its bot is removed", async ({ page, context }) => {
  const [thread] = await openDraft(page);
  const readable = await addPreview(page);
  await selectBot(page, "friren");
  expect(await readable()).toBe(true);
  const other = await context.newPage();
  await other.goto("/");
  await other.getByTestId("menu").tap();
  await other.getByTestId(`thread-row-${thread}`).getByTestId("thread-open").tap();
  await expect(other.getByTestId("thread-chat")).toHaveAttribute("data-thread", thread);
  await expect(other.getByTestId("composer")).toBeEnabled();
  await expect(other.getByTestId("attach-chips")).toHaveCount(0);
  await other.close();
  const selected = await addPreview(page);
  await mock("bots.delete", { bot: "kami", confirm: "kami" });
  await expect(page.getByTestId("bot-kami")).toHaveCount(0);
  expect(await readable()).toBe(false);
  expect(await selected()).toBe(true);
});

test("archiving then restoring a thread preserves the unsent draft even after clearing the main chat", async ({ page }) => {
  const [thread] = await openDraft(page);
  const readable = await addPreview(page);
  await page.getByTestId("composer").fill("보관된 초안");
  // A second viewer archives the thread, then restores it before the next listing.
  await mock("mock.emit", { events: [{ event: "thread.removed", bot: "kami", thread }] });
  await expect(page.getByTestId("thread-chat")).toHaveCount(0);
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  await page.evaluate(async () => {
    const { actions } = (await import("/src/state/store.ts" as string)).getStore();
    await actions.chatClear("kami");
    await actions.loadThreads("kami");
  });
  const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.clear")).toHaveLength(1);
  await openThread(page, thread);
  await expect(page.getByTestId("composer")).toHaveValue("보관된 초안");
  await expect(page.getByTestId("attach-chip")).toHaveAttribute("data-name", "chart.png");
  expect(await readable()).toBe(true);
  await page.getByTestId("attach-remove").tap();
  await expect(page.getByTestId("attach-chip")).toHaveCount(0);
  expect(await readable()).toBe(false);
  expect(await delivered()).toEqual([]);
});

test("a replacement and return in the same render leave a fresh, usable composer", async ({ page }) => {
  const [thread] = await openDraft(page);
  const old = await addPreview(page);
  await page.evaluate(async () => {
    const store = (await import("/src/state/store.ts" as string)).getStore();
    const bots = store.getState().bots;
    store.dispatch({ type: "bots", bots: bots.filter((b: { name: string }) => b.name !== "kami") });
    store.dispatch({ type: "bots", bots });
  });
  await expect(page.getByTestId("thread-chat")).toHaveAttribute("data-thread", thread);
  await expect(page.getByTestId("attach-chip")).toHaveCount(0);
  expect(await old()).toBe(false);
  const current = await addPreview(page);
  expect(await current()).toBe(true);
});

test("a late attachment reply after a change of computer cannot reclaim a thread's draft", async ({ page }) => {
  const bot = "mac:mini";
  const attach = (host: string) => mock("peers.attach", {
    peer: "mac", label: "Mac mini", host, url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
  });
  await attach("first.local");
  await installGate(page);
  const [thread] = await openDraft(page, bot);
  const old = await addPreview(page);
  await delay(page, "chat.attach");
  await page.getByTestId("send").tap();
  await page.waitForFunction(() => !!window.queueGate.release);
  await selectBot(page, "friren");
  for (const host of ["second.local", "first.local"]) {
    await attach(host);
    await page.waitForFunction(async ({ bot, host }) => {
      const state = (await import("/src/state/store.ts" as string)).getStore().getState();
      return state.bots.find((b: { name: string }) => b.name === bot)?.host.host === host;
    }, { bot, host });
  }
  await openThread(page, thread, bot);
  await expect(page.getByTestId("attach-chips")).toHaveCount(0);
  const current = await addPreview(page);
  await release(page);
  await expect.poll(old).toBe(false);
  expect(await current()).toBe(true);
  await expect(page.getByTestId("attach-chip")).toHaveCount(1);
  const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.send")).toHaveLength(0);
  expect(await delivered()).toEqual([]);
});
