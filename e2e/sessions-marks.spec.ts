// Current terminal status and notification policy (sessionRings) on the mock host.
// The retired CLI chat path at the end remains isolated from these checks.
import { expect, test, type Page } from "@playwright/test";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);

test.use({ colorScheme: "dark" });

async function mock(op: string): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  await new Promise<void>((res) => {
    ws.onmessage = () => res();
    ws.send(JSON.stringify({ id: "x1", op }));
  });
  ws.close();
}

type Note = { title: string; body: string };
const notes = (page: Page) =>
  page.evaluate(() => (window as unknown as { __notes: Note[] }).__notes.map((n) => ({ title: n.title, body: n.body })));

async function open(page: Page) {
  await page.addInitScript(() => {
    localStorage.removeItem("omher.sessions.recent");
    localStorage.removeItem("omher.sessions.open");
    localStorage.removeItem("omher.resume");
    const w = window as unknown as { __omherPickFolder: string; __omherMockAgents: string[]; __notes: unknown[]; Notification: unknown };
    w.__omherPickFolder = "/home/you/code/web-app";
    w.__omherMockAgents = ["claude", "codex", "omh", "opencode"];
    // record system notifications instead of showing them
    w.__notes = [];
    class FakeNotification {
      static permission = "granted";
      static requestPermission = async () => "granted";
      onclick: null | (() => void) = null;
      constructor(title: string, opts: { body?: string } = {}) {
        w.__notes.push({ title, body: opts.body, n: this });
      }
      close() {}
    }
    w.Notification = FakeNotification;
  });
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
}

const folder = (page: Page, path: string) => page.evaluate((v) => ((window as unknown as { __omherPickFolder: string }).__omherPickFolder = v), path);

/** A session of `agent` opened as its terminal, in the picker's folder. */
async function terminal(page: Page, agent: string) {
  await page.getByTestId("session-new").click();
  await page.getByTestId("session-folder").click();
  await page.getByTestId("session-choose").click();
  await page.getByTestId(`session-agent-${agent}`).click();
  await expect(page.getByTestId("terminal")).toBeVisible();
  await expect(page.locator(".xterm-rows")).toContainText("(mock)");
  const id = await page.getByTestId("terminal").getAttribute("data-session");
  expect(id).toBeTruthy();
  return page.getByTestId(`session-${id}`);
}

