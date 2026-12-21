import { expect, test, type Page } from "@playwright/test";
import { mockOp } from "./narrow-check";
import { delay, disconnect, installGate, queueScope, reconnect, release } from "./queue-helpers";
import { clipWrites, expectMockPrompt, mock, openApp } from "./term-find-helpers";

const idle = "\x1b[2J\x1b[H\x1b[?2004h────────────────────────\r\n❯ \r\n\r\n\r\n\r\n\r\n────────────────────────\x1b[2;3H";

interface MockWindow {
  __omherSessions: {
    startTerminal(agent: string, cwd: string): string;
    ptyOf(id: string): number | null;
  };
  __omherSessionCalls: { op: string; id: number; data?: string }[];
  __omherMockOut(pty: number, text: string): void;
}

async function start(page: Page, folder = "alpha") {
  await page.evaluate(() => { delete window.queueGate.scope; });
  const id = await page.evaluate(dir => (window as unknown as MockWindow).__omherSessions.startTerminal("claude", dir), "/home/you/code/" + folder);
  await expectMockPrompt(page, id);
  const pty = await page.evaluate(({ id, idle }) => {
    const w = window as unknown as MockWindow;
    const pty = w.__omherSessions.ptyOf(id)!;
    w.__omherMockOut(pty, idle);
    return pty;
  }, { id, idle });
  await page.getByTestId("session-terminal-toggle").click();
  await expect(page.getByTestId("term-chat")).toBeVisible();
  const scope = await queueScope(page);
  return { id, pty, scope };
}

async function boot(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await installGate(page);
  await openApp(page);
}

async function contents(page: Page, pty: number) {
  return page.evaluate(id => ((window as unknown as MockWindow).__omherSessionCalls ?? [])
    .filter(c => c.op === "write" && c.id === id).map(c => c.data ?? "").join(""), pty);
}

// Echo what actually reached the mock PTY as the CLI would draw it. The bridge
// write and the submit key are independently observed, never synthesized here.
async function echoPrompt(page: Page, pty: number, prompt: string) {
  await expect.poll(() => contents(page, pty)).toContain(prompt);
  const screen = idle.replace("❯ ", "❯ " + prompt).replace("[2;3H", "[2;" + (3 + prompt.length) + "H");
  await page.evaluate(({ pty, screen }) => (window as unknown as MockWindow).__omherMockOut(pty, screen), { pty, screen });
  await expect.poll(() => contents(page, pty)).toContain("\r");
}

async function server(scope: string) {
  const res = await mockOp("term_queue.list", { session_id: scope }) as { items: { id: string; text: string }[] };
  return res.items;
}

const rows = (page: Page) => page.getByTestId("term-queue-item");
const draft = (page: Page) => page.getByTestId("composer");
const apply = (page: Page) => page.getByTestId("term-queue-schedule-apply");
const send = (page: Page) => page.getByTestId("term-queue-send-now");
const held = (page: Page) => page.waitForFunction(() => !!window.queueGate.release);

async function seed(page: Page, scope: string) {
  await mock("term_queue.add", { session_id: scope, text: "test alpha" });
  await page.getByTestId("session-terminal-toggle").click();
  await page.getByTestId("session-terminal-toggle").click();
  await expect(rows(page)).toContainText("test alpha");
}

async function openSchedule(page: Page) {
  await page.getByTestId("attach").click();
  await page.getByTestId("term-queue-schedule-menu").click({ timeout: 3000 });
  await expect(page.getByTestId("term-queue-schedule-form")).toBeVisible();
}

async function schedule(page: Page, text = "tomorrow") {
  await draft(page).fill(text);
  await openSchedule(page);
  await page.getByTestId("term-queue-schedule-input").fill("07:30");
  await apply(page).click();
}

test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await boot(page);
});

async function working(page: Page, pty: number) {
  await page.evaluate(pty => {
    Object.assign(window, { __omherMockAgentFacts: { [pty]: { tail: { turn: "open", changedAt: -1 } } } });
  }, pty);
  await expect(page.getByTestId("stop")).toBeVisible();
}

