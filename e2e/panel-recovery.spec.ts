import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import type { ShellHost } from "../src/terminal/host";

type Size = { id: number; cols: number; rows: number; channel?: number };
type PanelRelay = {
  id: number;
  channel: number;
  writes: string[];
  closes: [number, number?][];
  refused: Size[];
  resized: Size[];
  disconnect(): void;
  rejoin(channel?: number): void;
  release?: () => void;
};
declare global {
  interface Window { panelRelay: PanelRelay }
}

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function openPanel(page: Page, delayClose = false) {
  await mock("mock.reset");
  await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "mock" }));
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
  await page.evaluate(async delay => {
    // Reserve the first PTY for a different terminal. Pane keys are a separate sequence.
    (await import("/src/sessions/fg.ts" as string)).nextMockPty();
    const { getShellHost } = await import("/src/terminal/host.ts" as string);
    const host: ShellHost = getShellHost();
    const start = host.start.bind(host);
    const write = host.write.bind(host);
    const close = host.close.bind(host);
    let connected = true;
    const relay: PanelRelay = window.panelRelay = {
      id: 0, channel: 71, writes: [], closes: [], refused: [], resized: [],
      disconnect() {
        connected = false;
        window.dispatchEvent(new Event("omher-relay-down"));
        window.dispatchEvent(new Event("omher-relay-restored"));
      },
      rejoin(this: PanelRelay, channel = this.channel) {
        if (channel === this.channel) connected = true;
        window.dispatchEvent(new CustomEvent("omher-terminal-restored", { detail: { id: this.id, channel } }));
      },
    };
    host.start = async (...args) => {
      const shell = await start(...args);
      relay.id ||= shell.id;
      return { ...shell, localChannel: shell.id === relay.id ? relay.channel : 72 };
    };
    const binding = (target: Parameters<ShellHost["close"]>[0]) =>
      typeof target === "number" ? { id: target, channel: undefined } : { id: target.id, channel: target.localChannel };
    host.write = async (target, data, shield) => {
      const { id, channel } = binding(target);
      relay.writes.push(data);
      if (!connected || channel !== relay.channel) throw new Error("not attached");
      await write(id, data, shield);
    };
    host.close = async target => {
      const { id, channel } = binding(target);
      relay.closes.push([id, channel]);
      if (delay) {
        delay = false;
        await new Promise<void>(resolve => { relay.release = resolve; });
        throw new Error("reply lost");
      }
      if (id === relay.id ? !connected || channel !== relay.channel : channel !== 72) throw new Error("not attached");
      await close(id);
    };
    host.resize = async (target, cols, rows) => {
      const { id, channel } = binding(target);
      const size = { id, cols, rows, channel };
      if (!connected) {
        relay.refused.push(size);
        throw new Error("not attached");
      }
      relay.resized.push(size);
    };
  }, delayClose);
  await page.keyboard.press("Control+Backquote");
  await expect(page.getByTestId("termpanel-terminal").locator(".xterm-rows")).toContainText("login shell in");
  return page.evaluate(() => window.panelRelay.id);
}

test("rejected panel input warns the user and is never replayed", async ({ page }) => {
  await openPanel(page);
  const pane = page.getByTestId("termpanel-terminal");
  await pane.locator(".xterm-helper-textarea").focus();
  await page.evaluate(() => window.panelRelay.disconnect());
  await page.keyboard.press("x");
  await expect.poll(() => page.evaluate(() => window.panelRelay.writes)).toEqual(["x"]);
  await expect(page.getByRole("status").filter({ hasText: "Check the terminal before typing again" })).toBeVisible();
  await page.evaluate(() => window.panelRelay.rejoin());
  await page.keyboard.press("y");
  await expect(pane.locator(".xterm-rows")).toContainText("% y");
  expect(await page.evaluate(() => window.panelRelay.writes)).toEqual(["x", "y"]);
});

