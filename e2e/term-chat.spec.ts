// A Claude Code, Antigravity CLI or OmO TERMINALS row shown as a chat of its conversation (TermChat, SessionView's toggle), on the mock host
// and the mock bridge. The words are the conversation file read as a chat (`runs.node_session`, a ref and no bot); what
// is written goes to the row's own pty through the bot-prompt delivery (termDeliver.ts), or is refused with its reason
// above the box and the text kept; the toggle brings the terminal back; and the chat reads whole at a phone's width.
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { bridgeDrop } from "./bridge-drop";
import { broken } from "./narrow-check";
import { mock, openApp } from "./term-find-helpers";

// recordings of Claude Code 2.1.332 (term-deliver.spec.ts): its permission dialog, and the empty input box after a turn
const recorded = (name: string) =>
  readFileSync(new URL(`../src/sessions/term/fixtures/${name}`, import.meta.url))
    .toString("utf8")
    .replace(/\x1b\[c|\x1b\[>0q|\x1b\[\?u|\x1b\]7501;\?\x07|\x1b\[\?1004h/g, "");
const DIALOG = recorded("claude-bash-dialog.bin");
const IDLE = recorded("claude-bash-answered.bin");

type W = {
  __omherSessions: { startTerminal(agent: string, cwd?: string): string | null; ptyOf(id: string): number | null; getState(): { list: { id: string; agentSession?: string; termChat?: boolean; linkId?: string }[] } };
  __omherSessionCalls?: { op: string; id?: number; data?: string }[];
  __omherMockOut(id: number, d: string): boolean;
};
const term = (page: Page, id: string) => page.locator(`[data-testid="terminal"][data-session="${id}"]`);
const out = (page: Page, pty: number, d: string) => page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [pty, d] as const);
const writes = (page: Page, pty: number) =>
  page.evaluate((p) => ((window as unknown as W).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""), pty);

/** A Claude Code row with its mock banner drawn, in the folder the mock bridge's conversation is of. */
async function claudeRow(page: Page): Promise<{ id: string; pty: number }> {
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
  await expect(term(page, id).locator(".xterm-rows")).toContainText("(mock)");
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

test("a Claude Code terminal opens as its conversation, sends through the same pty, and comes back as the terminal", async ({ page }) => {
  await openApp(page);
  const a = await claudeRow(page);
  await out(page, a.pty, `\x1b[2J\x1b[H${IDLE}`);
  const toggle = page.getByTestId("session-terminal-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();

  // (a) the conversation's words are bubbles, the agent's tool call a step; the terminal is held out of sight
  const chat = page.getByTestId("term-chat");
  await expect(chat).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(chat.getByTestId("bubble-user").first()).toContainText("login page redirects");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Found it.");
  await expect(chat.getByTestId("agent-chat-steps")).toHaveCount(1);
  await expect(chat.getByTestId("bubble-from")).toHaveCount(0);
  await expect(term(page, a.id)).toBeHidden();
  const before = (await writes(page, a.pty)).length;

  // (b) a message goes to the row's own pty: the paste alone, then Enter once it shows; the box clears
  const box = chat.getByTestId("composer");
  await box.fill("run the tests");
  await box.press("Enter");
  await expect.poll(async () => (await writes(page, a.pty)).slice(before), { timeout: 8000 }).toEqual(["\x1b[200~run the tests\x1b[201~", "\r"]);
  await expect(box).toHaveValue("");

  // a dialog on screen: nothing is typed, the reason shows above the box, and the text stays
  await out(page, a.pty, `\x1b[2J\x1b[H${DIALOG}`);
  // the agent's dialog shows in the chat as the Needs-you card does
  await expect(chat.getByTestId("term-chat-ask")).toBeVisible();
  const sent = (await writes(page, a.pty)).length;
  await box.fill("and the linter");
  // (the work signal of the output just drawn may answer first: the same message, until the dialog is the reason)
  await expect
    .poll(async () => {
      await box.press("Enter");
      return chat.getByTestId("attach-error").textContent();
    })
    .toBe("Not sent: a dialog is on screen. Answer it first.");
  await expect(box).toHaveValue("and the linter");
  expect((await writes(page, a.pty)).length).toBe(sent);

  // the state survives: saved with the row
  await expect
    .poll(() => page.evaluate(() => (JSON.parse(localStorage.getItem("omher.resume") ?? "{}").sessions ?? []).some((s: { termChat?: boolean }) => s.termChat === true)))
    .toBe(true);

  // (c) the terminal again: the same program, its screen as it was left
  await out(page, a.pty, `\x1b[2J\x1b[H${IDLE}`);
  await toggle.click();
  await expect(page.getByTestId("term-chat")).toHaveCount(0);
  await expect(term(page, a.id)).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
});

// A phone's sockets drop all the time (the screen goes off, another app comes up): a read of the conversation that was
// out on the bridge's socket is lost with it ("bridge connection lost"). The socket comes back by itself, and the chat
// reads the conversation again from it: what the agent says after the drop shows, as on a socket that never dropped.
test("a Claude Code terminal's chat reads its conversation again after the bridge's socket drops mid-read", async ({ page }) => {
  const drop = await bridgeDrop(page);
  await mock("mock.legacyNodeReader");
  await openApp(page);
  const a = await claudeRow(page);
  const conv = await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, a.id);
  const ref = `claude:-home-you-code-web-app/${conv}`;
  const first = [{ type: "user", text: "ONE" }, { type: "assistant", text: "First answer." }];
  await mock("mock.ownConv", { ref, items: first });
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("First answer.");

  await drop.dropNext("runs.node_session");
  await expect.poll(drop.dropped).toBe(true);
  // the agent answers while the phone is away
  await mock("mock.ownConv", { ref, items: [...first, { type: "user", text: "TWO" }, { type: "assistant", text: "Second answer." }] });
  await expect(chat.getByTestId("bubble-user")).toHaveCount(2, { timeout: 15_000 });
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Second answer.");
  await expect(chat.getByTestId("agent-chat-error")).toHaveCount(0);
});

// `/clear` (or `/resume`) moves the Claude Code in a row's terminal to another conversation without leaving it: Claude
// Code's record of its running process names the new id, and the chat view follows it (an empty one until its first
// message is written, as the terminal is empty), not the conversation the row started with.
test("a Claude Code terminal that moves to another conversation shows that one as its chat", async ({ page }) => {
  test.setTimeout(60_000);
  const NEXT = "9b0c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3";
  await openApp(page);
  const a = await claudeRow(page);
  const first = await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, a.id);
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("bubble-user").first()).toContainText("login page redirects");

  // `/clear`: the CLI runs a conversation it has not written yet
  await mock("mock.ownConv", { ref: `claude:-home-you-code-web-app/${NEXT}`, items: [] });
  await page.evaluate(([p, c]) => void (((window as unknown as { __omherMockFgOwn?: Record<number, string> }).__omherMockFgOwn ??= {})[p as number] = c as string), [a.pty, NEXT] as const);
  await expect(chat.getByTestId("bubble-user")).toHaveCount(0, { timeout: 25_000 });
  // and that is the conversation a restart continues
  expect(await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, a.id)).toBe(NEXT);

  // its first message is written: the chat shows it
  await mock("mock.ownConv", {
    ref: `claude:-home-you-code-web-app/${NEXT}`,
    items: [
      { type: "user", text: "TWO" },
      { type: "assistant", text: "Second conversation." },
    ],
  });
  await expect(chat.getByTestId("bubble-user")).toHaveCount(1, { timeout: 10_000 });
  await expect(chat.getByTestId("bubble-user")).toContainText("TWO");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Second conversation.");
});