for (const existing of ["", "unfinished"]) {
  test(`busy phone sends to the active terminal only when its input is empty (${existing || "empty"})`, async ({ page }) => {
    const other = await start(page);
    const active = await start(page, "beta");
    if (existing) {
      await page.evaluate(({ pty, screen }) => (window as unknown as MockWindow).__omherMockOut(pty, screen),
        { pty: active.pty, screen: idle.replace("❯ ", "❯ " + existing).replace("[2;3H", "[2;13H") });
    }
    await working(page, active.pty);
    const queue = page.getByTestId("term-pending-queue");
    await expect(queue).toHaveCount(0);
    const shot = process.env.STEER_SHOTS;
    if (shot && !existing) await page.screenshot({ path: `${shot}-empty.png` });
    await draft(page).fill("adjust scope");
    await expect(page.getByTestId("send")).toBeEnabled();
    if (shot && !existing) await page.screenshot({ path: `${shot}-typing.png` });
    await expect(queue).toHaveCount(0);
    await page.getByTestId("send").click();
    if (existing) {
      await expect(page.getByTestId("attach-error")).toContainText("input box has a draft");
      await expect(draft(page)).toHaveValue("adjust scope");
      expect(await contents(page, active.pty)).not.toContain("adjust scope");
    } else {
      await echoPrompt(page, active.pty, "adjust scope");
      await expect(draft(page)).toHaveValue("");
      if (shot) await page.screenshot({ path: `${shot}-sent.png` });
      expect((await contents(page, active.pty)).split("adjust scope")).toHaveLength(2);
      expect((await contents(page, active.pty)).split("\r")).toHaveLength(2);
    }
    expect(await server(active.scope)).toEqual([]);
    expect(await contents(page, other.pty)).not.toContain("adjust scope");
  });
}

test("busy phone schedules explicitly from the plus menu without writing to the terminal", async ({ page }) => {
  const active = await start(page);
  await working(page, active.pty);
  await schedule(page, "send later");
  await expect(rows(page)).toContainText("send later");
  expect(await server(active.scope)).toMatchObject([{ text: "send later", scheduled_at: expect.any(Number) }]);
  expect(await contents(page, active.pty)).not.toContain("send later");
});

test("independent phones reuse s1 without sharing a queue", async ({ page, browser }) => {
  const a = await start(page);
  await seed(page, a.scope);
  const phone = await browser.newPage();
  try {
    await boot(phone);
    const b = await start(phone, "beta");
    expect(a.id).toBe(b.id);
    expect(a.scope).not.toBe(b.scope);
    await expect(rows(phone)).toHaveCount(0);
    expect((await server(a.scope)).map(it => it.text)).toEqual(["test alpha"]);
    expect(await server(b.scope)).toEqual([]);
    expect(await contents(phone, b.pty)).not.toContain("test alpha");
  } finally { await phone.close(); }
});

test("a delayed claim cannot cross a navigation boundary", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  await delay(page, "term_queue.cancel");
  await send(page).click();
  await held(page);
  const b = await start(page, "beta");
  await release(page);
  await expect(rows(page)).toHaveCount(0);
  expect(await contents(page, b.pty)).not.toContain("test alpha");
  expect(await contents(page, a.pty)).not.toContain("test alpha");
  await page.getByTestId("menu").click();
  await page.getByTestId("session-" + a.id).locator(".ss-open").click();
  await expect(rows(page)).toContainText("test alpha");
  expect(await server(a.scope)).toEqual([]);
});

test("schedule from an empty queue preserves a newer draft during the ACK", async ({ page }) => {
  const due = await page.evaluate(() => new Date().setHours(24 + 7, 30, 0, 0));
  await page.clock.install({ time: due - 60_000 });
  const a = await start(page);
  await page.clock.pauseAt(due - 30_000);
  await delay(page, "term_queue.add");
  await schedule(page);
  await held(page);
  await draft(page).fill("next draft");
  await release(page);
  await expect(rows(page)).toContainText("tomorrow");
  await expect(draft(page)).toHaveValue("next draft");
  await expect(send(page)).toBeDisabled();
  await page.clock.fastForward(29_999);
  await expect(send(page)).toBeDisabled();
  await page.clock.fastForward(1);
  await expect(send(page)).toBeEnabled();
  await expect(draft(page)).toHaveValue("next draft");
  expect((await server(a.scope)).map(it => it.text)).toEqual(["tomorrow"]);
  expect(await contents(page, a.pty)).not.toContain("tomorrow");
});

test("a refused schedule preserves the draft without an offline duplicate", async ({ page }) => {
  const a = await start(page);
  await delay(page, "term_queue.add", "reject");
  await schedule(page);
  const alert = page.getByTestId("term-pending-queue").getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Draft not queued");
  await expect(draft(page)).toHaveValue("tomorrow");
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
});

test("scheduling counts 8,000 Unicode characters and keeps an oversized draft for editing", async ({ page }) => {
  const a = await start(page);
  const limit = "가".repeat(7_999) + "🙂";
  await schedule(page, limit + "끝");
  await expect(page.getByTestId("term-pending-queue").getByRole("alert")).toContainText("Shorten the draft to 8,000 characters");
  await expect(draft(page)).toHaveValue(limit + "끝");
  expect(await server(a.scope)).toEqual([]);
  await draft(page).fill(limit);
  await apply(page).click();
  await expect(draft(page)).toHaveValue("");
  expect((await server(a.scope)).map(row => row.text)).toEqual([limit]);
});

