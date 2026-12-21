import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";

const bot = "kami:mini"; // The peer id is also a local profile. Its thread list must not prune our queue.
const thread = "fold:kami:mini:later";
const text = "이전 컴퓨터의 대기행";
const draft = "  작성 중\n다음 줄 🙂 ";
const drafts = { [bot]: text + "\n" + draft, [thread]: "thread row\nthread draft" };

async function beforeAttach(page: Page) {
  await mock("mock.reset");
  await page.addInitScript(({ bot, thread, text, drafts }) => {
    if (!localStorage.getItem("omher.resume")) {
      localStorage.setItem("omher.roster", JSON.stringify(["kami", bot]));
      localStorage.setItem("omher.mockPeers", JSON.stringify([{ id: "kami", label: "Mini", host: "replacement" }]));
      localStorage.setItem("omher.resume", JSON.stringify({ v: 1, at: 1, bot, drafts, sessions: [] }));
      for (const [k, d] of Object.entries(drafts)) localStorage.setItem("omher.resume.draft." + k, JSON.stringify(d));
      const target = JSON.stringify([bot, JSON.stringify(["kami", "original"]), "main", "main-" + bot]);
      sessionStorage.setItem("omher.heldQueue", JSON.stringify({
        [bot]: [{ text, wire: text, tsMs: 1, target }],
        [thread]: [{ text: "thread row", wire: "thread row", tsMs: 2 }],
      }));
    }
    // Let local startup finish, withhold only the attach request on its own socket.
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (typeof data === "string" && JSON.parse(data).op === "peers.attach") {
        window.addEventListener("attach-now", () => send.call(this, data), { once: true });
        return;
      }
      send.call(this, data);
    };
  }, { bot, thread, text, drafts });
  await page.goto("/");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).at)).toBeGreaterThan(1);
}

async function recovery(page: Page) {
  return page.evaluate(({ bot, thread }) => {
    const held = JSON.parse(sessionStorage.getItem("omher.heldQueue") || "{}");
    const edits = [bot, thread].map(k => JSON.parse(localStorage.getItem("omher.resume.draft." + k)!));
    return { held: [held[bot]?.[0].text, held[thread]?.[0].text], drafts: JSON.parse(localStorage.getItem("omher.resume")!).drafts, edits };
  }, { bot, thread });
}

test("a second reload before SSH attach keeps the complete recovery and never auto-sends to a replacement", async ({ page }) => {
  await beforeAttach(page);
  const expected = { held: [text, "thread row"], drafts, edits: Object.values(drafts) };
  expect(await recovery(page)).toEqual(expected);
  await page.reload();
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  expect(await recovery(page)).toEqual(expected);
  await page.evaluate(() => window.dispatchEvent(new Event("attach-now")));
  await page.getByTestId("bot-" + bot).click();
  await expect(page.getByTestId("composer")).toHaveValue(draft);
  await expect(page.getByTestId("bubble-user").filter({ hasText: text }).getByTestId("bubble-target-changed")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  expect(await recovery(page)).toEqual(expected);
  const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.send" || c.op === "chat.steer")).toEqual([]);
});

test("after a full restart the held text and the draft are together in the composer", async ({ page }) => {
  await beforeAttach(page);
  const next = await page.context().newPage();
  await page.close();
  await next.goto("/");
  await next.getByTestId("bot-" + bot).click();
  await expect(next.getByTestId("composer")).toHaveValue(drafts[bot]);
  expect(await next.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toBeNull();
  const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.send" || c.op === "chat.steer")).toEqual([]);
});

test("explicitly removing the waiting peer discards its pending rows and draft copies", async ({ page }) => {
  await beforeAttach(page);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+," : "Control+,");
  await page.getByTestId("settings-nav-general").click();
  const section = page.getByTestId("remote-machines");
  await section.getByTestId("remote-remove-kami").click();
  await section.getByTestId("remote-remove-yes-kami").click();
  await expect(section.getByTestId("remote-kami")).toHaveCount(0);
  await expect.poll(() => recovery(page)).toEqual({ held: [undefined, undefined], drafts: {}, edits: [null, null] });
  await page.reload();
  await expect(page.getByTestId("bot-kami")).toBeVisible();
  expect(await recovery(page)).toEqual({ held: [undefined, undefined], drafts: {}, edits: [null, null] });
});
