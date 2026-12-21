import { expect, test, type Page } from "@playwright/test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { mock } from "./mock-call";
import { delay, disconnect, installGate, reconnect, release } from "./queue-helpers";
import { motionDone } from "./motion";

test.use({
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  storageState: { cookies: [], origins: [] }, locale: "ko-KR",
});
test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await installGate(page);
});

const greeting = "첫 연결 확인 731에 731로 답해 줘";
const submits = async () => (await mock<{ submits: { bot: string; session?: string; text: string }[] }>("mock.submits")).submits;
const panel = (page: Page) => page.getByTestId("first-reply");
const shot = async (page: Page, name: string) => {
  if (!process.env.OMHER_SHOTS) return;
  await motionDone(page);
  await page.screenshot({ path: `${process.env.OMHER_SHOTS}/reply-${name}.png`, animations: "disabled", caret: "hide" });
};

async function home(page: Page, theme = "light", language = "ko") {
  await page.addInitScript(({ theme, language }) => {
    localStorage.setItem("omher.lang", language);
    localStorage.setItem("omher.theme", theme);
    Object.assign(window, { __OMHER_RELAY__: "ws://127.0.0.1:1/relay", __omherMockAgents: ["claude", "codex"] });
  }, { theme, language });
  await page.goto("/");
  await expect(page.getByTestId("phone-open")).toBeVisible();
}

async function draft(page: Page, theme = "light", language = "ko") {
  await home(page, theme, language);
  await page.getByTestId("first-greeting").click();
  await expect(panel(page)).toHaveAttribute("data-state", "draft");
  await panel(page).locator("select").selectOption("default");
  await expect(page.getByTestId("first-cost")).toBeVisible();
  expect(await submits()).toEqual([]);
}

async function manual(page: Page) {
  await mock("mock.manual", { bot: "default" });
  await draft(page);
  await page.getByTestId("first-send").click();
  await expect(panel(page)).toHaveAttribute("data-state", "checking");
  const rows = await submits();
  expect(rows).toEqual([expect.objectContaining({ bot: "default", session: expect.any(String), text: greeting })]);
  return rows[0].session!;
}

function answer(session: string, bot = "default", outcome = "done") {
  return mock("mock.emit", { events: [
    { event: "message", bot, session, id: "answer-731", text: "731" },
    { event: "turn.end", bot, session, outcome },
  ] });
}

test("an editable greeting needs a separate send, and cannot edit the selected bot's main chat", async ({ page }) => {
  const existing = await mock("chat.open", { bot: "omh-tui" });
  await draft(page);
  const input = panel(page).locator("textarea");
  await expect(input).toHaveValue(greeting);
  await expect(page.getByTestId("first-cost")).toContainText("비용");
  await input.fill("  ");
  await expect(page.getByTestId("first-send")).toBeDisabled();
  await input.fill("다른 인사");
  await input.press("Enter");
  await page.getByTestId("first-close").click();
  expect(await submits()).toEqual([]);
  await page.getByTestId("first-greeting").click();
  await panel(page).locator("select").selectOption("omh-tui");
  await input.fill("다시 쓴 인사");
  await delay(page, "chat.send");
  await page.getByTestId("first-send").dblclick();
  await page.waitForFunction(() => !!window.queueGate.release);
  await expect(panel(page)).toHaveAttribute("data-state", "sending");
  await release(page);
  await expect(panel(page)).toHaveAttribute("data-state", "received");
  await expect(panel(page).locator("blockquote")).toContainText("다시 쓴 인사");
  expect(await submits()).toEqual([expect.objectContaining({ bot: "omh-tui", text: "다시 쓴 인사", session: expect.any(String) })]);
  expect(await mock("chat.open", { bot: "omh-tui" })).toEqual(existing);
});

test("first bot opens the real creation dialog without sending", async ({ page }) => {
  await mock("mock.noBots");
  await home(page);
  await page.getByTestId("first-add").click();
  await expect(page.getByTestId("addbot")).toBeVisible();
  expect(await submits()).toEqual([]);
});

test("a missing account directs the person to the PC without creating a chat", async ({ page }) => {
  await mock("mock.ready", { bot: "default", ok: false });
  await draft(page);
  const before = await mock("thread.list", { bot: "default" });
  await page.getByTestId("first-send").click();
  await expect(panel(page)).toHaveAttribute("data-state", "account");
  await expect(panel(page)).toContainText("PC");
  expect(await submits()).toEqual([]);
  expect(await mock("thread.list", { bot: "default" })).toEqual(before);
});