test("a full queue explains the shared limit without exposing the server error", async ({ page }) => {
  await page.evaluate(async () => {
    const { getStore } = await import("/src/state/store.ts");
    const actions = getStore().actions;
    const add = actions.termQueueAdd;
    actions.termQueueAdd = async () => {
      actions.termQueueAdd = add;
      throw { code: "limit_exceeded", message: "private diagnostic" };
    };
  });
  const a = await start(page);
  await schedule(page);
  const alert = page.getByTestId("term-pending-queue").getByRole("alert");
  await expect(alert).toContainText("200 drafts across all terminals");
  await expect(alert).not.toContainText("private diagnostic");
  await expect(draft(page)).toHaveValue("tomorrow");
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
  expect(await page.evaluate(scope => localStorage.getItem("omher.term.queue.saved." + scope), a.scope)).toBeNull();
});

test("a failed discard stays visible, a confirmed discard removes the exact queue ID", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  await delay(page, "term_queue.cancel", "reject");
  const discard = page.getByTestId("term-queue-discard");
  await discard.click();
  await expect(page.getByTestId("term-pending-queue").getByRole("alert")).toBeVisible();
  await expect(rows(page)).toContainText("test alpha");
  expect(await server(a.scope)).toHaveLength(1);
  await discard.click();
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
});

test("losing a server claim never writes to the terminal", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  const [winner] = await server(a.scope);
  await mock("term_queue.cancel", { item_id: winner.id });
  await send(page).click();
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
  expect(await contents(page, a.pty)).not.toContain("test alpha");
});

test("an ambiguous server claim leaves copy-only text and no PTY writes", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  await delay(page, "term_queue.cancel", "lose");
  await send(page).click();
  await expect(page.getByTestId("term-queue-copy")).toBeVisible();
  await expect(rows(page)).toContainText("test alpha");
  await expect(send(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
  expect(await contents(page, a.pty)).not.toContain("test alpha");
});

test("an offline prompt requires one manual send even after reconnect and rapid taps", async ({ page }) => {
  const a = await start(page);
  await disconnect(page);
  await expect(page.getByTestId("term-pending-queue")).toBeVisible();
  await draft(page).fill("local alpha");
  await page.getByTestId("send").click();
  await expect(rows(page)).toContainText("local alpha");
  await reconnect(page);
  await expect(send(page)).toBeEnabled();
  expect(await contents(page, a.pty)).not.toContain("local alpha");
  await send(page).evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
  await echoPrompt(page, a.pty, "local alpha");
  await expect.poll(async () => (await contents(page, a.pty)).split("local alpha").length).toBe(2);
  await expect(rows(page)).toHaveCount(0);
  expect((await contents(page, a.pty)).split("local alpha")).toHaveLength(2);
});

test("old terminal IDs stay copy-only even if the page reuses the number", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("omher.term.queue.local.v1",
    JSON.stringify([{ session_id: "s1", id: "old", text: "old terminal", created_at: 20 }])));
  const a = await start(page);
  await expect(page.getByTestId("term-queue-copy")).toBeVisible();
  await expect(send(page)).toHaveCount(0);
  expect(await contents(page, a.pty)).not.toContain("old terminal");
});

test("a private old terminal entry shows masked, copies its original and discard clears the old key", async ({ page }) => {
  const secret = ["token", "synthetic"].join("=");
  await page.evaluate(secret => localStorage.setItem("omher.term.queue.local.v1",
    JSON.stringify([{ session_id: "s1", id: "old", text: secret, created_at: 20 }])), secret);
  const a = await start(page);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).not.toContainText("synthetic");
  await expect(send(page)).toHaveCount(0);
  await page.getByTestId("term-queue-copy").click();
  await expect.poll(() => clipWrites(page)).toEqual([secret]);
  await page.getByTestId("term-queue-discard").click();
  await expect(rows(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("omher.term.queue.local.v1"))).toBeNull();
  expect(await contents(page, a.pty)).not.toContain("synthetic");
});


test("losing a schedule ACK retains the draft and only the server copy", async ({ page }) => {
  const a = await start(page);
  await delay(page, "term_queue.add", "lose");
  await schedule(page);
  const alert = page.getByTestId("term-pending-queue").getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Check the list before trying again");
  expect(await page.evaluate(scope => localStorage.getItem("omher.term.queue.saved." + scope), a.scope)).toMatch(/^\?/);
  await expect(draft(page)).toHaveValue("tomorrow");
  await expect(rows(page)).toHaveCount(1);
  expect((await server(a.scope)).map(it => it.text)).toEqual(["tomorrow"]);
  expect(await contents(page, a.pty)).not.toContain("tomorrow");
});