// OmO's `/new` moves the OmO in a row's terminal to another conversation (a UUIDv7 OmO makes) without leaving it: OmO's
// record of which process holds which conversation names the new id, and the chat view and a restart follow it.
test("an OmO terminal that moves to another conversation shows that one as its chat", async ({ page }) => {
  test.setTimeout(60_000);
  const NEXT = "01a23131-9ebf-728a-aae6-1bb9b363f7bc";
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("omo", "/home/you/code/web-app")))!;
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  await expect
    .poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, id), { timeout: 15_000 })
    .toMatch(/^[0-9a-f-]{36}$/);
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("bubble-user").first()).toContainText("nightly job");

  // `/new`: the CLI runs a conversation with nothing in it yet
  await mock("mock.ownConv", { ref: `omo:${NEXT}`, items: [] });
  await page.evaluate(([p, c]) => void (((window as unknown as { __omherMockFgOwn?: Record<number, string> }).__omherMockFgOwn ??= {})[p as number] = c as string), [pty, NEXT] as const);
  await expect(chat.getByTestId("bubble-user")).toHaveCount(0, { timeout: 25_000 });
  // and that is the conversation a restart continues
  expect(await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, id)).toBe(NEXT);

  // its first message is written: the chat shows it
  await mock("mock.ownConv", { ref: `omo:${NEXT}`, items: [{ type: "user", text: "TWO" }, { type: "assistant", text: "Second conversation." }] });
  await expect(chat.getByTestId("bubble-user")).toHaveCount(1, { timeout: 10_000 });
  await expect(chat.getByTestId("bubble-user")).toContainText("TWO");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Second conversation.");
});

