// Small phone fixes from the owner's tree (U16 of the parity audit), each checked on a phone and, where the part is
// shared with the desktop window, that the desktop is as before:
// a. a closed terminal's undo toast hangs under the page header on a phone, never over the message box (3afbc17b2d);
//    a desktop keeps it at the bottom right;
// c. a picture opened full size pinches and double-taps to zoom on a phone (acf04003c9); a desktop click still closes;
// d. the Kanban board shows one column at a time under column tabs on a phone (9243b5e4b4); a desktop keeps columns;
// e. a peer's localhost link on the phone page offers the `ssh -L` command to copy (dbf70fcf11, c0784ee40c);
// g. a subagent's session opens as a full-screen sheet on a phone (9243b5e4b4); a desktop keeps it under its card;
// and the + menu names the account an agent signs in as in Korean ("{name} 계정"), not in English.
import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./term-find-helpers";
import { closeFromSidebar } from "./split-drag-helpers";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);
const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } as const;
type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function mock(op: string, params: Record<string, unknown> = {}): Promise<any> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  const reply = await new Promise<any>((res) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === "pf1") res(msg);
    };
    ws.send(JSON.stringify({ id: "pf1", op, ...params }));
  });
  ws.close();
  expect(reply.ok, JSON.stringify(reply)).toBe(true);
  return reply.result;
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

// ---- a. the undo toast -------------------------------------------------------------------------------------------

type Sessions = { startTerminal(a: string, cwd: string): string };
async function shell(page: Page, cwd: string): Promise<string> {
  const id = await page.evaluate((c) => (window as unknown as { __omherSessions: Sessions }).__omherSessions.startTerminal("shell", c), cwd);
  await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("login shell in");
  return id;
}

test("a closed terminal's undo toast: bottom right on a desktop, under the header on a phone, never over the message box", async ({ page }) => {
  test.setTimeout(90_000);
  await openApp(page);
  await page.evaluate(() => void ((window as unknown as { __omherCloseGraceMs: number }).__omherCloseGraceMs = 10_000));
  await page.setViewportSize({ width: 1280, height: 820 });
  const a = await shell(page, "/home/you/code/web-app");
  const d = await shell(page, "/home/you/code/docs");
  await page.getByTestId("bot-kami").click();
  const box = page.locator('main [data-testid="composer"]:visible').first();

  // the desktop, as before: the column ends 16px from the window's bottom right
  await closeFromSidebar(page, a);
  const desk = page.getByTestId(`close-toast-${a}`);
  await expect(desk).toBeVisible();
  const t1 = (await desk.boundingBox())!;
  expect(Math.round(1280 - (t1.x + t1.width))).toBe(16);
  expect(Math.round(820 - (t1.y + t1.height))).toBe(16);
  expect(await page.getByTestId("close-toasts").getAttribute("style")).toBeNull();
  await desk.getByTestId("close-toast-undo").click();
  await expect(desk).toHaveCount(0);

  // a phone: closed from the drawer, the bot's chat chosen in it again
  await page.setViewportSize({ width: 412, height: 915 });
  await page.getByTestId("menu").click();
  await page.waitForTimeout(350);
  await closeFromSidebar(page, d);
  await page.getByTestId("bot-kami").click();
  await page.waitForTimeout(350);
  await expect(box).toBeVisible();
  const toast = page.getByTestId(`close-toast-${d}`);
  await expect(toast).toBeVisible();
  // the page under it changed after the close (the drawer's chosen chat): within the countdown's next tick the toast
  // stands under that page's header
  const head = (await page.locator("main .head").first().boundingBox())!;
  await expect.poll(async () => (await toast.boundingBox())!.y, { timeout: 3000 }).toBeGreaterThanOrEqual(head.y + head.height);
  const t = (await toast.boundingBox())!;
  const c = (await box.boundingBox())!;
  expect(overlaps(t, c), `toast ${JSON.stringify(t)} over the message box ${JSON.stringify(c)}`).toBe(false);
  for (const b of await page.locator("main .head button:visible").all()) {
    const r = await b.boundingBox();
    if (r) expect(overlaps(t, r), `toast over a header button ${JSON.stringify(r)}`).toBe(false);
  }
  expect(t.y).toBeLessThan(915 / 3);
  expect(t.x).toBeGreaterThanOrEqual(0);
  expect(t.x + t.width).toBeLessThanOrEqual(412);
});

// ---- c. the picture ----------------------------------------------------------------------------------------------

const scale = (page: Page) => page.getByTestId("lightbox").locator("img").evaluate((e) => (e as HTMLElement).style.transform);