test("a server prompt needs a confirmed claim before exactly one manual paste", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  await delay(page, "term_queue.cancel");
  await send(page).evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
  await held(page);
  expect(await server(a.scope)).toEqual([]);
  expect(await contents(page, a.pty)).not.toContain("test alpha");
  await release(page);
  await echoPrompt(page, a.pty, "test alpha");
  await expect(rows(page)).toHaveCount(0);
  expect((await contents(page, a.pty)).split("test alpha")).toHaveLength(2);
});

test("offline model selection does not change model or queue a slash command", async ({ page }) => {
  const a = await start(page);
  await disconnect(page);
  await expect(page.getByTestId("term-pending-queue")).toBeVisible();
  const chip = page.getByTestId("term-model-chip");
  const previous = await chip.innerText();
  await chip.click();
  const other = page.locator('[data-testid^="term-model-opt-"]').filter({ hasNotText: previous }).last();
  await other.click();
  await expect(chip).toHaveText(previous);
  await expect(rows(page)).toHaveCount(0);
  expect(await contents(page, a.pty)).not.toContain("/model");
});

for (const stage of ["before paste", "after paste"]) {
  test("navigation " + stage + " stops further terminal writes", async ({ page }) => {
    const a = await start(page);
    await seed(page, a.scope);
    await page.evaluate(async ({ id, stage }) => {
      const sessions = (await import("/src/sessions/sessions.ts")).getSessions();
      const share = (await import("/src/sessions/termShare.ts")).getTermShare();
      const deliver = share.send;
      share.send = async (...args: unknown[]) => {
        const result = await deliver(...args);
        window.queueGate.terminalResult = result.outcome ?? result.phase;
        return result;
      };
      const hold = () => new Promise<void>(resolve => { window.queueGate.release = resolve; });
      const front = sessions.deliverFront;
      const write = sessions.typeAllowed;
      sessions.deliverFront = async (target: string) => {
        const result = await front(target);
        if (stage === "before paste" && target === id) {
          sessions.deliverFront = front;
          await hold();
        }
        return result;
      };
      sessions.typeAllowed = async (target: string, part: string, ...args: unknown[]) => {
        const result = await write(target, part, ...args);
        if (stage === "after paste" && target === id && part === "paste") {
          sessions.typeAllowed = write;
          await hold();
        }
        return result;
      };
    }, { id: a.id, stage });
    const before = await contents(page, a.pty);
    await send(page).click();
    await held(page);
    const b = await start(page, "beta");
    await release(page);
    await page.getByTestId("menu").click();
    await page.getByTestId("session-" + a.id).locator(".ss-open").click();
    await page.waitForFunction(() => !!window.queueGate.terminalResult);
    const writes = (await contents(page, a.pty)).slice(before.length);
    expect(writes).not.toContain("\r");
    expect(writes.split("test alpha")).toHaveLength(stage === "before paste" ? 1 : 2);
    expect(await contents(page, b.pty)).not.toContain("test alpha");
    expect(await page.evaluate(() => window.queueGate.terminalResult)).toBe(stage === "before paste" ? "refused" : "pasted");
    if (stage === "before paste") await expect(send(page)).toBeEnabled();
    else await expect(page.getByTestId("term-queue-copy")).toBeVisible();
    await expect(rows(page)).toContainText("test alpha");
    expect(await server(a.scope)).toEqual([]);
  });
}

test("reviewing older server items excludes other active terminals and permits no paste", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  const b = await start(page, "beta");
  await mock("term_queue.add", { session_id: a.id, text: "legacy" });
  await draft(page).fill("unrelated");
  await openSchedule(page);
  await page.getByTestId("term-queue-older").click();
  await expect(rows(page)).toContainText(["legacy"]);
  await expect(rows(page)).toHaveCount(1);
  await expect(send(page)).toHaveCount(0);
  await page.getByTestId("term-queue-copy").click();
  await page.getByTestId("term-queue-discard").click();
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.id)).toEqual([]);
  expect(await server(a.scope)).toHaveLength(1);
  expect(await contents(page, b.pty)).not.toContain("legacy");
  await expect(draft(page)).toHaveValue("unrelated");
});

test("dropped follow-up keys warn without a duplicate send or a retry button", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  await page.evaluate(async () => {
    const share = (await import("/src/sessions/termShare.ts")).getTermShare();
    const send = share.send;
    share.send = async (...args: unknown[]) => ({ ...await send(...args), dropped: true });
  });
  await send(page).click();
  await echoPrompt(page, a.pty, "test alpha");
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByTestId("term-pending-queue").getByRole("alert")).toContainText("Your keys typed meanwhile were not sent.");
  expect((await contents(page, a.pty)).split("test alpha")).toHaveLength(2);
  expect(await server(a.scope)).toEqual([]);
});