test("at a phone's width the conversation, its dialog card and its box fit the screen", async ({ page }) => {
  await openApp(page);
  const a = await claudeRow(page);
  await expect(page.getByTestId("session-terminal-toggle")).toBeVisible();
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await out(page, a.pty, `\x1b[2J\x1b[H${DIALOG}`);
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Found it.");
  await expect(chat.getByTestId("term-chat-ask")).toBeVisible();
  // the window narrows to a phone's (the dialog was read at the wide size and stays what the agent asks)
  await page.setViewportSize({ width: 412, height: 915 });
  await expect(page.locator(".window.narrow")).toBeVisible();
  await expect(chat.getByTestId("term-chat-ask")).toBeVisible();
  // a refusal line above the box
  const box = chat.getByTestId("composer");
  await box.fill("a message that waits for the dialog above to be answered first");
  await expect
    .poll(async () => {
      await box.press("Enter");
      return chat.getByTestId("attach-error").textContent();
    })
    .toBe("Not sent: a dialog is on screen. Answer it first.");
  await page.waitForTimeout(500);
  expect(await broken(page)).toEqual([]);
  // a turn a tool wrote: one quiet line, opened to its text, which wraps inside the screen
  const injected = chat.locator('[data-testid="agent-chat-status"][data-code="injected"]');
  await expect(injected).toContainText("environment_context");
  await injected.locator("summary").click();
  await expect(injected.locator(".ac-injected-body")).toContainText("<current_date>2026-12-01</current_date>");
  expect(await broken(page)).toEqual([]);
  if (process.env.OMHER_SHOTS) await page.screenshot({ path: `${process.env.OMHER_SHOTS}/term-chat-412.png` });
});

// Antigravity CLI learns its conversation from the file its process holds open; OmO is given an id at the start. Both
// then open as the chat of that conversation (the bridge's `agy:` and `omo:` refs), at a phone's width too.
for (const [agent, label, conv] of [
  ["agy", "Antigravity", "8929053e-d7ab-4de1-a002-9c4a22cae38b"],
  ["omo", "OmO", ""],
] as const) {
  test(`a ${label} terminal opens as its conversation and fits a phone's width`, async ({ page }) => {
    await openApp(page);
    const id = (await page.evaluate((a) => (window as unknown as W).__omherSessions.startTerminal(a, "/home/you/code/web-app"), agent))!;
    await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
    const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
    const toggle = page.getByTestId("session-terminal-toggle");
    if (agent === "agy") {
      // no conversation known yet: no toggle; once its process opens the file, the toggle shows
      await expect(toggle).toHaveCount(0);
      await page.evaluate(([p, c]) => void (((window as unknown as { __omherMockAgyOwn?: Record<number, string> }).__omherMockAgyOwn ??= {})[p as number] = c as string), [pty, conv] as const);
      await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, id), { timeout: 20_000 }).toBe(conv);
    } else {
      await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, id), { timeout: 20_000 }).toMatch(/^[0-9a-f-]{36}$/);
    }
    await expect(toggle).toBeVisible();
    await toggle.click();
    const chat = page.getByTestId("term-chat");
    await expect(chat).toHaveAttribute("data-agent", agent);
    await expect(chat.getByTestId("bubble-user").first()).toContainText("nightly job");
    await expect(chat.getByTestId("agent-chat-answer")).toContainText("Found it.");
    await expect(chat.getByTestId("agent-chat-steps")).toHaveCount(1);
    await expect(chat.getByTestId("agent-chat")).toHaveAttribute("data-harness", agent === "agy" ? "antigravity" : "omo");
    await page.setViewportSize({ width: 412, height: 915 });
    await expect(page.locator(".window.narrow")).toBeVisible();
    await page.waitForTimeout(500);
    expect(await broken(page)).toEqual([]);
    await toggle.click();
    await expect(page.getByTestId("term-chat")).toHaveCount(0);
  });
}

// oh-my-hermes needs no conversation id: its terminal's own link id is the ref (`omh:<link>`), the bridge finds the Hermes
// session its TUI holds by it. The toggle is there from the start; the chat reads whole at a phone's width.
test("an oh-my-hermes terminal opens as its Hermes session and fits a phone's width", async ({ page }) => {
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("omh", "/home/you/code/web-app")))!;
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const toggle = page.getByTestId("session-terminal-toggle");
  await expect(toggle).toBeVisible();
  await toggle.click();
  const chat = page.getByTestId("term-chat");
  await expect(chat).toHaveAttribute("data-agent", "omh");
  await expect(chat.getByTestId("bubble-user").first()).toContainText("retry of a failed upload");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Found it.");
  await expect(chat.getByTestId("agent-chat-steps")).toHaveCount(1);
  await expect(chat.getByTestId("agent-chat")).toHaveAttribute("data-harness", "omh");
  await page.setViewportSize({ width: 412, height: 915 });
  await expect(page.locator(".window.narrow")).toBeVisible();
  await page.waitForTimeout(500);
  expect(await broken(page)).toEqual([]);
  await toggle.click();
  await expect(page.getByTestId("term-chat")).toHaveCount(0);
});

