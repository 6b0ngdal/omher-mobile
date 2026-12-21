// Checks that a phone can install the remote web page: the web server on the built page (pnpm build), with
// no app behind it, and a phone-sized Chromium that asks Chrome itself whether the page is installable.
// Not part of `pnpm test`: it starts a browser.
//
//   node remote/pwa-e2e.mjs            (port: OMHER_PORT, default 7507)
//
// With OMHER_MOCK_PORT set to a running e2e/mock-bridge.mjs, the page's bridge is that mock, so the app comes
// up past its bridge gate and the safe-area check measures the phone's own header; without it, the gate.
// The mock run also delivers a synthetic push to the installed worker and clicks it after a reconnect.
//
// Exits 0 when every check passes. Leaves nothing running.
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { decryptWebPushPayload } from "./push.mjs";
import { startServer } from "./server.mjs";

const require = createRequire(import.meta.url);
const { chromium, devices, expect } = require("@playwright/test");
const HERE = path.dirname(new URL(import.meta.url).pathname);
const port = Number(process.env.OMHER_PORT || 7507);
const origin = `http://127.0.0.1:${port}`;
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(ok ? "PASS" : "FAIL", name, detail); };

const mock = process.env.OMHER_MOCK_PORT;
const bridgeOf = mock ? async () => `ws://127.0.0.1:${mock}/?token=e2e` : undefined;
const hostToken = crypto.randomBytes(16).toString("hex");
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "omher-pwa-state-"));
const subscriber = crypto.createECDH("prime256v1");
const keys = { p256dh: subscriber.generateKeys("base64url"), auth: crypto.randomBytes(16).toString("base64url") };
const approvals = [];
const pushOpts = {
  pushHosts: ["push.example"], askDelayMs: 0,
  transport: async (_url, { body }) => {
    const note = JSON.parse(decryptWebPushPayload(body, subscriber.getPrivateKey(), Buffer.from(keys.auth, "base64url")));
    if (note.kind === "permission") approvals.push(note);
    return { status: 201 };
  },
};
const server = await startServer({ port, dist: path.join(HERE, "..", "dist"), stateDir, origin, bridgeOf, phoneToken: crypto.randomBytes(16).toString("hex"), hostToken, pushOpts });
// With the mock bridge, a stand-in for the server's app on the relay: the bridge is ready, the server is
// local, and every other Tauri call answers null.
const HOST_ANSWERS = { bridge_status: { state: "ready" }, remote_status: { mode: "local" } };
let host = null;
if (mock) {
  host = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${hostToken}&role=host`);
  host.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === "inv") host.send(JSON.stringify({ t: "res", p: m.p, id: m.id, ok: HOST_ANSWERS[m.cmd] ?? null }));
  };
  await new Promise((r) => (host.onopen = r));
}
// A persistent profile: Chrome calls a throwaway (incognito) profile not installable. The "chromium" channel
// is the full browser: the default headless shell answers getInstallabilityErrors with [] for any page.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "omher-pwa-"));
const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
const context = await chromium.launchPersistentContext(profile, { ...phone, headless: true, channel: "chromium" });
// Chrome's verdict, after it has had time to fetch the manifest and icons.
async function installErrorsOf(cdp) {
  let errors;
  for (let i = 0; i < 20; i++) {
    ({ installabilityErrors: errors } = await cdp.send("Page.getInstallabilityErrors"));
    if (errors.length === 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return errors;
}

async function checkPush(page) {
  const { push } = server;
  const answers = [];
  const answer = async (op, params) => { answers.push({ op, ...params }); };
  const device = { endpoint: "https://push.example/device", keys, lang: "en" };
  push.subscribe(device);
  push.setDeviceDetails({ ...device, ...push.deviceStatus(device), details: true });
  push.setBridgeCaller(answer);
  await context.grantPermissions(["notifications"], { origin });
  await page.evaluate(() => {
    localStorage.setItem("omher.onboarded", "1");
    localStorage.setItem("omher.roster", JSON.stringify(["kami", "friren"]));
  });
  await page.goto("about:blank");
  const [worker] = context.serviceWorkers();
  const request = { event: "approval.request", bot: "friren", request_id: "one", command: "first", choices: ["once", "deny"] };
  push.handleBridgeEvent(request);
  await expect.poll(() => approvals.length).toBe(1);
  const deliver = note => worker.evaluate(async note => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const event = new PushEvent("push", { data: JSON.stringify(note) });
    // Synthetic events have no browser-managed lifetime.
    const pending = [];
    event.waitUntil = task => pending.push(task);
    self.dispatchEvent(event);
    await Promise.all(pending);
    const [n] = await self.registration.getNotifications({ tag: note.tag });
    return { windows: clients.length, body: n?.body, bot: n?.data.bot, action: n?.actions[0]?.action };
  }, note);
  const shown = await deliver(approvals[0]);
  check("the worker shows the approval while no app window is open",
    shown.windows === 0 && shown.body === request.command && shown.bot === request.bot && shown.action === "once");

  push.setBridgeCaller(null);
  push.setBridgeCaller(answer);
  push.handleBridgeEvent({ ...request, command: "second" });
  await expect.poll(() => approvals.length).toBe(2);
  const [old, current] = approvals;
  check("a reconnect can reuse the request key for a different approval", old.promptKey === current.promptKey && old.tag !== current.tag);
  const tabs = [page, await context.newPage()];
  for (const tab of tabs) {
    await tab.goto(origin + "/?omherBot=kami");
    await expect(tab.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  }
  const replies = [];
  context.on("response", response => {
    if (response.url() === origin + "/api/push/answer") replies.push(response.status());
  });
  const click = (tag, action) => worker.evaluate(async ({ tag, action }) => {
    const [notification] = await self.registration.getNotifications({ tag });
    const event = new NotificationEvent("notificationclick", { notification, action });
    const pending = [];
    event.waitUntil = task => pending.push(task);
    // Chromium reserves focus for physical clicks. Keep client selection and postMessage native.
    const focus = WindowClient.prototype.focus;
    WindowClient.prototype.focus = async function () { return this; };
    try {
      self.dispatchEvent(event);
      await Promise.all(pending);
    } finally {
      WindowClient.prototype.focus = focus;
    }
  }, { tag, action });
  await click(old.tag, "once");
  await expect.poll(() => replies).toEqual([409]);
  check("the stale action leaves the replacement unanswered", answers.length === 0 && push.getHealth().openAsks === 1);
  const readTab = async tab => ({
    bot: await tab.locator('[data-testid^="bot-"][aria-current="true"]').getAttribute("data-testid"),
    warning: await tab.getByRole("status").filter({ hasText: "Answer unconfirmed" }).isVisible(),
  });
  await expect.poll(async () => (await Promise.all(tabs.map(readTab))).sort((a, b) => a.bot.localeCompare(b.bot))).toEqual([
    { bot: "bot-friren", warning: true }, { bot: "bot-kami", warning: false },
  ]);
  check("only the tab that opens Friren warns that the answer is unconfirmed", context.pages().length === 2);
  await tabs[1].close();
  await context.setOffline(true);
  const offline = await page.reload();
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  check("the only app window is the worker's offline retry page", offline.status() === 503 && offline.fromServiceWorker());
  await context.setOffline(false);
  // The server receives the answer, but the worker loses the response.
  const processed = [];
  await context.route(origin + "/api/push/answer", async route => {
    processed.push((await route.fetch()).status());
    await route.abort();
  });
  await deliver(current);
  await click(current.tag, "deny");
  expect(processed).toEqual([200]);
  check("the new action still reaches its own request once",
    answers.length === 1 && answers[0].op === "approval.respond" && answers[0].bot === request.bot
      && answers[0].request_id === request.request_id && answers[0].choice === "deny");
  await expect(page).toHaveURL(origin + "/?omherBot=friren&omherAnswer=unknown");
  await retry.click();
  await expect.poll(() => readTab(page)).toEqual({ bot: "bot-friren", warning: true });
  await expect(page).toHaveURL(origin + "/");
  await page.reload();
  await expect(page.getByTestId("menu")).toBeVisible();
  await expect(page.getByTestId("home")).toBeVisible();
  check("retry opens the right bot, warns once and never resends the answer",
    !(await page.getByRole("status").filter({ hasText: "Answer unconfirmed" }).isVisible()) &&
    processed.length === 1 && answers.length === 1 && context.pages().length === 1);
}
try {
  const page = context.pages()[0] ?? (await context.newPage());
  const cdp = await context.newCDPSession(page);
  // The control: the desktop page as built, without what the server adds, is not installable.
  await page.route(origin + "/control", (r) => r.fulfill({ contentType: "text/html", body: fs.readFileSync(path.join(HERE, "..", "dist", "index.html"), "utf8") }));
  await page.goto(origin + "/control", { waitUntil: "load" });
  const control = (await installErrorsOf(cdp)).map((e) => e.errorId);
  check("control: the desktop page alone is not installable", control.includes("no-manifest"), JSON.stringify(control));
  await page.unroute(origin + "/control");

  await page.goto(origin + "/", { waitUntil: "load" });
  if (mock) {
    const welcome = page.getByTestId("phone-welcome");
    await expect(welcome.locator(".hm-profile strong")).toHaveText(["Hermes Agent", "Oh My Hermes"]);
    await welcome.locator("summary").click();
    await expect(welcome.locator("details p")).toBeVisible();
    const open = page.getByTestId("phone-open");
    const box = await open.boundingBox();
    check("two real profiles and the connection help precede a single-line open button", !!box && box.height >= 44 && box.height <= 56);
    await open.click();
    await expect(page.getByTestId("home-bot-row")).toHaveCount(2);
  }

  const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  check("the service worker is registered and active for the whole app", scope === origin + "/", scope);
  await page.reload({ waitUntil: "load" });
  check("the worker controls the page after a reload", await page.evaluate(() => !!navigator.serviceWorker.controller));

  const { url, errors, data, parsed } = await cdp.send("Page.getAppManifest");
  check("Chrome finds and parses the manifest", url === origin + "/manifest.webmanifest" && errors.length === 0 && !!data, JSON.stringify(errors));
  const manifest = JSON.parse(data);
  check("the manifest is standalone at the root", manifest.display === "standalone" && manifest.start_url === "/" && manifest.scope === "/", JSON.stringify(parsed?.display ?? manifest.display));
  const icons = await page.evaluate(async (srcs) => Promise.all(srcs.map(async (s) => [s, (await fetch(s, { credentials: "include" })).status])), manifest.icons.map((i) => i.src));
  check("every manifest icon loads", icons.every(([, st]) => st === 200), JSON.stringify(icons));

  const installErrors = await installErrorsOf(cdp);
  check("Chrome reports no installability errors", installErrors.length === 0, JSON.stringify(installErrors));

  // A standalone iPhone: the page runs under a 47px status bar and a 34px home indicator. The app must start
  // below the status bar.
  const shot = path.join(os.tmpdir(), "omher-pwa-safe-area.png");
  let insets = true;
  try {
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34 } });
  } catch (e) {
    insets = false;
    console.log("SKIP safe-area checks: this Chromium cannot emulate them:", String(e.message).split("\n")[0]);
  }
  if (insets) {
    await page.waitForTimeout(100);
    const top = await page.evaluate(() => document.getElementById("root").getBoundingClientRect().top + parseFloat(getComputedStyle(document.getElementById("root")).paddingTop));
    check("the app starts below the status bar", top === 47, `content top ${top}px`);
    if (mock) {
      // Past the first-run cards, as a returning person sees it; then the phone's menu button, the top-left of
      // every page's header, sits below the status bar.
      await page.reload({ waitUntil: "load" });
      await expect(page.getByTestId("home-bot-row").first()).toBeVisible();
      await expect(page.getByTestId("phone-welcome")).toHaveCount(0);
      const menu = page.getByTestId("menu");
      const up = await menu.waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
      const box = up ? await menu.boundingBox() : null;
      check("the phone header's menu button sits below the status bar", !!box && box.y >= 47, box ? `menu top ${box.y}px` : "no menu button");
    }
    await page.screenshot({ path: shot });
    console.log("screenshot:", shot);
  }
  if (mock) {
    await expect(page.getByTestId("home")).toBeVisible();
    await page.locator('[data-testid="home-bot-row"][data-bot="default"]').click();
    await expect(page.getByTestId("bot-default")).toHaveAttribute("aria-current", "true");
    await page.reload();
    await expect(page.getByTestId("home")).toBeVisible();
    await expect(page.getByTestId("home-bot-row").first()).toBeVisible();
    check("phone opens Home after leaving a bot chat", await page.getByTestId("nav-home").getAttribute("aria-current") === "page");
    await checkPush(page);
  }
} finally {
  host?.close();
  await context.close();
  await server.close();
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