test("a replacement terminal process cannot inherit an outstanding manual claim", async ({ page }) => {
  const a = await start(page);
  await seed(page, a.scope);
  const replaceTarget = () => page.evaluate(async () => {
    const sessions = (await import("/src/sessions/sessions.ts")).getSessions();
    const look = sessions.deliverLook;
    const target = {};
    sessions.deliverLook = (id: string) => {
      const current = look(id);
      return current && { ...current, front: { ...current.front, target } };
    };
  });
  await replaceTarget();
  await delay(page, "term_queue.cancel");
  await send(page).click();
  await held(page);
  await replaceTarget();
  await release(page);
  await expect(rows(page)).toContainText("Not sent.");
  await expect(send(page)).toBeEnabled();
  expect(await contents(page, a.pty)).not.toContain("test alpha");
  expect(await server(a.scope)).toEqual([]);
});

test("interrupted sends from closed terminals recover independently without disturbing an active send", async ({ page }) => {
  const b = await start(page, "beta");
  const targets = await page.evaluate(async () => {
    const { change, editOutbox, makeItem } = await import("/src/chat/offlineOutbox.ts");
    const targets = ["closed-busy", "closed-idle"];
    await new Promise<void>(locked => {
      void navigator.locks.request("omher.outbox." + targets[0], () => new Promise<void>(release => {
        Object.assign(window, { releaseOtherSend: release });
        locked();
      }));
    });
    await editOutbox(rows => {
      for (const target of targets) {
        const it = makeItem({ kind: "term", target, text: target, scheduledAt: null });
        rows.push(it);
        change(rows, it, "sending");
      }
    });
    return targets;
  });
  const before = await contents(page, b.pty);
  await draft(page).fill("my draft");
  await openSchedule(page);
  await page.getByTestId("term-queue-older").click();
  const [active, idle] = targets.map(text => rows(page).filter({ hasText: text }));
  await expect(idle).toContainText("Delivery unknown.");
  await expect(active.getByTestId("term-queue-discard")).toBeDisabled();
  await expect(send(page)).toHaveCount(0);
  await idle.getByTestId("term-queue-discard").click();
  await expect(idle).toHaveCount(0);
  await page.evaluate(async () => {
    const { change, editOutbox } = await import("/src/chat/offlineOutbox.ts");
    await editOutbox(rows => {
      const owned = rows.find(row => row.target === "closed-busy");
      if (!owned || owned.phase !== "sending" || !change(rows, owned, null)) throw new Error("active send lost");
    });
    (window as unknown as { releaseOtherSend(): void }).releaseOtherSend();
  });
  await expect(rows(page)).toHaveCount(0);
  await expect(draft(page)).toHaveValue("my draft");
  expect(await contents(page, b.pty)).toBe(before);
});

test("local recovery excludes another active terminal and keeps closed copies review-only", async ({ page }) => {
  const a = await start(page);
  await disconnect(page);
  await expect(page.getByTestId("term-pending-queue")).toBeVisible();
  await draft(page).fill("reserved for alpha");
  await page.getByTestId("send").click();
  await expect(rows(page)).toContainText("reserved for alpha");
  await reconnect(page);
  await expect(send(page)).toBeEnabled();

  const b = await start(page, "beta");
  await mock("term_queue.add", { session_id: a.id, text: "legacy" });
  await draft(page).fill("keep this");
  await openSchedule(page);
  const review = page.getByTestId("term-queue-older");
  await review.click();
  await expect(rows(page)).toContainText(["legacy"]);
  await expect(rows(page)).toHaveCount(1);
  await review.click();
  await expect(rows(page)).toHaveCount(0);

  await page.evaluate(id => (window as unknown as { __omherSessions: { close(id: string): void } }).__omherSessions.close(id), a.id);
  await review.click();
  await expect(rows(page)).toHaveCount(2);
  const closed = rows(page).filter({ hasText: "reserved for alpha" });
  await expect(closed.getByTestId("term-queue-copy")).toBeVisible();
  await expect(send(page)).toHaveCount(0);
  await closed.getByTestId("term-queue-discard").click();
  await expect(rows(page)).toHaveCount(1);
  await expect(draft(page)).toHaveValue("keep this");
  expect(await contents(page, a.pty)).not.toContain("reserved for alpha");
  expect(await contents(page, b.pty)).not.toContain("reserved for alpha");
});