test("한국어 로케일 TermChat은 원시 PTY 덤프를 차단하고 구조화 진행 상태·접이식 작업 과정·답변만 표시한다", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
  await openApp(page);
  const a = await claudeRow(page);
  const conv = await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, a.id);
  const ref = `claude:-home-you-code-web-app/${conv}`;
  await mock("mock.ownConv", {
    ref,
    state: "running",
    items: [
      { type: "user", text: "빌드 상태를 확인해 줘" },
      { type: "step", tool: "Bash", input: JSON.stringify({ command: "pnpm build" }), result: "", ok: true, ts: Math.floor(Date.now() / 1000) },
    ],
  });

  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat).toBeVisible();

  // xterm 버퍼에 원시 TUI 기호, JSON 덤프, 프롬프트가 쏟아져도 채팅 영역에는 단 한 글자도 나타나지 않는다
  await out(
    page,
    a.pty,
    '\x1b[2J\x1b[H♆ OH-MY-HERMES v5.0.2\r\n│ ● terminal(hostname) │ └ {"output": "raw-pty-dump"}\r\n✳ Deliberating... (55s · esc to interrupt)\r\n❯ Ask Hermes anything ●\r\n',
  );
  await page.waitForTimeout(350);

  await expect(chat.getByTestId("term-live-activity")).toContainText("도구 실행 중 · 터미널 실행");
  await expect(chat).not.toContainText("OH-MY-HERMES");
  await expect(chat).not.toContainText("terminal(hostname)");
  await expect(chat).not.toContainText("raw-pty-dump");
  await expect(chat).not.toContainText("Deliberating");
  await expect(chat).not.toContainText("esc to interrupt");
  await expect(chat).not.toContainText("Ask Hermes anything");

  // 작업 과정은 기본적으로 접혀 있고 클릭하면 펼쳐지며, 구조화 assistant 답변이 말풍선으로 표시된다
  const stepsToggle = chat.getByTestId("agent-chat-steps-toggle");
  await expect(stepsToggle).toContainText("작업 과정 (1단계)");
  await expect(stepsToggle).toHaveAttribute("aria-expanded", "false");
  await expect(chat.getByTestId("activity-step")).toHaveCount(0);
  await stepsToggle.click();
  await expect(stepsToggle).toHaveAttribute("aria-expanded", "true");
  await expect(chat.getByTestId("activity-step")).toHaveCount(1);

  await mock("mock.ownConv", {
    ref,
    state: "done",
    items: [
      { type: "user", text: "빌드 상태를 확인해 줘" },
      { type: "step", tool: "Bash", input: JSON.stringify({ command: "pnpm build" }), result: '{"output":"build ok"}', ok: true, ts: Math.floor(Date.now() / 1000) },
      { type: "assistant", text: "빌드가 문제없이 통과했어요." },
    ],
  });
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("빌드가 문제없이 통과했어요.", { timeout: 10_000 });
});

