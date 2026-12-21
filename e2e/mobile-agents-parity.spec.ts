// Wave 6 mobile & desktop E2E: live runs.conversation_delta streaming (tokens, collapsible thinking, tool call/result,
// 1-tap subagent drill-down drawer), TermChat model/effort switcher, Settings › Agents vendor-verified catalog & health
// badges, and desktop zero-regression.
import { expect, test, type Page } from "@playwright/test";
import { mock, openApp } from "./term-find-helpers";

const MOBILE_IDLE = "\x1b[2J\x1b[H\x1b[?2004h────────────────────────\r\n❯ \r\n\r\n\r\n\r\n\r\n────────────────────────\x1b[2;3H";

type W = {
  __omherSessions: {
    startTerminal(agent: string, cwd?: string): string | null;
    ptyOf(id: string): number | null;
  };
  __omherSessionCalls?: { op: string; id?: number; data?: string }[];
  __omherMockOut(id: number, d: string): boolean;
};

async function openClaudeTerminal(page: Page, cwd = "/home/you/code/web-app") {
  const id = (await page.evaluate((dir) => (window as unknown as W).__omherSessions.startTerminal("claude", dir), cwd))!;
  await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}

const writes = (page: Page, pty: number) =>
  page.evaluate(
    (p) => ((window as unknown as W).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""),
    pty,
  );