test("refused model and effort changes leave the last confirmed settings in place", async ({ page }) => {
  const a = await start(page);
  await page.evaluate(async () => {
    const share = (await import("/src/sessions/termShare.ts")).getTermShare();
    share.send = async () => ({ phase: "done", outcome: "refused", why: "gone" });
  });
  const chip = page.getByTestId("term-model-chip");
  const previous = await chip.innerText();
  const outcome = page.getByTestId("term-command-outcome");
  const before = await contents(page, a.pty);
  for (const kind of ["model", "effort"]) {
    await chip.click();
    await page.locator(`[data-testid^="term-${kind}-opt-"]`).filter({ hasNotText: previous }).last().click();
    await expect(outcome).toHaveAttribute("data-outcome", "terminal-required");
    await expect(outcome).toContainText("/" + kind);
    await expect(chip).toHaveText(previous);
    expect(await contents(page, a.pty)).toBe(before);
  }
  expect(await server(a.scope)).toEqual([]);
});

test("closing the original terminal makes its scheduled server draft recoverable only on this phone", async ({ page, browser }) => {
  const a = await start(page);
  await schedule(page);
  await expect(draft(page)).toHaveValue("");
  await expect(rows(page)).toContainText("tomorrow");
  expect((await server(a.scope)).map(row => row.text)).toEqual(["tomorrow"]);
  const b = await start(page, "beta");
  const before = await contents(page, b.pty);
  await draft(page).fill("do not replace");
  await openSchedule(page);
  const review = page.getByTestId("term-queue-older");
  await review.click();
  await expect(review).toHaveText("Hide older queues");
  await expect(rows(page)).toHaveCount(0);
  await review.click();

  await page.evaluate(id => (window as unknown as { __omherSessions: { close(id: string): void } }).__omherSessions.close(id), a.id);
  await review.click();
  await expect(review).toHaveText("Hide older queues");
  await expect(rows(page)).toContainText(["tomorrow"]);
  await expect(rows(page)).toHaveCount(1);
  await expect(send(page)).toHaveCount(0);

  const other = await browser.newPage();
  try {
    await boot(other);
    await start(other, "gamma");
    await draft(other).fill("different phone");
    await openSchedule(other);
    const older = other.getByTestId("term-queue-older");
    await older.click();
    await expect(older).toHaveText("Hide older queues");
    await expect(rows(other)).toHaveCount(0);
  } finally { await other.close(); }

  await rows(page).getByTestId("term-queue-copy").click();
  await expect.poll(() => clipWrites(page)).toEqual(["tomorrow"]);
  await rows(page).getByTestId("term-queue-discard").click();
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
  await expect(draft(page)).toHaveValue("do not replace");
  expect(await contents(page, a.pty)).not.toContain("tomorrow");
  expect(await contents(page, b.pty)).toBe(before);
});

test("an oversized paste stays attached until the full text fits in a draft", async ({ page }) => {
  await start(page);
  const input = draft(page);
  const text = "가".repeat(19_999) + "🙂끝";
  await input.evaluate((el, raw) => {
    const data = new DataTransfer();
    data.setData("text/plain", raw);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  const convert = page.getByTestId("paste-as-text-btn");
  await convert.click();
  await expect(page.getByTestId("long-paste-chip")).toHaveCount(1);
  await expect(page.getByTestId("attach-error")).toContainText("file");
  expect(await input.inputValue()).toBe("");
});

test("typing past the draft limit while Send is waiting keeps the entire edit", async ({ page }) => {
  const a = await start(page);
  const text = "x".repeat(20_000);
  const edited = text + "🙂끝";
  await page.evaluate(async () => {
    const share = (await import("/src/sessions/termShare.ts")).getTermShare();
    share.send = async () => {
      await new Promise<void>(resolve => { window.queueGate.release = resolve; });
      return { phase: "done", outcome: "typed", dropped: false };
    };
  });
  const input = draft(page);
  await input.fill(text);
  await page.getByTestId("send").click();
  await held(page);
  await input.fill(edited);
  await release(page);
  await expect(page.getByTestId("attach-error")).toContainText("shorten");
  expect((await input.inputValue()).slice(-6)).toBe("xxx🙂끝");
  await expect(page.getByTestId("send")).toBeDisabled();
  await input.fill("shorter");
  await expect(page.getByTestId("attach-error")).toHaveCount(0);
  await expect(page.getByTestId("send")).toBeEnabled();
  expect(await contents(page, a.pty)).not.toContain("🙂끝");
});

test("terminal selection and focus survive the phone breakpoint in both directions", async ({ page }) => {
  await start(page);
  const input = draft(page);
  await input.fill("first 중간 last");
  await input.focus();
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 8));
  for (const width of [700, 699]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByTestId("term-chat").getByTestId("attach")).toHaveCount(width === 700 ? 0 : 1);
    await expect(input).toBeFocused();
    expect(await input.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe("중간");
  }
});