test("omh 터미널은 통합 5탭 우측 패널·워크트리 diff·채팅 인라인 계획 카드와 헤더 라이브 배지를 연동한다", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
  await openApp(page);
  const cwd = "/home/you/code/web-app";
  const id = (await page.evaluate((c) => (window as unknown as W).__omherSessions.startTerminal("omh", c), cwd))!;
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.linkId, id)).toBeTruthy();
  const link = (await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.linkId, id))!;
  const nowS = Math.floor(Date.now() / 1000);

  await mock("mock.omhSession", {
    link,
    cwd,
    terminalRuns: [
      { id: "tr-1", command: "pytest -q", output: "12 passed", exit_code: 0, cwd, source: "local", ago: 30 },
    ],
    worktrees: [
      { path: cwd, branch: "feat/auth", head: "abcdef1", repo: "web-app", dirty: 1, ago: 10 },
    ],
    diffs: {
      [cwd]: {
        scope: "uncommitted",
        files: [{ path: "src/app.ts", add: 3, del: 1 }],
        patch: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,4 @@\n+console.log('live-plan');",
      },
    },
    runs: [
      {
        id: "dag:omh-s1/live-plan",
        kind: "dag",
        owner: { type: "session", id: "omh-s1" },
        title: "터미널 DAG 계획",
        goal: "터미널 우측 패널 통합",
        state: "running",
        started: nowS - 20,
        updated: nowS,
        nodes: [
          { id: "u1", label: "분석", deps: [], layer: 0, state: "done", started: nowS - 20, ended: nowS - 10, attempts: [{ n: 1, outcome: "accepted", started: nowS - 20, ended: nowS - 10 }] },
          { id: "u2", label: "구현", deps: ["u1"], layer: 1, state: "running", started: nowS - 9, attempts: [{ n: 1, outcome: "open", started: nowS - 9 }] },
        ],
      },
    ],
  });

  // 헤더 라이브 배지가 실시간으로 실행 중 노드 수(1)를 반영한다
  const panelBtn = page.getByTestId("panel-button");
  await expect(panelBtn).toHaveAttribute("data-working", "1", { timeout: 10_000 });
  await expect(page.getByTestId("panel-button-live")).toBeVisible();

  // TermChat으로 전환하면 상단 인라인 계획 카드가 나타나고, 클릭 시 우측 패널의 계획 탭이 열린다
  await page.getByTestId("session-terminal-toggle").click();
  const card = page.getByTestId("agent-chat-plan-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("터미널 DAG 계획");
  await expect(card).toContainText("1/2");
  await expect(page.getByTestId("agent-chat-open-plan")).toBeVisible();
  await expect(page.getByTestId("agent-chat-live-open-plan")).toHaveCount(0);
  await page.getByTestId("agent-chat-open-plan").click();

  const detailsPanel = page.getByTestId("details-panel");
  await expect(detailsPanel).toBeVisible();
  await expect(detailsPanel).toHaveAttribute("data-tab", "runs");
  await expect(page.getByTestId("run-graph-box")).toBeVisible();
  await expect(page.getByTestId("run-plan-title")).toHaveText("터미널 DAG 계획");

  // 통합 5탭 및 panel-max가 렌더링되며 schedule 탭은 제외된다
  for (const tab of ["details", "terminal", "worktrees", "diff", "runs"]) {
    await expect(page.getByTestId(`panel-tab-${tab}`)).toBeVisible();
  }
  await expect(page.getByTestId("panel-tab-schedule")).toHaveCount(0);
  await expect(page.getByTestId("panel-max")).toBeVisible();

  // 터미널 탭·워크트리 탭 확인 및 워크트리 행 클릭 시 diff 탭으로 전환되는지 검증한다
  await page.getByTestId("panel-tab-terminal").click();
  await expect(page.getByTestId("panel-terminal")).toContainText("pytest -q");
  await page.getByTestId("panel-tab-worktrees").click();
  await expect(page.getByTestId("panel-tree")).toContainText("feat/auth");
  await page.getByTestId("panel-tree").first().click();
  await expect(detailsPanel).toHaveAttribute("data-tab", "diff");
  await expect(page.getByTestId("panel-diff-patch")).toContainText("console.log('live-plan');");
});

test("a reconnect interrupted during resubscribe restores the latest conversation and keeps unsent input", async ({ page }) => {
  const drop = await bridgeDrop(page);
  await openApp(page);
  const a = await claudeRow(page);
  const id = await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find(s => s.id === i)?.agentSession, a.id);
  const ref = `claude:-home-you-code-web-app/${id}`;
  const first = [{ type: "user", text: "One" }, { type: "assistant", text: "First answer." }];
  await mock("mock.ownConv", { ref, items: first });
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("First answer.");
  const composer = chat.getByTestId("composer");
  await composer.fill("전송 전 메모");
  const count = (await writes(page, a.pty)).length;
  await drop.dropNext("runs.node_session_sub");
  await page.evaluate(() => (window as unknown as { __bridgeSockets: WebSocket[] }).__bridgeSockets.forEach(socket => socket.close()));
  await expect.poll(drop.dropped).toBe(true);
  await mock("mock.ownConv", { ref, items: [...first, { type: "user", text: "Two" }, { type: "assistant", text: "Latest reply." }] });
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Latest reply.", { timeout: 15_000 });
  await expect(chat.getByTestId("bubble-user")).toHaveCount(2);
  await expect(composer).toHaveValue("전송 전 메모");
  expect(await writes(page, a.pty)).toHaveLength(count);
});

test("a phone can draft before Antigravity creates a conversation and keeps it when the id arrives", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("agy", "/home/you/code/web-app")))!;
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  const before = await writes(page, pty);
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  const box = chat.getByTestId("composer");
  await box.fill("초안을 이어 씁니다");
  await expect(chat.getByTestId("bubble-user")).toHaveCount(0);
  await page.evaluate((p) => {
    (window as unknown as { __omherMockAgyOwn: Record<number, string> }).__omherMockAgyOwn = { [p]: "8929053e-d7ab-4de1-a002-9c4a22cae38b" };
  }, pty);
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Found it.", { timeout: 20_000 });
  await expect(box).toHaveValue("초안을 이어 씁니다");
  expect(await writes(page, pty)).toEqual(before);
});

