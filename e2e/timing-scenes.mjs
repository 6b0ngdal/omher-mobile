import { expect } from "@playwright/test";
import { network } from "../scripts/first-run/timing.mjs";
import { installProbe } from "./timing-probe.mjs";
import { mock } from "./mock-call";

const id = key => `[data-testid="${key}"]`;
const viewport = { width: 390, height: 844 };
export async function device(browser, reducedMotion) {
  const context = await browser.newContext({
    viewport, reducedMotion, locale: "ko-KR", isMobile: true, hasTouch: true, deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", network);
  await page.addInitScript(installProbe);
  const errors = [];
  page.on("pageerror", e => {
    console.log("fixture error", e.message.slice(0, 130), e.stack?.split("\n")[1]?.slice(0, 120));
    errors.push(e.name);
  });
  page.on("request", r => {
    const url = new URL(r.url());
    if (url.protocol.startsWith("http") && url.hostname !== "127.0.0.1") errors.push("nonlocal");
  });
  return { context, page, cdp, errors };
}

export async function measure(page, probe, action) {
  await page.evaluate(p => window.timing.arm(p), probe);
  await action();
  return page.evaluate(() => window.timing.finish());
}

export async function tap(page, probe) {
  await page.locator(probe.source).tap({ trial: true });
  const { x, y } = await page.locator(probe.source).evaluate(el => {
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) throw new RangeError(`Covered: ${el.dataset.testid}`);
    return { x, y };
  });
  return measure(page, { ...probe, event: "pointerdown" }, () => page.touchscreen.tap(x, y));
}

async function load(page, origin) {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.getByTestId("bot-default").waitFor({ state: "attached" });
  return page.evaluate(() => window.timing.startup());
}

export async function cadence(page) {
  const periods = await page.evaluate(async () => {
    // Let navigation hand the frame clock over before taking a fixed window.
    await new Promise(requestAnimationFrame);
    const stamps = [];
    for (let i = 0; i <= 12; i++) stamps.push(await new Promise(requestAnimationFrame));
    return stamps.slice(1).map((s, i) => s - stamps[i]);
  });
  expect(periods.every(n => Number.isFinite(n) && n > 0)).toBe(true);
  return { periods, hz: 1000 / [...periods].sort((a, b) => a - b)[5] };
}

async function enter(page) {
  await page.getByTestId("phone-open").waitFor();
  await expect(page.getByTestId("home-bot-row")).toHaveCount(0);
  const sample = await tap(page, { scene: "enter", source: id("phone-open"), destination: id("home-bot-row") });
  await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
  await expect(page.getByTestId("home-bot-row").first()).toBeEnabled();
  return sample;
}

async function switchBots(page) {
  const rapid = [];
  for (const target of ["bot-omh-tui", "bot-default", "bot-omh-tui"]) {
    await page.getByTestId("menu").tap();
    const current = `${id(target)}[aria-current="true"]`;
    const sample = await tap(page, {
      scene: "rapid", source: id(target), current,
      destination: `${id("window")}:not(.drawer-open) ${id("composer")}`,
    });
    await expect(page.locator(current)).toHaveCount(1);
    rapid.push(sample);
  }
  return { switches: rapid.length, observations: rapid,
    gaps: rapid.flatMap(s => s.gaps), motion: rapid.flatMap(s => s.motion),
    hidden: rapid.reduce((n, s) => n + s.hidden, 0),
    first: Math.max(...rapid.map(s => s.first)), ready: Math.max(...rapid.map(s => s.ready)),
    stable: Math.max(...rapid.map(s => s.stable)) };
}

// Correction pass: do not replay startup, terminal, keyboard, copy, scroll
// or the remaining navigation measurements. Use a fresh first-visit context.
export async function focused(phone, client, control) {
  const { page } = client;
  const el = key => page.getByTestId(key);
  await mock("mock.reset");
  await page.goto(phone.origin, { waitUntil: "domcontentloaded" });
  await el("phone-open").waitFor();
  await el("bot-default").waitFor({ state: "attached" });
  if (control) {
    await expect(page.evaluate(() => window.timing.arm({ scene: "enter", destination: '[data-testid="menu"]' })))
      .rejects.toThrow("Preexisting destination: enter");
  }
  const home = await enter(page);
  await el("menu").tap();
  await el("bot-default").tap();
  await expect(el("bot-default")).toHaveAttribute("aria-current", "true");
  await el("composer").fill("한");
  await el("composer").blur();
  if (control) {
    await expect(page.evaluate(() => window.timing.arm({ scene: "back", destination: '[data-testid="composer"]' })))
      .rejects.toThrow("Preexisting destination: back");
    await el("menu").tap();
    await expect(page.evaluate(() => window.timing.arm({
      scene: "rapid", destination: ".window:not(.drawer-open) [data-testid=composer]",
      current: '[data-testid="bot-default"][aria-current="true"]',
    }))).rejects.toThrow("Already selected: rapid");
    await el("nav-settings").tap();
    await el("settings-nav-general").waitFor();
    await expect(el("composer")).toHaveCount(0);
    await page.goBack();
    await expect(el("composer")).toHaveValue("한");
  }
  const rapid = await switchBots(page);
  expect(client.errors).toEqual([]);
  return { enter: home, rapid };
}

export async function journey(phone, client) {
  const { page, cdp } = client;
  const samples = {};
  const el = key => page.getByTestId(key);
  const press = async (scene, from, to) => {
    samples[scene] = await tap(page, { scene, source: id(from), destination: id(to) });
  };
  await mock("mock.reset");
  samples.new = await load(page, phone.origin);
  samples.enter = await enter(page);
  await page.goto("about:blank");
  samples.return = await load(page, phone.origin);
  await expect(el("phone-welcome")).toHaveCount(0);
  const { periods, hz } = await cadence(page);
  await press("drawer", "menu", "bot-default");
  await press("sheet", "bot-add", "addbot-new");
  await page.goBack();
  await el("addbot-new").waitFor({ state: "hidden" });
  await press("bot", "bot-default", "composer");
  await expect(el("bot-default")).toHaveAttribute("aria-current", "true");
  await el("composer").tap();
  samples.keyboard = await measure(page, { scene: "keyboard", destination: id("composer") },
    () => page.setViewportSize({ width: 390, height: 530 }));
  const compose = await measure(page, { scene: "compose", event: "compositionstart", destination: id("composer") }, async () => {
    for (const text of ["ㅎ", "하", "한"]) {
      await cdp.send("Input.imeSetComposition", { text, selectionStart: 1, selectionEnd: 1 });
    }
    await cdp.send("Input.insertText", { text: "한" });
  });
  samples.compose = { ...compose, composed: await el("composer").inputValue() === "한" };
  await page.setViewportSize(viewport);
  await el("composer").blur();
  await el("menu").tap();
  await press("settings", "nav-settings", "settings-nav-general");
  await expect(el("composer")).toHaveCount(0);
  samples.back = await measure(page, { scene: "back", destination: id("composer") },
    () => page.evaluate(() => history.back()));
  await expect(el("composer")).toHaveValue("한");

  samples.rapid = await switchBots(page);
  await el("menu").tap();
  await el("bot-default").tap();
  await expect(el("composer")).toHaveValue("한");

  await el("menu").tap();
  await el("session-new").tap();
  await el("session-agent-grok").tap();
  if (await el("session-go").isVisible()) await el("session-go").tap();
  const screen = page.locator(".xterm-rows");
  await expect(screen).toContainText("READY731", { timeout: 12000 });
  await expect(el("tkey-int")).toBeInViewport();
  await el("tkey-int").tap({ trial: true });
  phone.pump();
  await expect(screen).toContainText("row-");
  const interrupt = await tap(page, { scene: "interrupt", source: id("tkey-int"), destination: id("tkey-int") });
  await expect(screen).toContainText("row-20000", { timeout: 15000 });
  samples.interrupt = { ...interrupt, ...phone.receipt() };
  expect(samples.interrupt.during).toBeLessThan(20000);
  expect(client.errors).toEqual([]);
  return { samples, hz, periods };
}

// Keep this expensive document mounted: measure scrolling, not parsing a
// transcript 30 times. Reset its viewport before every measured gesture.
export async function transcript(phone, client) {
  const { page } = client;
  await mock("mock.reset");
  await mock("mock.clearHistory", { bot: "omh-tui" });
  await mock("mock.watchQueued", { bot: "omh-tui", name: "fixture", n: 5000 });
  await load(page, phone.origin);
  await page.getByTestId("phone-open").tap();
  await page.getByTestId("menu").tap();
  await page.getByTestId("bot-omh-tui").tap();
  const timeline = page.getByTestId("timeline");
  const rows = timeline.locator(".row[data-turn-id]");
  await expect(rows).toHaveCount(5000, { timeout: 90000 });
  await expect(rows.first()).toContainText("match 1");
  await expect(rows.last()).toContainText("match 5000");
  return async () => {
    await page.bringToFront();
    await timeline.evaluate(node => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
    await expect(rows.last()).toBeInViewport();
    const messages = await rows.count();
    await page.mouse.move(160, 300);
    return { messages, ...await measure(page,
      { scene: "scroll", source: id("timeline"), destination: id("timeline") },
      async () => {
        for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -420);
      }) };
  };
}