test("recovery works after the tab closes, without a draft or an add response", async ({ page }) => {
  const tab = await page.context().newPage();
  try {
    // Establish both tabs before either can write the app's resume snapshot.
    await boot(tab);
    const b = await start(tab, "beta");
    const a = await start(page);
    await delay(page, "term_queue.add");
    await schedule(page);
    await held(page);
    expect((await server(a.scope)).map(row => row.text)).toEqual(["tomorrow"]);
    const review = tab.getByTestId("term-queue-older");
    await expect(draft(tab)).toHaveValue("");
    await openSchedule(tab);
    await review.click();
    await expect(review).toHaveText("Hide older queues");
    await expect(rows(tab)).toHaveCount(0);
    await review.click();
    await page.close();
    await review.click();
    await expect(rows(tab)).toContainText(["tomorrow"]);
    await expect(send(tab)).toHaveCount(0);
    await rows(tab).getByTestId("term-queue-discard").click();
    await expect(rows(tab)).toHaveCount(0);
    await expect(draft(tab)).toHaveValue("");
    expect(await server(a.scope)).toEqual([]);
    expect(await contents(tab, b.pty)).not.toContain("tomorrow");
  } finally { await tab.close(); }
});

test("recovery waits for permanent close and keeps the remaining item after a partial discard", async ({ page }) => {
  await page.evaluate(() => { (window as unknown as { __omherCloseGraceMs: number }).__omherCloseGraceMs = 25_000; });
  const a = await start(page);
  await schedule(page);
  await expect(rows(page)).toHaveCount(1);
  await draft(page).fill("tomorrow again");
  await openSchedule(page);
  await page.getByTestId("term-queue-schedule-input").fill("07:32");
  await apply(page).click();
  await expect(rows(page)).toHaveCount(2);
  const b = await start(page, "beta");
  const closeRow = () => page.evaluate(id => {
    const sessions = (window as unknown as { __omherSessions: { close(id: string): void; closing(): { id: string }[] } }).__omherSessions;
    sessions.close(id);
    return sessions.closing().map(r => r.id);
  }, a.id);
  expect(await closeRow()).toEqual([a.id]);
  await openSchedule(page);
  const review = page.getByTestId("term-queue-older");
  await review.click();
  await expect(review).toHaveText("Hide older queues");
  await expect(rows(page)).toHaveCount(0);
  await review.click();
  expect(await closeRow()).toEqual([]);
  await review.click();
  await expect(rows(page)).toHaveCount(2);
  await rows(page).first().getByTestId("term-queue-discard").click();
  await expect(rows(page)).toHaveCount(1);
  await review.click();
  await review.click();
  await expect(rows(page)).toContainText(["tomorrow again"]);
  expect((await server(a.scope)).map(row => row.text)).toEqual(["tomorrow again"]);
  await expect(send(page)).toHaveCount(0);
  expect(await contents(page, b.pty)).not.toContain("tomorrow");
});

test("a phone unable to record its recovery marker keeps the draft on screen", async ({ page }) => {
  const a = await start(page);
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("omher.term.queue.saved.")) throw new DOMException("full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  await schedule(page);
  await expect(page.getByTestId("term-pending-queue").getByRole("alert")).toBeVisible();
  await expect(draft(page)).toHaveValue("tomorrow");
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
});

test("a pending queue edit on another tab cannot erase a newer recovery marker", async ({ page }) => {
  const a = await start(page);
  await schedule(page);
  await expect(rows(page)).toHaveCount(1);
  await page.evaluate(scope => new Promise<void>(ready => {
    void navigator.locks.request("omher.term.queue.mutate." + scope, () =>
      new Promise<void>(release => {
        (window as unknown as { finishEdit(): void }).finishEdit = release;
        ready();
      }));
  }), a.scope);
  const discard = rows(page).getByTestId("term-queue-discard");
  await discard.click();
  await expect(page.getByTestId("term-pending-queue").getByRole("alert")).toBeVisible();
  expect(await server(a.scope)).toHaveLength(1);
  await expect(rows(page)).toHaveCount(1);
  await page.evaluate(() => (window as unknown as { finishEdit(): void }).finishEdit());
  await discard.click();
  await expect(rows(page)).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
  expect(await page.evaluate(scope => localStorage.getItem("omher.term.queue.saved." + scope), a.scope)).toBeNull();
});