test("unsent Korean text stays with its own conversation when a live phone terminal changes files", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const a = await claudeRow(page);
  const first = (await page.evaluate(i => (window as unknown as W).__omherSessions.getState().list.find(s => s.id === i)?.agentSession, a.id))!;
  const second = "86d3160b-9ba9-4c50-8553-0ca719d88040";
  const switchTo = (id: string) => page.evaluate(([pty, next]) => {
    (window as unknown as { __omherMockFgOwn: Record<number, string> }).__omherMockFgOwn = { [pty]: next };
  }, [a.pty, id] as const);
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  const box = chat.getByTestId("composer");
  await expect(chat.getByTestId("bubble-user").first()).toContainText("login page redirects");
  const before = await writes(page, a.pty);
  await box.fill("처음 요청의 초안");
  await chat.getByTestId("attach-file-input").setInputFiles({
    name: "first-only.txt", mimeType: "text/plain", buffer: Buffer.from("first"),
  });
  const chip = chat.getByTestId("attach-chip");
  await expect(chip).toContainText("first-only.txt");
  await mock("mock.ownConv", { ref: `claude:-home-you-code-web-app/${second}`, items: [{ type: "user", text: "Other project" }] });
  await switchTo(second);
  await expect(chat.getByTestId("bubble-user").first()).toHaveText("Other project", { timeout: 20_000 });
  await expect(box).toHaveValue("");
  await expect(chip).toHaveCount(0);
  await box.fill("두 번째 대화");
  await switchTo(first);
  await expect(chat.getByTestId("bubble-user").first()).toContainText("login page redirects", { timeout: 20_000 });
  await expect(box).toHaveValue("처음 요청의 초안");
  await expect(chip).toContainText("first-only.txt");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(box).toHaveValue("처음 요청의 초안");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(chip).toContainText("first-only.txt");
  expect(await writes(page, a.pty)).toEqual(before);
});

test("Earlier sessions opens a live row without typing its ID or offering another agent", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const a = await claudeRow(page);
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await chat.getByTestId("composer").fill("첫 세션의 미전송 초안");
  const other = await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("codex", "/home/you/code/web-app"));
  const b = await claudeRow(page);
  await page.getByTestId("session-terminal-toggle").click();
  const prior = await writes(page, b.pty);
  await chat.getByTestId("composer").fill("/res");
  await chat.getByTestId("command-option").first().click();
  await expect(chat.getByTestId("term-resume-picker")).toBeVisible();
  await expect(chat.getByTestId(`term-resume-opt-${other}`)).toHaveCount(0);
  await chat.getByTestId(`term-resume-opt-${a.id}`).click();
  await expect(chat.getByTestId("composer")).toHaveValue("첫 세션의 미전송 초안");
  expect(await writes(page, b.pty)).toEqual(prior);
});

test("quoting and editing in a phone terminal cannot change a peer bot's draft with the same short ID", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const { id, pty } = await claudeRow(page);
  const peer = `term:${id}`;
  await page.evaluate(async name => {
    const store = (await import("/src/state/store.ts" as string)).getStore();
    const bots = store.getState().bots;
    const host = { kind: "ssh", host: "term.example", peer: "term", label: "Term" };
    store.dispatch({ type: "bots", bots: [...bots, { ...bots[0], name, display_name: name, host, is_default: false }] });
    await store.actions.selectBot(name);
  }, peer);
  const composer = page.getByTestId("composer");
  await composer.fill("봇의 초안");
  await page.evaluate(async i => (await import("/src/state/store.ts" as string)).getStore().actions.openSession(i), id);
  await out(page, pty, "\r\nquote-only-here\r\n");
  await expect(term(page, id).locator(".xterm-rows")).toContainText("quote-only-here");
  const before = await writes(page, pty);
  await page.getByTestId("tkey-select").click();
  await page.getByTestId("term-select-quote").click();
  await page.getByTestId("term-select-close").click();
  await page.getByTestId("session-terminal-toggle").click();
  await expect(composer).toHaveValue(/quote-only-here/);
  await expect(composer).not.toHaveValue(/봇의 초안/);
  await composer.fill("터미널의 초안");
  await page.evaluate(async name => (await import("/src/state/store.ts" as string)).getStore().actions.selectBot(name), peer);
  await expect(composer).toHaveValue("봇의 초안");
  expect(await writes(page, pty)).toEqual(before);
});

test("a terminal draft survives Undo and is released when the close becomes final", async ({ page }) => {
  await openApp(page);
  const { id } = await claudeRow(page);
  const close = () => page.evaluate(async i => (await import("/src/sessions/sessions.ts" as string)).getSessions().close(i), id);
  const key = await page.evaluate(async i => {
    const row = (window as unknown as W).__omherSessions.getState().list.find(r => r.id === i);
    return (await import("/src/sessions/termConv.ts" as string)).termDraftKey(row);
  }, id);
  const read = () => page.evaluate(async k => (await import("/src/app/drafts.ts" as string)).getDraft(k), key);
  await page.getByTestId("session-terminal-toggle").click();
  const composer = page.getByTestId("term-chat").getByTestId("composer");
  await composer.fill("undo me");
  await expect.poll(read).toBe("undo me");
  await page.evaluate(async () => {
    const { attachDesignElement } = await import("/src/preview/attachedElements.ts" as string);
    attachDesignElement({ tag: "button", selector: "#terminal-only" });
  });
  const chip = page.getByTestId("term-chat").getByTestId("design-element-chip");
  await expect(chip).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => { (window as unknown as { __omherCloseGraceMs: number }).__omherCloseGraceMs = 10_000; });
  await close();
  await page.getByTestId("close-toast-undo").click();
  await expect(composer).toHaveValue("undo me");
  await expect(chip).toBeVisible();
  await close();
  await expect(page.getByTestId("close-toast-undo")).toBeVisible();
  expect(await read()).toBe("undo me");
  await page.clock.fastForward(10_000);
  await expect(page.getByTestId("close-toast-undo")).toHaveCount(0);
  expect(await read()).toBe("");
  expect(await page.evaluate(async key => {
    const { getDesignElements, getDesignFocusTick } = await import("/src/preview/attachedElements.ts" as string);
    return [getDesignElements(key).length, getDesignFocusTick(key)];
  }, key)).toEqual([0, 0]);
});