test.describe("on a phone", () => {
  test.use(phone);

  test("a picture opened full size: a double tap zooms in and back, two fingers pinch it, one tap closes it", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-default").click();
    await page.getByTestId("timeline").getByTestId("media-image").first().click();
    const lb = page.getByTestId("lightbox");
    await expect(lb).toBeVisible();
    expect(await lb.evaluate((e) => getComputedStyle(e).touchAction)).toBe("none");
    const img = lb.locator("img");
    // a double tap: zoomed, still open; again: back to its size
    await img.dblclick();
    await expect.poll(() => scale(page)).toBe("scale(2.5)");
    await expect(lb).toBeVisible();
    await img.dblclick();
    await expect.poll(() => scale(page)).toBe("scale(1)");
    // two fingers moving apart: larger, never past 4x
    const r = (await img.boundingBox())!;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const cdp = await page.context().newCDPSession(page);
    const pts = (d: number) => [
      { x: cx - d, y: cy },
      { x: cx + d, y: cy },
    ];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(20) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(40) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(60) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => scale(page)).toBe("scale(3)");
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(10) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(100) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => scale(page)).toBe("scale(4)");
    await expect(lb).toBeVisible();
    // one tap closes it, once no second tap comes
    await img.click();
    await expect(lb).toHaveCount(0);
  });

  test("Tasks › Items › All bots: one column at a time under column tabs, opening on Needs you", async ({ page }) => {
    const NOW = Math.floor(Date.now() / 1000);
    const task = (id: string, title: string, status: string, assignee: string, over: Record<string, unknown> = {}) => ({
      id, title, status, assignee, lane: "queued", evidence: "not run", parents: [], children: [],
      created_at: NOW - 3600, updated_at: NOW - 600, started_at: null, completed_at: null, runs: 0, retry_pending: false, contract: null, worker: null, ...over,
    });
    const tasks = [
      task("t_1a2b3c02", "Draft the release notes", "todo", "kami"),
      task("t_1a2b3c05", "Build the board view", "running", "kami", { lane: "running", evidence: "running" }),
      task("t_1a2b3c06", "Pick the bucket region", "blocked", "kami", { lane: "blocked", evidence: "blocked", block_reason: "Seoul or Tokyo?", block_reason_source: "blocked", block_kind: "needs_input" }),
      task("t_1a2b3c09", "Pin the boundary rule", "done", "kami", { lane: "done", evidence: "verified", completed_at: NOW - 300 }),
    ];
    await mock("mock.board", { board: { state: "ok", board: "default", boards: ["default"], hermes_version_ok: true, min: "0.23.5", dispatcher_presence: "observed", selection_capped: false, tasks } });
    await page.addInitScript(() => localStorage.removeItem("omher.tasks"));
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.getByTestId("tasks-open").click();
    await page.getByTestId("tasks-scope-items").click();
    await page.getByTestId("items-view-all").click();
    const tabs = page.getByTestId("kv-col-tabs");
    await expect(tabs).toBeVisible();
    await expect(page.getByTestId("kv-cols")).toHaveCount(0);
    expect(await tabs.getByRole("tab").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")))).toEqual(
      ["triage", "todo", "ready", "running", "blocked", "review", "done"].map((c) => `kv-col-tab-${c}`),
    );
    await expect(page.getByTestId("kv-col-tab-blocked")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("kv-col-tab-blocked").locator(".kv-col-n")).toHaveText("1");
    // one column shown, the whole width of the screen
    await expect(page.locator(".kv-col")).toHaveCount(1);
    await expect(page.getByTestId("kv-col-blocked").getByTestId("kv-card-t_1a2b3c06")).toBeVisible();
    const col = (await page.getByTestId("kv-col-blocked").boundingBox())!;
    expect(col.width).toBeGreaterThan(412 - 2 * 12 - 2);
    expect(col.x + col.width).toBeLessThanOrEqual(412);
    // another tab: its column in place of the first
    await page.getByTestId("kv-col-tab-done").click();
    await expect(page.getByTestId("kv-col-tab-done")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("kv-col-done").getByTestId("kv-card-t_1a2b3c09")).toBeVisible();
    await expect(page.getByTestId("kv-col-blocked")).toHaveCount(0);
    // the row of tabs scrolls sideways inside the screen, never past it
    const row = await tabs.evaluate((e) => ({ x: e.getBoundingClientRect().right, ox: getComputedStyle(e).overflowX }));
    expect(row.x).toBeLessThanOrEqual(412);
    expect(row.ox).toBe("auto");
  });

  test("a subagent's session opens as a full-screen sheet; its Close-chat button closes it", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("composer")).toBeVisible();
    await page.getByTestId("composer").fill("/delegate two lookups");
    await page.getByTestId("send").click();
    const card = page.getByTestId("fanout-card");
    await expect(card.getByTestId("subagent-row")).toHaveCount(2);
    await card.getByTestId("subagent-chat").first().click();
    const sheet = page.getByTestId("subagent-chat-view");
    await expect(sheet).toBeVisible();
    // on <body>, not inside the card, over the whole screen
    expect(await sheet.evaluate((e) => e.parentElement === document.body)).toBe(true);
    await expect(card.getByTestId("subagent-chat-view")).toHaveCount(0);
    const r = (await sheet.boundingBox())!;
    expect([Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]).toEqual([0, 0, 412, 915]);
    await expect(sheet.getByTestId("agent-chat")).toBeVisible();
    await sheet.getByTestId("agent-chat-full").click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("composer")).toBeVisible();
  });
});