test("a delayed close failure leaves the original shell available for explicit retry", async ({ page }) => {
  const id = await openPanel(page, true);
  const close = page.getByTestId("termpanel-tab-close");
  await close.tap();
  await page.waitForFunction(() => !!window.panelRelay.release);
  await expect(page.getByTestId("termpanel")).toBeVisible();
  await page.getByTestId("termpanel-new").tap();
  await expect(page.getByTestId("termpanel-terminal").last().locator(".xterm-rows")).toContainText("login shell in");
  await page.evaluate(() => window.panelRelay.release!());
  const alert = page.getByTestId("termpanel").getByRole("alert");
  await expect(alert).toContainText("still be running");
  await page.evaluate(() => window.panelRelay.rejoin());
  expect(await page.evaluate(() => window.panelRelay.closes)).toEqual([[id, 71]]);
  await alert.getByRole("button", { name: /retry/i }).tap();
  await expect(page.getByTestId("termpanel-terminal")).toHaveCount(1);
  await expect(page.getByTestId("termpanel-terminal")).toHaveAttribute("data-pane", "2");
  expect(await page.evaluate(() => window.panelRelay.closes)).toEqual([[id, 71], [id, 71]]);
});

test("the last refused panel size waits for its own channel to rejoin", async ({ page }) => {
  const id = await openPanel(page);
  await page.evaluate(() => window.panelRelay.disconnect());
  await page.setViewportSize({ width: 480, height: 800 });
  const last = () => page.evaluate(() => window.panelRelay.refused.at(-1));
  await expect.poll(last).toBeDefined();
  const first = (await last())!;
  await page.setViewportSize({ width: 600, height: 800 });
  await expect.poll(async () => (await last())?.cols).toBeGreaterThan(first.cols);
  const { cols, rows } = (await last())!;
  await page.clock.install();
  await page.evaluate(() => {
    const relay = window.panelRelay;
    relay.resized.length = 0;
    relay.refused.length = 0;
    relay.rejoin(72);
  });
  await page.clock.fastForward(1000);
  expect(await last()).toBeUndefined();
  await page.evaluate(() => window.panelRelay.rejoin());
  await expect.poll(() => page.evaluate(() => window.panelRelay.resized)).toEqual([{ id, cols, rows, channel: 71 }]);
});

test("closing a split tab removes the confirmed shell and retries only the refused one", async ({ page }) => {
  const id = await openPanel(page);
  const panes = page.getByTestId("termpanel-terminal");
  await page.getByTestId("termpanel-split-right").tap();
  await expect(panes).toHaveCount(2);
  await expect(panes.last().locator(".xterm-rows")).toContainText("login shell in");
  await page.evaluate(() => window.panelRelay.disconnect());
  await page.getByTestId("termpanel-tab-close").tap();
  await expect(panes).toHaveCount(1);
  await expect(panes).toHaveAttribute("data-pane", "1");
  await page.evaluate(() => window.panelRelay.rejoin());
  await page.getByTestId("termpanel").getByRole("button", { name: /retry closing/i }).tap();
  await expect(page.getByTestId("termpanel")).toBeHidden();
  expect(await page.evaluate(() => window.panelRelay.closes)).toEqual([[id, 71], [id + 1, 72], [id, 71]]);
});

test("a delayed resize at rejoin cannot undo the next resize", async ({ page }) => {
  await openPanel(page);
  await page.evaluate(() => window.panelRelay.disconnect());
  await page.setViewportSize({ width: 480, height: 800 });
  await page.waitForFunction(() => window.panelRelay.refused.length > 0);
  await page.evaluate(async () => {
    const relay = window.panelRelay;
    relay.resized.length = 0;
    const host: ShellHost = (await import("/src/terminal/host.ts" as string)).getShellHost();
    const resize = host.resize.bind(host);
    host.resize = async (...args) => {
      if (!relay.release) await new Promise<void>(resolve => { relay.release = resolve; });
      await resize(...args);
    };
    relay.rejoin();
  });
  await page.waitForFunction(() => !!window.panelRelay.release);
  const result = await page.evaluate(async () => {
    const { resizeHold } = await import("/src/terminal/resizeHold.ts" as string);
    type Term = { cols: number; rows: number; resize(cols: number, rows: number): void };
    const [term] = (window as unknown as { __omherTerms: Set<Term> }).__omherTerms;
    const release = resizeHold.hold();
    const cols = term.cols - 4;
    term.resize(cols, term.rows);
    release();
    window.panelRelay.release!();
    await new Promise(requestAnimationFrame);
    return { cols, applied: window.panelRelay.resized.map(size => size.cols) };
  });
  expect(result.applied.at(-1)).toBe(result.cols);
});