test("closing immediately during prompt recall does not recreate a released draft", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, { term: { undoClose: 0 } });
  const { id } = await claudeRow(page);
  await page.getByTestId("session-terminal-toggle").click();
  const composer = page.getByTestId("term-chat").getByTestId("composer");
  await composer.fill("unfinished");
  await page.getByTestId("composer-history").click();
  await expect(composer).toHaveValue(/login page redirects/);
  await page.evaluate(async i => (await import("/src/sessions/sessions.ts" as string)).getSessions().close(i), id);
  await expect(page.getByTestId("term-chat")).toHaveCount(0);
  const drafts = await page.evaluate(async () => Object.values((await import("/src/app/drafts.ts" as string)).allDrafts()));
  expect(drafts).not.toContain("unfinished");
});

test("when a CLI returns to the shell the old run releases its terminal draft", async ({ page }) => {
  await openApp(page);
  const { id } = await claudeRow(page);
  const drafts = () => page.evaluate(async () => Object.values((await import("/src/app/drafts.ts" as string)).allDrafts()));
  await page.getByTestId("session-terminal-toggle").click();
  await page.getByTestId("term-chat").getByTestId("composer").fill("old run");
  await expect.poll(drafts).toContain("old run");
  await page.getByTestId("session-terminal-toggle").click();
  const input = term(page, id).locator(".xterm-helper-textarea");
  await input.focus();
  await page.keyboard.type("/exit");
  await page.keyboard.press("Enter");
  await expect(term(page, id).locator(".xterm-rows")).toContainText("login shell in");
  expect(await drafts()).not.toContain("old run");
});

test("a terminal plan fills only its own unsent draft and replaces only the proposed line", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("omher.lang", "en"));
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("omh", "/home/you/code/web-app")))!;
  const row = () => page.evaluate(i => (window as unknown as W).__omherSessions.getState().list.find(s => s.id === i), id);
  await expect.poll(async () => (await row())?.linkId).toBeTruthy();
  const link = (await row())!.linkId;
  const pty = (await page.evaluate(i => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  const peer = `term:${id}`;
  await page.evaluate(async name => (await import("/src/app/drafts.ts" as string)).setDraft(name, "peer note"), peer);
  const now = Math.floor(Date.now() / 1000);
  await mock("mock.omhSession", { link, runs: [{
    id: "dag:term-one/draft-only", kind: "dag", owner: { type: "session", id: "term-one" },
    title: "Test draft", state: "running", started: now, updated: now,
    nodes: [{ id: "task", label: "Task", deps: [], layer: 0, state: "waiting", attempts: [] }],
  }] });
  await page.getByTestId("session-terminal-toggle").click();
  const composer = page.getByTestId("term-chat").getByTestId("composer");
  await composer.fill("  my note");
  const count = (await writes(page, pty)).length;
  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-runs").click();
  await page.getByTestId("run-plan-start").click();
  await expect(composer).toHaveValue("  my note\nStart run `draft-only` now");
  await page.getByTestId("run-plan-edit").click();
  await expect(composer).toHaveValue("  my note\nEdit the plan of run `draft-only`: ");
  expect(await page.evaluate(async name => (await import("/src/app/drafts.ts" as string)).getDraft(name), peer)).toBe("peer note");
  expect((await writes(page, pty)).length).toBe(count);
});

test("repeating a command waits for the new user turn and its answer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const a = await claudeRow(page);
  const conv = await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, a.id);
  const ref = `claude:-home-you-code-web-app/${conv}`;
  const request = { type: "user", text: "/model opus" };
  const old = [request, { type: "assistant", text: "Old response" }];
  await mock("mock.ownConv", { ref, items: old });
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Old response");
  // Delivery succeeds here. The conversation reader receives the old transcript again before the new echo.
  await page.evaluate(async () => {
    const share = (await import("/src/sessions/termShare.ts")).getTermShare();
    share.send = async () => ({ phase: "done", outcome: "typed" });
  });
  await chat.getByTestId("term-model-chip").click();
  await chat.getByTestId("term-model-opt-opus").click();
  const outcome = chat.getByTestId("term-command-outcome");
  await expect(outcome).toHaveAttribute("data-outcome", "accepted");
  await expect(chat.getByTestId("bubble-user")).toHaveCount(2);
  await mock("mock.ownConv", { ref, items: [...old, { type: "assistant", text: "Old response extended" }] });
  await expect(chat).toContainText("Old response extended");
  await expect(outcome).toHaveAttribute("data-outcome", "accepted");
  await mock("mock.ownConv", { ref, items: [...old, request, { type: "assistant", text: "New response" }] });
  await expect(chat).toContainText("New response");
  await expect(chat.getByTestId("bubble-user")).toHaveCount(2);
  await expect(outcome).toHaveAttribute("data-outcome", "result-observed");
});