/** Type a line at the shown terminal's prompt. */
async function type(page: Page, line: string) {
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

const row = (page: Page, name: string) => page.locator("[data-testid=session-list] .ss-row").filter({ hasText: name });
const elsewhere = (page: Page) => page.getByTestId("bot-kami").click();

test.beforeEach(async () => {
  await mock("mock.reset");
});

test("a bell and OSC 9 mark the hidden row, progress does not ring, and viewing clears news", async ({ page }) => {
  await open(page);
  const target = await terminal(page, "claude");
  const id = (await page.getByTestId("terminal").getAttribute("data-session"))!;
  const mark = target.getByTestId("term-status");

  await type(page, "after 200 bell");
  await page.waitForTimeout(900);
  await expect(target).not.toHaveAttribute("data-term-status", "news");
  expect(await notes(page)).toEqual([]);

  await type(page, "after 1500 progress");
  await elsewhere(page);
  await page.waitForTimeout(2300);
  await expect(target).not.toHaveAttribute("data-term-status", "news");
  expect(await notes(page)).toEqual([]);

  const expected = { title: "web-app · Claude Code rang", body: "It may have finished or be waiting for input." };
  for (const [i, signal] of ["bell", "osc9"].entries()) {
    await target.locator(".ss-open").click();
    await type(page, `after 1500 ${signal}`);
    await elsewhere(page);
    await expect(target).toHaveAttribute("data-term-status", "news", { timeout: 8000 });
    await expect(mark).toHaveAccessibleName("Rang (it may have finished or be waiting)");
    await expect(mark.locator("svg circle")).toHaveCount(1);
    await expect(mark.locator("svg path")).toHaveCount(0);
    await expect(target).toContainText("Claude Code");
    await expect.poll(() => notes(page)).toEqual(Array(i + 1).fill(expected));
    await page.evaluate(
      ([sid, raw]) => {
        const w = window as unknown as {
          __omherSessions: { ptyOf(s: string): number | null };
          __omherMockOut(p: number, d: string): boolean;
        };
        return w.__omherMockOut(w.__omherSessions.ptyOf(sid)!, raw);
      },
      [id, signal === "bell" ? "\x07" : "\x1b]9;Needs your approval\x07"] as const,
    );
    await page.waitForTimeout(100);
    expect(await notes(page)).toEqual(Array(i + 1).fill(expected));
    await expect(page.getByTestId("bot-kami").getByTestId("term-status")).toHaveCount(0);
    await target.locator(".ss-open").click();
    await expect(target).not.toHaveAttribute("data-term-status", "news");
  }
});

test("a clean exit falls back to the same shell and an unsuccessful fallback notifies once", async ({ page }) => {
  await open(page);
  const clean = await terminal(page, "claude");
  await type(page, "after 1500 exit");
  await elsewhere(page);
  await expect(clean).toContainText("login shell in /home/you/code/web-app", { timeout: 8000 });
  await expect(clean).toHaveAttribute("data-status", "running");
  await clean.locator(".ss-open").click();
  await expect(page.locator(".xterm-rows")).toContainText("Claude Code ended — back to your shell");
  expect(await notes(page)).toEqual([]);

  await folder(page, "/home/you/code/api-server");
  const failed = await terminal(page, "opencode");
  // A normal CLI exit hands the row to a shell. Only a shell that also fails before input leaves an ended row.
  await page.evaluate(() => {
    (window as unknown as { __omherShellDie?: { code: number } }).__omherShellDie = { code: 3 };
  });
  await type(page, "after 1500 exit 3");
  await elsewhere(page);
  await expect(failed).toHaveAttribute("data-term-status", "err", { timeout: 8000 });
  await expect(failed.getByTestId("term-status")).toHaveAccessibleName("Error");
  await expect.poll(() => notes(page)).toEqual([
    { title: "api-server · Terminal ended", body: "Ended · exit 3" },
  ]);
  await failed.locator(".ss-open").click();
  await expect(failed).toHaveAttribute("data-term-status", "err");
  await expect(page.getByTestId("session-ended")).toContainText("Ended");
  await expect(page.getByTestId("session-status")).toContainText("exit 3");
  await page.evaluate(() => {
    delete (window as unknown as { __omherShellDie?: unknown }).__omherShellDie;
  });
  await page.getByTestId("session-restart").click();
  await expect(page.locator(".xterm-rows")).toContainText("login shell in /home/you/code/api-server");
  await expect(failed).toHaveAttribute("data-status", "running");
  await expect(failed).not.toHaveAttribute("data-term-status", "err");
  await expect(clean).toHaveAttribute("data-status", "running");
  expect(await notes(page)).toHaveLength(1);
});

test("an error stays on a watched row until the next input, an open ask outranks error, and hover keeps the mark clear of the close button", async ({ page }) => {
  await open(page);
  const target = await terminal(page, "opencode");
  const id = (await page.getByTestId("terminal").getAttribute("data-session"))!;
  const mark = target.getByTestId("term-status");

  const msg = Buffer.from("Auth expired", "utf8").toString("base64");
  await page.evaluate(
    ([sid, payload]) => {
      const w = window as unknown as {
        __omherSessions: { ptyOf(i: string): number | null };
        __omherMockOut(p: number, d: string): boolean;
      };
      return w.__omherMockOut(w.__omherSessions.ptyOf(sid)!, `\x1b]7501;state=error:msg=${payload}\x07`);
    },
    [id, msg] as const,
  );
  await expect(target).toHaveAttribute("data-term-status", "err");
  await expect(mark).toHaveAccessibleName("Error");

  await page.evaluate((sid) => {
    const w = window as unknown as {
      __omherSessions: { linkOf(i: string): string | null };
      __omherMockInbox?: { id: string; link: string; prompt: string; from: string; session: string }[];
    };
    const link = w.__omherSessions.linkOf(sid)!.slice(-10);
    (w.__omherMockInbox ??= []).push({ id: "ask-1", link, prompt: "make test", from: "Kami", session: "s-1" });
  }, id);
  await expect(target).toHaveAttribute("data-term-status", "bell");
  await expect(mark).toHaveAccessibleName("Needs your answer");

  await target.hover();
  await expect(target.getByTestId("session-close")).toBeVisible();
  await expect(mark).toBeVisible();
  const clear = await target.evaluate((el) => {
    const m = el.querySelector("[data-testid=term-status]")!.getBoundingClientRect();
    const n = el.querySelector("[data-testid=session-name]")!.getBoundingClientRect();
    const x = el.querySelector("[data-testid=session-close]")!.getBoundingClientRect();
    return m.right <= n.left + 0.5 && n.right <= x.left + 0.5;
  });
  expect(clear).toBe(true);

  await page.getByTestId("term-share-card").getByRole("button", { name: "Deny" }).click();
  await expect(target).toHaveAttribute("data-term-status", "err");
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("Enter");
  await expect(target).not.toHaveAttribute("data-term-status", "err");
});

// Chat-mode CLI sessions were replaced by bot threads. The terminal checks above still apply.
test.skip("a chat session: an answer you did not watch says done, a failed turn error, an open ask waiting", async ({ page }) => {
  await open(page);
  await page.getByTestId("session-new").click();
  await page.getByTestId("session-agent-claude").click();
  await page.getByTestId("session-folder").click();
  await page.getByTestId("session-choose").click();
  await page.getByTestId("composer").fill("hello");
  await page.keyboard.press("Enter");
  await elsewhere(page);
  const r = page.locator("[data-testid=session-list] .ss-row").first();
  await expect(r).toHaveAttribute("data-mark", "done", { timeout: 8000 });
  await expect(r.getByTestId("bot-time")).toHaveText("done");
  await expect(r).not.toHaveClass(/\bover\b/);

  // opened: seen
  await r.locator(".ss-open").click();
  await expect(r.getByTestId("session-mark")).toHaveCount(0);
  await expect(r.getByTestId("bot-time")).not.toHaveText("done");

  // watched to the end: no dot
  await page.getByTestId("composer").fill("hello again");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("session-status")).toHaveText("Ready");
  await expect(r).not.toHaveAttribute("data-mark", /.+/);

  // a turn that fails leaves the row red until the next turn, watched or not
  await page.getByTestId("composer").fill("/signedout");
  await page.keyboard.press("Enter");
  await expect(r).toHaveAttribute("data-mark", "error", { timeout: 8000 });
  await expect(r.getByTestId("bot-time")).toHaveText("error");

  // an open ask is amber, as before, and outranks the red
  await page.getByTestId("composer").fill("/approve");
  await page.keyboard.press("Enter");
  await expect(r).toHaveAttribute("data-mark", "needs", { timeout: 8000 });
  await expect(r.getByTestId("needs")).toBeVisible();
  await expect(r.getByTestId("session-mark")).toHaveCount(0);
  // the pointer on the row brings its close button; the state stays in view, left of it
  await r.hover();
  await expect(r.getByTestId("session-close")).toBeVisible();
  await expect(r.getByTestId("needs")).toBeVisible();
  const clear = await r.evaluate((el) => {
    const s = el.querySelector("[data-testid=bot-time]")!.getBoundingClientRect();
    const x = el.querySelector("[data-testid=session-close]")!.getBoundingClientRect();
    return s.right <= x.left + 0.5;
  });
  expect(clear).toBe(true);
});
