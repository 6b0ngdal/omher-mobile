// Wave 9 mobile & desktop E2E: server quota watchdog toggle, Home 5h reset countdown & 1-tap account handover,
// Home Quick Handoff bar, PC Telemetry Popover + SSH hosts, TermChat Pending Queue (queue/schedule/1-tap Send now/Discard),
// Offline Outbox (bot auto-flush & terminal 1-tap confirm), mobile sidebar sort + multi-select bulk close with confirmation,
// and desktop (>=700px) zero-regression.
import { expect, test, type Page } from "@playwright/test";
import { delivered, installGate, offline, queueScope, reconnect } from "./queue-helpers";
import { expectMockPrompt, mock, openApp } from "./term-find-helpers";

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
  await expectMockPrompt(page, id);
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}

const writes = (page: Page, pty: number) =>
  page.evaluate(
    (p) => ((window as unknown as W).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""),
    pty,
  );

async function expectActiveClaude(page: Page, account: string) {
  await expect.poll(() => page.evaluate(async () => {
    const { accountGroups } = await import("/src/settings/accounts/useAccounts.ts" as string);
    return accountGroups()?.find((g: { cli: string }) => g.cli === "claude")?.active;
  })).toBe(account);
}

test.describe("Wave 9 exclusive mobile superpowers & desktop zero-regression", () => {
  test.beforeEach(async () => {
    await mock("mock.reset");
    // Ensure a healthy backup Claude account exists so Home shows the 1-tap quota handover card when default Claude is limited
    await mock("accounts.add", { cli: "claude", label: "Work Backup" });
    await mock("mock.accounts", { cli: "claude", limit: "default", signed_in: { id: "work-backup", email: "work@omher.example.com" } });
  });

  test("phone quota resume opens only the limited account's TermChat without switching or typing", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem("omher.autoswitch", JSON.stringify({ claude: false })));
    await openApp(page);
    await expectActiveClaude(page, "default");
    const limited = await openClaudeTerminal(page, "/home/you/code/limited");
    await mock("accounts.set_active", { cli: "claude", account: "work-backup" });
    await expectActiveClaude(page, "work-backup");
    const other = await openClaudeTerminal(page, "/home/you/code/other");
    await mock("accounts.set_active", { cli: "claude", account: "default" });
    await expectActiveClaude(page, "default");

    await page.getByTestId("menu").click();
    await page.getByTestId("nav-home").click();
    await expect(page.getByTestId("home-handover-switch")).toContainText("Work Backup");
    const switches = async () => (await mock<{ calls: { op: string }[] }>("mock.calls")).calls.filter(c => c.op === "accounts.set_active");
    const before = await Promise.all([switches(), writes(page, limited.pty), writes(page, other.pty)]);
    await page.getByTestId("home-handover-resume").click();
    await expect(page.getByTestId("session-cwd")).toContainText("/code/limited");
    await expect(page.getByTestId("term-chat")).toHaveAttribute("data-session", limited.id);
    await expect(page.getByTestId("term-chat")).toBeVisible();
    expect(await Promise.all([switches(), writes(page, limited.pty), writes(page, other.pty)])).toEqual(before);
  });

  test("phone quota resume is unavailable for a named account without TermChat", async ({ page }) => {
    await mock("accounts.add", { cli: "claude", label: "Reserve" });
    await mock("mock.accounts", { cli: "claude", limit: "work-backup", signed_in: { id: "reserve" } });
    await mock("accounts.set_active", { cli: "claude", account: "work-backup" });
    await page.setViewportSize({ width: 699, height: 844 });
    await page.addInitScript(() => localStorage.setItem("omher.autoswitch", JSON.stringify({ claude: false })));
    await openApp(page);
    await expectActiveClaude(page, "work-backup");
    await openClaudeTerminal(page);
    await expect(page.getByTestId("session-terminal-toggle")).toHaveCount(0);
    await page.getByTestId("menu").click();
    await page.getByTestId("nav-home").click();
    await expect(page.getByTestId("home-handover-switch")).toContainText("Reserve");
    await expect(page.getByTestId("home-handover-resume")).toHaveCount(0);
  });

  for (const vp of [
    { name: "iPhone 390x844", width: 390, height: 844 },
    { name: "Android 412x915", width: 412, height: 915 },
  ]) {
    test(`mobile (${vp.name}): Home countdown/handover, Telemetry Popover, Watchdog, TermChat Queue, Offline Outbox & Sidebar multi-select`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.addInitScript(() => {
        localStorage.setItem("omher.autoswitch", JSON.stringify({ claude: false }));
      });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await installGate(page);
      await openApp(page);

      // Start two terminals so TermChat & sidebar bulk-close have live sessions
      await expectActiveClaude(page, "default");
      const first = await openClaudeTerminal(page, "/home/you/code/alpha-app");
      const second = await openClaudeTerminal(page, "/home/you/code/beta-app");

      // 1. Navigate to Home and verify clean Home header (no cluttered quick-handoff bar), new-session button, 5h countdown on limited provider, and 1-tap handover card
      await page.getByTestId("menu").click();
      await page.getByTestId("nav-home").click();
      await expect(page.getByTestId("home")).toBeVisible();
      await expect(page.getByTestId("home-quick-handoff")).toHaveCount(0);
      await expect(page.locator(".hm-quick-bar")).toHaveCount(0);
      await expect(page.getByTestId("home").getByTestId("telemetry-trigger")).toHaveCount(0);
      await expect(page.getByTestId("home-new-session")).toBeVisible();
      await expect(page.getByTestId("home-new-session")).toBeEnabled();

      // 5-hour reset countdown visible ONLY on limited provider (no duplicate countdown on non-limited providers)
      await expect(page.getByTestId("home-usage-countdown")).toHaveCount(1);
      await expect(page.getByTestId("home-usage-countdown").first()).toBeVisible();
      // Both terminals belong to the limited account, so Home cannot pick one to resume.
      const handover = page.getByTestId("home-quota-handover");
      await expect(handover).toBeVisible();
      await expect(page.getByTestId("home-handover-switch")).toContainText("Work Backup");
      await expect(page.getByTestId("home-handover-resume")).toHaveCount(0);
      await page.getByTestId("home-handover-switch").click();
      await expect(page.getByTestId("home-handover-status")).toContainText("Work Backup");

      // PC Telemetry Popover + SSH host discovery (located cleanly inside the mobile sidebar footer)
      await page.getByTestId("menu").click();
      const sbTel = page.getByTestId("sidebar").getByTestId("telemetry-trigger");
      await expect(sbTel).toBeVisible();
      await sbTel.click();
      const pop = page.getByTestId("telemetry-popover");
      await expect(pop).toBeVisible();
      await expect(pop.getByTestId("telemetry-cpu")).toContainText("%");
      await expect(pop.getByTestId("telemetry-ram")).toContainText("GB");
      await expect(pop.getByTestId("telemetry-load")).toContainText("0.72");
      await expect(pop.getByTestId("telemetry-disk")).toContainText("%");
      await expect(pop.getByTestId("telemetry-ssh-host").first()).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(pop).toHaveCount(0);

      // 2. Settings › Accounts server quota watchdog toggle synced with bridge
      await page.getByTestId("me").locator("button").first().click();
      await expect(page.getByTestId("accounts-page")).toBeVisible();
      const watchToggle = page.getByTestId("server-watchdog-toggle");
      await expect(watchToggle).toBeVisible();
      await expect(watchToggle).toHaveAttribute("aria-checked", "false");
      await watchToggle.click();
      await expect(watchToggle).toHaveAttribute("aria-checked", "true");
      await expect(page.getByTestId("server-watchdog-threshold")).toBeVisible();

      // 3. TermChat Pending Queue: schedule prompt, discard, and 1-tap verified Send now
      await page.getByTestId("menu").click();
      await page.getByTestId(`session-${second.id}`).locator(".ss-open").click();
      await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [second.pty, MOBILE_IDLE] as const);
      await page.getByTestId("session-terminal-toggle").click();
      const chat = page.getByTestId("term-chat");
      await expect(chat).toBeVisible();

      const scope = await queueScope(page);
      await mock("term_queue.add", { session_id: scope, text: "queued verify prompt", scheduled_at: null });
      await mock("term_queue.add", { session_id: scope, text: "discard me later", scheduled_at: Date.now() + 3_600_000 });
      await page.getByTestId("session-terminal-toggle").click();
      await page.getByTestId("session-terminal-toggle").click();

      const pq = chat.getByTestId("term-pending-queue");
      await expect(pq).toBeVisible();
      await expect(pq.getByTestId("term-queue-item")).toHaveCount(2);
      await expect(pq.getByTestId("term-queue-scheduled-badge")).toHaveCount(1);
      await expect(pq.getByTestId("term-queue-ready-badge")).toHaveCount(1);

      // Discard the second (scheduled) item
      await pq.getByTestId("term-queue-discard").nth(1).click();
      await expect(pq.getByTestId("term-queue-item")).toHaveCount(1);

      // Verify nothing was auto-injected before clicking Send now, then 1-tap Send now delivers through getTermShare().send
      const beforeSendNow = (await writes(page, second.pty)).length;
      expect((await writes(page, second.pty)).join("")).not.toContain("queued verify prompt");
      await pq.getByTestId("term-queue-send-now").first().click();
      await expect.poll(async () => (await writes(page, second.pty)).slice(beforeSendNow).join(""), { timeout: 8000 }).toContain("queued verify prompt");

      // 4. Bot Chat Offline Outbox auto-flush on open connection
      await page.getByTestId("menu").click();
      await page.getByTestId("bot-kami").click();
      await offline(page, "offline queued bot hello");
      await reconnect(page);
      await expect(page.getByTestId("timeline")).toContainText("offline queued bot hello", { timeout: 8000 });
      await expect(page.getByTestId("bot-outbox-item")).toHaveCount(0);
      expect(await delivered()).toEqual([["kami", "offline queued bot hello"]]);

      // 5. Mobile sidebar: Activity/Name sort toggle + multi-select bulk close with active-work confirmation
      await page.getByTestId("menu").click();
      const mobTools = page.getByTestId("session-mobile-tools");
      await expect(mobTools).toBeVisible();
      await page.getByTestId("session-sort-name").click();
      await expect(page.getByTestId("session-sort-name")).toHaveAttribute("aria-pressed", "true");
      await page.getByTestId("session-sort-activity").click();
      await expect(page.getByTestId("session-sort-activity")).toHaveAttribute("aria-pressed", "true");

      // Enter multi-select mode, select both live sessions, verify active-work confirmation, then close individually
      await page.getByTestId("session-select-toggle").click();
      await page.getByTestId(`session-select-check-${first.id}`).check();
      await page.getByTestId(`session-select-check-${second.id}`).check();
      await page.getByTestId("session-bulk-close").click();
      await expect(page.getByTestId("session-bulk-confirm")).toBeVisible();
      await page.getByTestId("session-bulk-confirm-yes").click();
      await expect(page.getByTestId(`session-${first.id}`)).toHaveCount(0);
      await expect(page.getByTestId(`session-${second.id}`)).toHaveCount(0);
    });
  }

  test("desktop (>=700px): zero mobile-only UI regressions on Home and Sessions sidebar", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openApp(page);

    await openClaudeTerminal(page, "/home/you/code/desktop-app");
    // Mobile sidebar tools must NOT appear on desktop
    await expect(page.getByTestId("session-mobile-tools")).toHaveCount(0);

    // Home Quick Handoff bar is narrow-only and must NOT alter desktop Home
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", metaKey: true, shiftKey: true }));
    });
    await expect(page.getByTestId("home-quick-handoff")).toHaveCount(0);
    await expect(page.getByTestId("telemetry-trigger")).toHaveCount(0);
  });
});