test("close while preparing a new thread prevents the send even after the read returns", async ({ page }) => {
  await draft(page);
  await delay(page, "thread.open");
  await page.getByTestId("first-send").click();
  await page.waitForFunction(() => !!window.queueGate.release);
  await page.getByTestId("first-close").click();
  await release(page);
  await page.getByTestId("first-greeting").click();
  await expect(page.getByTestId("first-send")).toBeEnabled();
  await page.getByTestId("phone-open").click();
  await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
  expect(await submits()).toEqual([]);
});

test("wrong bot, wrong chat, receipt and late answer after closing never count", async ({ page }) => {
  const session = await manual(page);
  await answer(session, "other");
  await answer("old");
  await expect(panel(page)).toHaveAttribute("data-state", "checking");
  await page.getByTestId("first-close").click();
  await page.getByTestId("first-greeting").click();
  await answer(session);
  await expect(panel(page)).toHaveAttribute("data-state", "draft");
  await page.getByTestId("phone-open").click();
  await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("home")).toBeVisible();
  await expect(page.getByTestId("first-greeting")).toHaveCount(0);
  expect(await submits()).toHaveLength(1);
});

test("an error after a message is not a successful reply", async ({ page }) => {
  const session = await manual(page);
  await answer(session, "default", "error");
  await expect(panel(page)).toHaveAttribute("data-state", "unknown");
  await answer(session);
  await expect(page.getByTestId("first-next")).toHaveCount(0);
  expect(await submits()).toHaveLength(1);
});

for (const mode of ["delay", "lose"] as const) {
  test(`closing before receipt: ${mode}`, async ({ page }) => {
    await draft(page);
    await delay(page, "chat.send", mode);
    await page.getByTestId("first-send").click();
    if (mode === "delay") await page.waitForFunction(() => !!window.queueGate.release);
    else await expect(panel(page)).toHaveAttribute("data-state", "unknown");
    expect(await submits()).toHaveLength(1);
    await page.getByTestId("first-close").click();
    if (mode === "delay") await release(page);
    await page.getByTestId("first-greeting").click();
    await expect(page.getByTestId("first-interruption")).toHaveAttribute("data-reason", "review");
    await expect(page.getByTestId("first-send")).toHaveCount(0);
    await page.getByTestId("first-new").click();
    await expect(page.getByTestId("first-send")).toBeEnabled();
    expect(await submits()).toHaveLength(1);
  });
}

test("a dropped receipt is uncertain and is never replayed", async ({ page }) => {
  await draft(page);
  await delay(page, "chat.send", "lose");
  await page.getByTestId("first-send").click();
  await expect(panel(page)).toHaveAttribute("data-state", "unknown");
  await disconnect(page);
  await expect(page.getByTestId("phone-state")).toHaveAttribute("data-state", /connecting|unreachable/);
  await reconnect(page);
  await expect(page.getByTestId("first-greeting")).toBeVisible();
  await expect(page.getByTestId("first-next")).toHaveCount(0);
  expect(await submits()).toHaveLength(1);
});

test("the icon still opens normally and a later visit does not restore an unsent greeting", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await draft(page);
  await expect(page.getByTestId("phone-add-home")).toHaveCount(0);
  await panel(page).locator("textarea").fill("보내지 않을 인사");
  await page.getByTestId("phone-open").click();
  await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("home")).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId("first-greeting")).toHaveCount(0);
  expect(await submits()).toEqual([]);
});