test("older queue shortcut works without typing, with no draft data in its marker", async ({ page }) => {
  const a = await start(page);
  await schedule(page);
  await expect(rows(page)).toHaveCount(1);
  const marker = await page.evaluate(scope => localStorage.getItem("omher.term.queue.saved." + scope), a.scope);
  expect(marker).toBeTruthy();
  expect(marker).not.toContain("alpha");
  expect(marker).not.toContain("tomorrow");
  const b = await start(page, "beta");
  await page.evaluate(id => (window as unknown as { __omherSessions: { close(id: string): void } }).__omherSessions.close(id), a.id);
  const review = page.getByTestId("term-queue-older");
  await review.click();
  await expect(review).toHaveAttribute("aria-expanded", "true");
  await expect(rows(page)).toContainText(["tomorrow"]);
  await expect(send(page)).toHaveCount(0);
  await rows(page).getByTestId("term-queue-discard").click();
  await expect(page.getByTestId("term-pending-queue")).toContainText("No older drafts");
  await review.click();
  await expect(page.getByTestId("term-pending-queue")).toHaveCount(0);
  expect(await server(a.scope)).toEqual([]);
  expect(await contents(page, b.pty)).not.toContain("tomorrow");
});

test("closing the sender before a delayed add reaches the server cannot lose the next draft", async ({ page }) => {
  const a = await start(page);
  await schedule(page);
  await expect(rows(page)).toHaveCount(1);
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data) {
      if (typeof data === "string" && JSON.parse(data).op === "term_queue.add") {
        window.queueGate.terminalResult = data;
        return;
      }
      return send.call(this, data);
    };
  });
  await draft(page).fill("still in transit");
  await openSchedule(page);
  await page.getByTestId("term-queue-schedule-input").fill("07:35");
  await apply(page).click();
  await page.waitForFunction(() => !!window.queueGate.terminalResult);
  const request = await page.evaluate(() => {
    const { session_id, text, scheduled_at } = JSON.parse(window.queueGate.terminalResult!);
    return { session_id, text, scheduled_at };
  });
  expect(request.session_id).toBe(a.scope);
  const tab = await page.context().newPage();
  try {
    await page.close();
    await boot(tab);
    const b = await start(tab, "beta");
    const review = tab.getByTestId("term-queue-older");
    await review.click();
    await expect(rows(tab)).toContainText(["tomorrow"]);
    await rows(tab).getByTestId("term-queue-discard").click();
    await expect(rows(tab)).toHaveCount(0);
    expect(await server(a.scope)).toEqual([]);
    await mock("term_queue.add", request);
    await review.click();
    await draft(tab).fill("my draft");
    await openSchedule(tab);
    await review.click();
    await expect(rows(tab)).toContainText(["still in transit"]);
    await expect(send(tab)).toHaveCount(0);
    await expect(draft(tab)).toHaveValue("my draft");
    expect(await contents(tab, b.pty)).not.toContain("still in transit");
  } finally { await tab.close(); }
});

test("scheduling a recalled prompt uses the visible text and restores the unsent draft", async ({ page }) => {
  const a = await start(page, "web-app");
  const original = "작업 중인 초안";
  await draft(page).fill(original);
  await page.getByTestId("composer-history").click();
  const shown = await draft(page).inputValue();
  expect(shown).toContain("login page redirects");
  await openSchedule(page);
  await page.getByTestId("term-queue-schedule-input").fill("07:30");
  await apply(page).click();
  await expect(rows(page)).toHaveCount(1);
  expect((await server(a.scope)).map(row => row.text)).toEqual([shown]);
  await expect(draft(page)).toHaveValue(original);
  expect(await contents(page, a.pty)).not.toContain(shown);
});

for (const mode of ["empty", "equal", "edited before receipt"]) {
  test("scheduling a recalled prompt keeps its draft separate when " + mode, async ({ page }) => {
    const a = await start(page, "web-app");
    const prompt = "The login page redirects to / instead of the page I came from. Can you fix it?";
    const original = mode === "equal" ? prompt : "";
    if (original) await draft(page).fill(original);
    await page.getByTestId("composer-history").click();
    await expect(draft(page)).toHaveValue(prompt);
    await delay(page, "term_queue.add");
    await openSchedule(page);
    await page.getByTestId("term-queue-schedule-input").fill("07:30");
    await apply(page).click();
    await held(page);
    const edited = mode === "edited before receipt";
    if (edited) await draft(page).fill("다음 문장");
    await release(page);
    await expect(rows(page)).toHaveCount(1);
    await expect(draft(page)).toHaveValue(edited ? "다음 문장" : original);
    expect((await server(a.scope)).map(row => row.text)).toEqual([prompt]);
    expect(await contents(page, a.pty)).not.toContain(prompt);
  });
}
