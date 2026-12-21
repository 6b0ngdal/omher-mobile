// Bongdal Pocket's phone page as an installed app (src/lib/notify.ts, notifyClick.ts, power.ts, src/app/badge.ts):
// 1. a notification goes through the service worker's registration (Android Chrome has no `new Notification`) and
//    carries its bot, its click id and `/?omherBot=<bot>`; the worker's `omher:notification-click` message
//    (remote/pwa/sw.js) runs that click, which opens the bot;
// 2. a page the worker opened at `/?omherBot=<bot>` opens that bot once and drops the query;
// 3. the app icon's badge is the phone's own (`navigator.setAppBadge`), never the server's Dock;
// 4. the phone's screen stays on while a bot works (screen wake lock), never the server's power assertion.
// The desktop window (no relay address) does none of this: notes through `Notification`, the Dock badge and the
// shell's power call as before.
import { expect, test, type Page } from "@playwright/test";
import { chatFromHome } from "./phone-chat";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);
const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } as const;

async function mock(op: string, params: Record<string, unknown> = {}): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  await new Promise<void>((res) => {
    ws.onmessage = () => res();
    ws.send(JSON.stringify({ id: "p1", op, ...params }));
  });
  ws.close();
}

/** Records every way a note, a badge or a wake lock could leave the page. `onPhone`: the relay's address is set, as
 *  remote/phone.js sets it before the app loads. */
async function open(page: Page, onPhone: boolean, path = "/") {
  await page.addInitScript((relay) => {
    const w = window as any;
    if (relay) w.__OMHER_RELAY__ = "wss://omher.example/relay";
    w.__omherPowerTiming = { poll: 150, quiet: 800 };
    w.__pageNotes = [];
    w.__swNotes = [];
    w.__swListeners = [];
    w.__appBadge = [];
    w.__wake = [];
    class FakeNotification {
      static permission = "granted";
      static requestPermission = async () => "granted";
      onclick: null | (() => void) = null;
      constructor(title: string, opts: { body?: string } = {}) {
        w.__pageNotes.push({ title, body: opts.body, n: this });
      }
      close() {}
    }
    w.Notification = FakeNotification;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: async () => ({
          showNotification: async (title: string, o: { body?: string; tag?: string; data?: unknown }) => void w.__swNotes.push({ title, body: o.body, data: o.data }),
        }),
        addEventListener: (t: string, f: (e: { data: unknown }) => void) => t === "message" && w.__swListeners.push(f),
        register: async () => ({}),
      },
    });
    Object.assign(navigator, {
      setAppBadge: async (n: number) => void w.__appBadge.push(n),
      clearAppBadge: async () => void w.__appBadge.push(0),
    });
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: {
        request: async (type: string) => {
          const s = { type, released: false, release: async () => void (s.released = true), addEventListener() {} };
          w.__wake.push(s);
          return s;
        },
      },
    });
    localStorage.setItem("omher.roster", JSON.stringify(["kami", "friren"]));
  }, onPhone);
  await page.goto(path);
  await expect(page.getByTestId("bot-kami")).toHaveCount(1);
}

const seen = (page: Page) =>
  page.evaluate(() => {
    const w = window as any;
    return {
      page: w.__pageNotes.map((n: any) => ({ title: n.title, body: n.body })),
      sw: w.__swNotes.map((n: any) => ({ title: n.title, body: n.body, data: n.data })),
      appBadge: [...w.__appBadge],
      dock: w.__omherBadge,
      wake: w.__wake.map((s: any) => ({ type: s.type, released: s.released })),
    };
  });

/** The service worker's message on a notification click (remote/pwa/sw.js `CLICK_MESSAGE`). */
const swClick = (page: Page, data: { click: string | null; bot: string }) =>
  page.evaluate((d) => (window as any).__swListeners.forEach((f: (e: { data: unknown }) => void) => f({ data: { type: "omher:notification-click", ...d } })), data);

const powerCalls = (page: Page) =>
  page.evaluate(() => (((window as any).__omherSessionCalls ?? []) as { op: string; busy?: boolean }[]).filter((c) => c.op === "power.busy").map((c) => c.busy));

const botTurn = (running: boolean) =>
  mock("mock.emit", { events: ["kami", "friren", "default", "omh-tui"].map((bot) => ({ event: "bot.status", bot, status: "online", running })) });

test.beforeEach(async () => {
  await mock("mock.reset");
});

test.describe("Bongdal Pocket as an installed app", () => {
  test.use(phone);

  test("a note goes through the service worker, and its click opens its bot", async ({ page }) => {
    await open(page, true);
    await chatFromHome(page);
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    await mock("mock.watchRun", { bot: "friren", name: "deploys", kind: "hit", text: "**Deploy failed** on main" });
    await expect.poll(async () => (await seen(page)).sw.length).toBe(1);
    const s = await seen(page);
    expect(s.page).toEqual([]);
    expect(s.sw[0]).toMatchObject({ title: "Bongdal Pocket", body: "Open the app to see the update." });
    expect(JSON.stringify(s.sw[0].data)).not.toMatch(/deploys|deploy failed|on main/i);
    expect(s.sw[0].data).toMatchObject({ bot: "friren", url: "/?omherBot=friren" });
    const click = (s.sw[0].data as { click: string }).click;
    expect(typeof click).toBe("string");
    await swClick(page, { click, bot: "friren" });
    await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
  });

  test("a click whose action this page no longer holds still opens its bot", async ({ page }) => {
    await open(page, true);
    await chatFromHome(page);
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    await swClick(page, { click: "n999", bot: "friren" });
    await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
  });

  test("a page opened at ?omherBot= opens that bot once and drops the query", async ({ page }) => {
    await open(page, true, "/?omherBot=friren");
    await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
    expect(new URL(page.url()).search).toBe("");
  });

  test("the badge is the phone's own icon badge, not the server's Dock", async ({ page }) => {
    await open(page, true);
    await mock("mock.watchRun", { bot: "friren", name: "deploys", kind: "hit", text: "Deploy failed" });
    await expect.poll(async () => (await seen(page)).appBadge.at(-1)).toBe(1);
    expect((await seen(page)).dock).toBeUndefined();
  });

  test("a bot's turn keeps the phone's screen on until it ends", async ({ page }) => {
    await open(page, true);
    await expect.poll(async () => (await seen(page)).wake).toEqual([{ type: "screen", released: false }]);
    await botTurn(false);
    await expect.poll(async () => (await seen(page)).wake, { timeout: 8_000 }).toEqual([{ type: "screen", released: true }]);
    expect(await powerCalls(page)).toEqual([]);
  });
});

test("the desktop window keeps its own notes, Dock badge and power call", async ({ page }) => {
  await open(page, false, "/?omherBot=friren");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await mock("mock.watchRun", { bot: "friren", name: "deploys", kind: "hit", text: "Deploy failed" });
  await expect.poll(async () => (await seen(page)).page).toEqual([{ title: "Friren · deploys", body: "Deploy failed" }]);
  await expect.poll(async () => (await seen(page)).dock).toBe(1);
  await expect.poll(() => powerCalls(page)).toEqual([true]);
  const s = await seen(page);
  expect(s.sw).toEqual([]);
  expect(s.appBadge).toEqual([]);
  expect(s.wake).toEqual([]);
  expect(await page.evaluate(() => (window as any).__swListeners.length)).toBe(0);
});