for (const [language, theme, width] of [
  ["ko", "light", 320], ["en", "dark", 320], ["ja", "light", 390], ["zh", "dark", 390],
] as const) {
  test(`large text with ${language} in ${theme} at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await draft(page, theme, language);
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await page.addStyleTag({ content: ".window.narrow .ps .fr, .window.narrow .ps .fr * { font-size: 24px !important; }" });
    await panel(page).scrollIntoViewIfNeeded();
    const check = async () => {
      expect(await panel(page).evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      for (const control of await panel(page).locator("button, select, textarea, summary").all()) {
        expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
    };
    await check();
    await shot(page, `${language}-${theme}-draft`);
    await page.getByTestId("first-send").click();
    await expect(panel(page)).toHaveAttribute("data-state", "received");
    await panel(page).locator("summary").click();
    await check();
    await shot(page, `${language}-${theme}-help`);
    await page.getByTestId("first-next").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("first-next")).toBeInViewport();
    await shot(page, `${language}-${theme}-next`);
  });
}

interface TerminalMock {
  __omherSessionCalls: { op: string; id: number; cwd?: string; data?: string }[];
  __omherMockOut(pty: number, text: string): void;
}

test("one mock 731, a new practice terminal and exactly one 732 after reconnect", async ({ page }, info) => {
  test.setTimeout(60_000);
  const session = await manual(page);
  await answer(session);
  await expect(panel(page).locator("blockquote")).toHaveText("731");
  await expect(panel(page).locator("blockquote")).toHaveCount(1);
  await expect(panel(page)).toContainText("휴대폰에서만");
  await shot(page, "731");
  await panel(page).locator("summary").click();
  await expect(panel(page)).toContainText("로그인");
  await expect(panel(page)).toContainText("잠들면");
  await panel(page).locator("summary").click();
  await page.getByTestId("first-next").click();
  await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
  await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "true");
  const cwd = info.outputPath("practice");
  mkdirSync(cwd);
  await page.evaluate(path => { Object.assign(window, { __omherPickFolder: path }); }, cwd);
  await page.getByTestId("session-folder").click();
  await page.getByTestId("session-choose").click();
  await expect(page.getByTestId("session-folder")).toHaveAttribute("title", cwd);
  await page.getByTestId("session-agent-claude").click();
  await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".xterm-rows").first()).toContainText("(mock)");
  const calls = () => page.evaluate(() => (window as unknown as TerminalMock).__omherSessionCalls);
  const starts = (await calls()).filter(c => c.op === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0].cwd).toBe(cwd);
  const pty = starts[0].id;
  const writes = async () => (await calls()).filter(c => c.op === "write" && c.id === pty).map(c => c.data).join("");
  const show = (text: string) => page.evaluate(({ id, text }) =>
    (window as unknown as TerminalMock).__omherMockOut(id, text), { id: pty, text });
  const idle = "\x1b[2J\x1b[H\x1b[?2004h────────────────────────\r\n❯ \r\n\r\n\r\n\r\n\r\n────────────────────────\x1b[2;3H";
  await show(idle);
  await page.getByTestId("session-terminal-toggle").click();
  await expect(page.getByTestId("term-chat")).toBeVisible();
  const first = "완료 전에 기다려 줘";
  const follow = "결과 파일에 732를 한 번만 추가해 줘";
  async function instruct(text: string, count: number) {
    await page.getByTestId("composer").fill(text);
    await page.getByTestId("send").click();
    await expect.poll(writes).toContain(text);
    await show(idle.replace("❯ ", `❯ ${text}`).replace("[2;3H", `[2;${3 + text.length}H`));
    await expect.poll(async () => (await writes()).split("\r").length - 1).toBe(count);
    await show(idle);
    await expect(page.getByTestId("composer")).toHaveValue("");
  }
  await instruct(first, 1);
  await page.evaluate(id => {
    Object.assign(window, { __omherMockAgentFacts: { [id]: { tail: { turn: "open", changedAt: -1 } } } });
  }, pty);
  await expect(page.getByTestId("stop")).toBeVisible();
  await instruct(follow, 2);

  // Only this disposable result file stands in for the agent. Consume actual
  // submitted writes, including any duplicates, not the composer's draft.
  const result = info.outputPath("practice", "result.txt");
  let processed = 0;
  async function applyWrites() {
    const commands = (await writes()).split("\r").slice(0, -1);
    for (const command of commands.slice(processed)) {
      if (command.includes(follow)) appendFileSync(result, "732\n");
    }
    processed = commands.length;
  }
  await applyWrites();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await disconnect(page);
  await page.waitForFunction(() => window.queueGate.sockets.every(s => s.readyState === WebSocket.CLOSED));
  await reconnect(page);
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await page.waitForFunction(() => window.queueGate.sockets.some(s => s.readyState === WebSocket.OPEN));
  await expect(page.getByTestId("term-chat")).toBeVisible();
  await expect(page.getByTestId("composer")).toHaveValue("");
  await applyWrites();
  expect(readFileSync(result, "utf8")).toBe("732\n");
  expect((await writes()).split(follow)).toHaveLength(2);
  expect((await writes()).split(first)).toHaveLength(2);
  expect(await submits()).toHaveLength(1);
});