test("a reply already visible when delivery resolves counts once", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const a = await claudeRow(page);
  const conv = await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find((s) => s.id === i)?.agentSession, a.id);
  const ref = `claude:-home-you-code-web-app/${conv}`;
  const old = [{ type: "user", text: "Earlier" }, { type: "assistant", text: "Ready" }];
  await mock("mock.ownConv", { ref, items: old });
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("Ready");
  await page.evaluate(async () => {
    const share = (await import("/src/sessions/termShare.ts")).getTermShare();
    share.send = () => new Promise(resolve => {
      (window as any).__finishDelivery = () => resolve({ phase: "done", outcome: "typed" });
    });
  });
  await chat.getByTestId("term-model-chip").click();
  await chat.getByTestId("term-model-opt-opus").click();
  await page.waitForFunction(() => !!(window as any).__finishDelivery);
  await mock("mock.ownConv", { ref, items: [...old, { type: "user", text: "/model opus" }, { type: "assistant", text: "Done already" }] });
  await expect(chat).toContainText("Done already");
  await page.evaluate(() => (window as any).__finishDelivery());
  await expect(chat.getByTestId("term-command-outcome")).toHaveAttribute("data-outcome", "result-observed");
  await expect(chat.getByTestId("bubble-user")).toHaveCount(2);
});

test("phone search keeps the current match when later turns arrive, jumping once per action", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const a = await claudeRow(page);
  const id = await page.evaluate((i) => (window as unknown as W).__omherSessions.getState().list.find(s => s.id === i)?.agentSession, a.id);
  const ref = `claude:-home-you-code-web-app/${id}`;
  const items = [{ type: "user", text: "which path?" }, { type: "assistant", text: "second path" }];
  await mock("mock.ownConv", { ref, items });
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("second path");
  await chat.getByTestId("chat-search-toggle").click();
  await page.evaluate(() => {
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) {
      if (this.hasAttribute("data-turn-idx") && typeof options === "object" && options.block === "center") {
        document.body.dataset.jumps = (document.body.dataset.jumps ?? "") + this.getAttribute("data-turn-idx");
      }
      return original.call(this, options);
    };
  });
  const count = chat.getByTestId("chat-search-count");
  await chat.getByTestId("chat-search-input").fill("path");
  await expect(count).toContainText("1/2");
  await chat.getByTestId("chat-search-next").click();
  await expect(count).toContainText("2/2");
  await mock("mock.ownConv", { ref, items: [...items, { type: "user", text: "one more" }, { type: "assistant", text: "third path" }] });
  await expect(chat.getByTestId("agent-chat-answer")).toContainText("third path");
  await expect(count).toContainText("2/3");
  await expect(page.locator("body")).toHaveAttribute("data-jumps", "01");
  await chat.getByTestId("chat-search-prev").click();
  await expect(page.locator("body")).toHaveAttribute("data-jumps", "010");
});

test("adding a side question while browsing prompt history preserves the draft and quote across views", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const { pty } = await claudeRow(page);
  const toggle = page.getByTestId("session-terminal-toggle");
  await toggle.click();
  const chat = page.getByTestId("term-chat");
  const box = chat.getByTestId("composer");
  const before = await writes(page, pty);
  await box.fill("/btw 인용할 질문");
  await chat.getByTestId("send").click();
  await expect(chat.getByTestId("side-question-card")).toBeVisible();
  await box.fill("작성 중인 초안");
  await chat.getByTestId("composer-history").click();
  await expect(box).toHaveValue(/login page redirects/);
  await chat.getByTestId("side-question-add-draft").click();
  await expect(box).toHaveValue(/인용할 질문/);
  const combined = await box.inputValue();
  await toggle.click();
  await expect(chat).toHaveCount(0);
  await toggle.click();
  await expect(box).toHaveValue(combined);
  expect(combined).toMatch(/^작성 중인 초안\n\n/);
  await chat.getByTestId("composer-history").click();
  await expect(box).toHaveValue(/login page redirects/);
  await toggle.click();
  await toggle.click();
  await expect(box).toHaveValue(combined);
  expect(await writes(page, pty)).toEqual(before);
});