test("a desktop window keeps them as before: a click closes the picture, a subagent's chat opens under its card", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await page.getByTestId("bot-default").click();
  await page.getByTestId("timeline").getByTestId("media-image").first().click();
  const lb = page.getByTestId("lightbox");
  await expect(lb).toBeVisible();
  await lb.locator("img").click();
  await expect(lb).toHaveCount(0);

  await page.getByTestId("composer").fill("/delegate two lookups");
  await page.getByTestId("send").click();
  const card = page.getByTestId("fanout-card");
  await expect(card.getByTestId("subagent-row")).toHaveCount(2);
  await card.getByTestId("subagent-chat").first().click();
  await expect(card.getByTestId("subagent-chat-view")).toBeVisible();
  await expect(card.getByTestId("subagent-chat-view")).toHaveClass("sa-chatw");
  await expect(card.getByTestId("agent-chat-full")).toHaveCount(0);
});

// ---- e. a peer's localhost link on the phone page ------------------------------------------------------------------

test("the phone page offers the ssh -L command for a peer's localhost link in place of Open and Open here", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("omher.mockPeers"));
  await page.reload();
  await page.getByRole("button", { name: "Add a bot" }).click();
  await page.getByTestId("addbot-ssh").click();
  const card = page.getByTestId("peer-card");
  await card.getByTestId("peer-host").fill("demo@host.example");
  await card.getByTestId("peer-label").fill("Mac mini");
  await card.getByTestId("peer-check").click();
  await expect(card.getByTestId("peer-found")).toBeVisible();
  await card.getByTestId("peer-connect").click();
  await expect(card).toHaveCount(0);
  await page.locator(`button.bot[data-testid$=":mini"]`).click();
  await mock("mock.emit", { events: [{ event: "turn.start", bot: "mac-mini:mini" }, { event: "message", bot: "mac-mini:mini", id: `pf-${Date.now()}`, text: "The dev server is up: http://localhost:5173/app" }, { event: "turn.end", bot: "mac-mini:mini", outcome: "done" }] });
  const bubble = page.getByTestId("bubble-bot").filter({ hasText: "The dev server is up" }).last();
  await expect(bubble).toBeVisible();

  // the desktop page, as before: Open and Open here
  await bubble.locator('a[href="http://localhost:5173/app"]').click();
  const ask = page.getByTestId("fwd-ask");
  await expect(ask.getByTestId("fwd-open")).toBeVisible();
  await expect(ask.getByTestId("fwd-here")).toBeVisible();
  await expect(ask.getByTestId("fwd-copy-ssh")).toHaveCount(0);
  await ask.getByTestId("fwd-cancel").click();

  // the phone page (remote/phone.js sets the relay's address): the ssh line to copy, by the computer's host
  await page.evaluate(() => void ((window as unknown as { __OMHER_RELAY__: string }).__OMHER_RELAY__ = "wss://omher.example/relay"));
  await bubble.locator('a[href="http://localhost:5173/app"]').click();
  await expect(ask.getByTestId("fwd-open")).toHaveCount(0);
  await expect(ask.getByTestId("fwd-here")).toHaveCount(0);
  const copy = ask.getByTestId("fwd-copy-ssh");
  await expect(copy).toHaveText("ssh -L 5173:127.0.0.1:5173 demo@host.example");
  await copy.click();
  await expect(copy).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("ssh -L 5173:127.0.0.1:5173 demo@host.example");
  await expect(ask.getByTestId("fwd-copy-failed")).toHaveCount(0);
});

// ---- the + menu's account, in Korean -------------------------------------------------------------------------------

test("the + menu names the account a new session uses in Korean", async ({ page }) => {
  await mock("accounts.add", { cli: "claude", label: "" });
  await mock("mock.accounts", { cli: "claude", signed_in: { id: "account-2", email: "work@example.com" } });
  await mock("accounts.set_active", { cli: "claude", account: "account-2" });
  await mock("accounts.set_active", { cli: "codex", account: "work" });
  await page.addInitScript(() => {
    localStorage.setItem("omher.lang", "ko");
    (window as unknown as { __omherMockAgents: string[] }).__omherMockAgents = ["claude", "codex", "omh", "grok"];
  });
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await page.getByTestId("session-new").click();
  const menu = page.getByTestId("session-menu");
  await expect(menu.getByTestId("session-account-claude")).toHaveText("work@… 계정");
  await expect(menu.getByTestId("session-account-codex")).toHaveText("Work 계정");
});