test.describe("Wave 6 15+ coding agent parity, live conversation-delta streaming & AgentsCatalog", () => {
  test.beforeEach(async () => {
    await mock("mock.reset");
  });

  for (const size of [{ width: 390, height: 844 }, { width: 412, height: 915 }])
  test(`streams conversation, tools and subagents, switches model/effort and opens the agents catalog at ${size.width}`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize(size);
    await openApp(page);

    const { pty } = await openClaudeTerminal(page, "/home/you/code/web-app");
    await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [pty, MOBILE_IDLE] as const);
    await page.getByTestId("session-terminal-toggle").click();
    const chat = page.getByTestId("term-chat");
    await expect(chat).toBeVisible();
    await expect(chat.getByTestId("bubble-user").first()).toContainText("login page redirects");

    // 1. Live runs.conversation_delta streaming: append assistant tokens, collapsible thinking, tool step, and subagent child
    await mock("mock.push_conversation_delta", {
      ops: [
        { op: "append_text", index: 4, chunk: " Verified with live streaming delta." },
        { op: "append_item", index: 5, item: { type: "thinking", text: "Checked redirect allow-list before patching.", ts: 1_794_000_000 } },
        { op: "append_item", index: 6, item: { type: "step", tool: "Bash", input: '{"command":"pnpm test"}', result: "42 passed", ok: true, ts: 1_794_000_001 } },
        {
          op: "append_item",
          index: 7,
          item: {
            type: "child",
            ref: "codex:code-colors",
            kind: "codex",
            goal: "Check redirect edge cases",
            state: "done",
            summary: "All redirect cases verified.",
          },
        },
      ],
      state: "running",
    });

    await expect(chat).toContainText("Verified with live streaming delta.");

    // Collapsible thinking summary expands on tap
    const think = chat.getByTestId("agent-chat-thinking");
    await expect(think).toBeVisible();
    await chat.getByTestId("agent-chat-thinking-toggle").click();
    await expect(chat.getByTestId("agent-chat-thinking-body")).toContainText("Checked redirect allow-list");

    await chat.getByTestId("agent-chat-steps-toggle").last().click();
    const step = chat.getByTestId("activity-step").last();
    await step.click();
    await expect(step).toContainText("pnpm test");
    await expect(chat.getByTestId("activity-step-io")).toContainText("42 passed");
    await step.click();

    // 1-tap subagent drill-down drawer opens without leaving conversation and closes cleanly
    await expect(chat.getByTestId("agent-chat-child").first().getByTestId("subagent-time")).toHaveCount(0);
    await chat.getByTestId("agent-chat-child").first().click();
    const drawer = page.getByTestId("subagent-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText("Check redirect edge cases");
    await expect(drawer).toContainText("Draft PR #2360 is open.");
    await page.getByTestId("subagent-drawer-close").click();
    await expect(drawer).toHaveCount(0);

    // 2. Mobile model / reasoning effort switcher chip sends canonical slash commands via termShare
    const modelChip = chat.getByTestId("term-model-chip");
    await expect(modelChip).toBeVisible();
    await modelChip.click();
    await expect(chat.getByTestId("term-model-sheet")).toBeVisible();
    // Verify reasoning-effort pills are completely visible above the bottom composer (no overlap)
    const effBox = await chat.getByTestId("term-effort-opt-high").boundingBox();
    const compBox = await chat.getByTestId("composer").boundingBox();
    expect(effBox).not.toBeNull();
    expect(compBox).not.toBeNull();
    expect(effBox!.y + effBox!.height).toBeLessThanOrEqual(compBox!.y + 2);
    const beforeModel = (await writes(page, pty)).length;
    await chat.getByTestId("term-model-opt-opus").click();
    await expect.poll(async () => (await writes(page, pty)).slice(beforeModel).join(""), { timeout: 10_000 }).toContain("/model opus");
    // Mock PTY does not auto-echo pasted text: echo `/model opus` inside the input box so termDeliver submits Enter,
    // then transition working -> idle so the `taking` hold clears cleanly before the next command.
    await page.evaluate(
      ([p]) => (window as unknown as W).__omherMockOut(p as number, "\x1b[2J\x1b[H────────────────────────\r\n❯ /model opus\r\n────────────────────────\x1b[2;14H"),
      [pty] as const,
    );
    await expect.poll(async () => (await writes(page, pty)).slice(beforeModel).join(""), { timeout: 10_000 }).toContain("\r");
    await expect(chat.getByTestId("term-command-outcome")).toBeVisible();

    await page.evaluate(([p]) => (window as unknown as W).__omherMockOut(p as number, "\x1b[2J\x1b[H⠋ Updating model…\r\n"), [pty] as const);
    await page.waitForTimeout(350);
    await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [pty, MOBILE_IDLE] as const);
    await expect.poll(async () => {
      return await page.evaluate(() => {
        const sh = (window as unknown as { __omherShare?: { pending(): unknown[] } }).__omherShare;
        return sh ? sh.pending().length : 0;
      });
    }, { timeout: 5_000 }).toBe(0);
    await page.waitForTimeout(2_000);
    await modelChip.click();
    const beforeEffort = (await writes(page, pty)).length;
    await chat.getByTestId("term-effort-opt-high").click();
    await expect.poll(async () => (await writes(page, pty)).slice(beforeEffort).join(""), { timeout: 10_000 }).toContain("/effort high");
    await expect.poll(async () => (await writes(page, pty)).slice(beforeEffort).join("")).toContain("\r");
    await expect(chat.getByTestId("term-command-outcome")).toBeVisible();

    // 3. Settings › Agents vendor-verified catalog & health check
    await page.getByTestId("menu").click();
    await page.getByTestId("nav-settings").click();
    await page.getByTestId("settings-nav-agents").click();
    const catalog = page.getByTestId("agents-catalog");
    await expect(catalog).toBeVisible();
    await expect(page.getByTestId("agents-catalog-status-claude")).toHaveText("Installed");
    await expect(page.getByTestId("agents-catalog-version-claude")).toContainText("claude 2.1.40");
    await expect(page.getByTestId("agents-catalog-status-qwen")).toHaveText("Not installed");
    await expect(page.getByTestId("agents-catalog-install-qwen")).toContainText("@qwen-code/qwen-code");
    await page.getByTestId("agents-catalog-refresh").click();
    await expect(page.getByTestId("agents-catalog-summary")).toContainText("7 of 15");

    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  });

  for (const width of [700, 1280])
  test(`desktop viewport (${width}x800) keeps mobile model chip hidden and renders AgentsCatalog cleanly`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openApp(page);
    await openClaudeTerminal(page, "/home/you/code/web-app");
    await page.getByTestId("session-terminal-toggle").click();
    const chat = page.getByTestId("term-chat");
    await expect(chat).toBeVisible();
    await expect(chat.getByTestId("term-model-chip")).toHaveCount(0);
    await expect(chat.getByTestId("term-util-bar")).toHaveCount(0);

    await page.getByTestId("nav-settings").click();
    await page.getByTestId("settings-nav-agents").click();
    await expect(page.getByTestId("agents-catalog")).toBeVisible();
    await expect(page.getByTestId("agents-catalog-row-opencode")).toBeVisible();
  });
});