test("phone telemetry never labels a late local reading as the selected peer, even on disconnect", async ({ page }) => {
  await mock("mock.reset");
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem("omher.mockPeers", JSON.stringify([{ id: "worker", host: "worker.example", label: "Worker" }]));
  });
  await openApp(page);
  const readings = await page.evaluateHandle(async () => {
    const store = (await import("/src/state/store.ts" as string)).getStore();
    const pending = new Map<string, (v: object) => void>();
    store.actions.systemTelemetry = (peer = "") => new Promise<object>(resolve => pending.set(peer, resolve));
    return {
      requested: (peer: string) => pending.has(peer),
      finish: (peer: string, value: number) => {
        pending.get(peer)!({ peer: peer || undefined, cpu_percent: value, load_1m: 1.5, mem_total_bytes: 0, disk_total_bytes: 0, uptime_s: 30 });
        pending.delete(peer);
      },
    };
  });
  await page.getByTestId("menu").click();
  await page.getByTestId("telemetry-trigger").click();
  await expect.poll(() => readings.evaluate(r => r.requested(""))).toBe(true);
  for (const id of ["telemetry-peer-worker", "telemetry-peer-local", "telemetry-refresh"]) {
    const control = page.getByTestId(id);
    await expect(control).toBeInViewport({ ratio: 1 });
    const bounds = await control.boundingBox();
    expect(Math.min(bounds!.width, bounds!.height)).toBeGreaterThanOrEqual(44);
  }
  await page.getByTestId("telemetry-peer-worker").click();
  await expect.poll(() => readings.evaluate(r => r.requested("worker"))).toBe(true);
  await readings.evaluate(r => r.finish("worker", 13));
  await expect(page.getByTestId("telemetry-cpu")).toHaveText("13%");
  await expect(page.getByTestId("telemetry-ssh-hosts")).toHaveCount(0);
  if (process.env.OMHER_SHOTS) await page.screenshot({ path: `${process.env.OMHER_SHOTS}/phone-telemetry.png` });
  await readings.evaluate(r => r.finish("", 89));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByTestId("telemetry-cpu")).toHaveText("13%");
  await page.getByTestId("telemetry-refresh").click();
  await expect.poll(() => readings.evaluate(r => r.requested("worker"))).toBe(true);
  await page.evaluate(() => (window as any).__omherPeerState("worker", { state: "reconnecting", attempt: 1 }));
  await expect(page.getByTestId("telemetry-offline")).toBeVisible();
  await readings.evaluate(r => r.finish("worker", 21));
  await expect(page.getByTestId("telemetry-metrics")).toHaveCount(0);
  await expect(page.getByTestId("telemetry-refresh")).toBeDisabled();
  await page.getByTestId("telemetry-peer-local").click();
  await expect.poll(() => readings.evaluate(r => r.requested(""))).toBe(true);
  await readings.evaluate(r => r.finish("", 55));
  await expect(page.getByTestId("telemetry-cpu")).toHaveText("55%");
  await page.evaluate(async () => {
    const store = (await import("/src/state/store.ts" as string)).getStore();
    store.dispatch({ type: "conn", status: "closed" });
    store.dispatch({ type: "conn", status: "open" });
  });
  await expect.poll(() => readings.evaluate(r => r.requested(""))).toBe(true);
  await expect(page.getByTestId("telemetry-metrics")).toHaveCount(0);
  await readings.evaluate(r => r.finish("", 67));
  await expect(page.getByTestId("telemetry-cpu")).toHaveText("67%");
  const popup = page.getByRole("dialog").filter({ has: page.getByTestId("telemetry-popover") });
  const lastHost = popup.getByTestId("telemetry-ssh-host").last();
  await lastHost.scrollIntoViewIfNeeded();
  await expect(lastHost).toBeInViewport({ ratio: 1 });
  expect(await popup.evaluate(el => getComputedStyle(el).overflowY)).toBe("auto");
  if (process.env.OMHER_SHOTS) await page.screenshot({ path: `${process.env.OMHER_SHOTS}/phone-telemetry-hosts.png` });
});
