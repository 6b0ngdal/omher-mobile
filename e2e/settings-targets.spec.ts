import { expect, test, type Page } from "@playwright/test";
import { mock } from "./term-find-helpers";
import { chatFromHome } from "./phone-chat";

const port = process.env.OMHER_MOCK_PORT || "5308";
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
test.beforeEach(async () => mock("mock.reset"));
test.afterAll(async () => mock("mock.reset"));

async function open(page: Page, panel: string, peer = false) {
  if (peer) await mock("peers.attach", { peer: "mac", label: "Mac mini", host: "demo@mini.local", url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32) });
  await page.goto("/");
  if (await page.evaluate(() => "__OMHER_RELAY__" in window)) await chatFromHome(page);
  await expect(page.getByTestId("composer")).toBeEnabled();
  await page.evaluate(async ({ panel, peer }) => {
    const { actions } = (await import("/src/state/store.ts" as string)).getStore();
    if (peer) await actions.selectBot("mac:mini");
    actions.openSettings(panel);
  }, { panel, peer });
  await expect(page.getByTestId("settings-page-" + panel)).toBeVisible();
}

type Request = { id: string; op: string; sources?: Record<string, string>; bot?: string; include_drawers?: boolean };
type Reply = (result: unknown, errorCode?: string) => void;

async function intercept(page: Page, handle: (req: Request, reply: Reply) => boolean) {
  await page.routeWebSocket(url => url.port === port, client => {
    const server = client.connectToServer();
    client.onMessage(raw => {
      const req: Request = JSON.parse(String(raw));
      const reply: Reply = (result, code) => client.send(JSON.stringify(code
        ? { id: req.id, ok: false, error: { code, message: "Probe interrupted" } }
        : { id: req.id, ok: true, result }));
      if (!handle(req, reply)) server.send(raw);
    });
  });
}

async function shot(page: Page, name: string) {
  if (process.env.OMHER_SHOTS) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: process.env.OMHER_SHOTS + "/" + name + ".png", animations: "disabled" });
  }
}

test("Computer clears a ready result after a failed reread and allows retry", async ({ page }) => {
  let failure: string | undefined;
  await intercept(page, (req, reply) => {
    if (req.op !== "computer.status" || !failure) return false;
    reply(null, failure);
    failure = failure === "busy" ? "disconnected" : undefined;
    return true;
  });
  await open(page, "computer");
  const check = page.getByTestId("computer-check-again");
  await expect(page.getByTestId("computer-ready")).toHaveText("Ready to use");
  failure = "busy";
  await check.click();
  await expect.poll(() => failure, { timeout: 8000 }).toBeUndefined();
  await shot(page, "computer-interrupted");
  await expect.soft(page.getByTestId("computer-ready")).toHaveText("Not known");
  await expect(page.getByTestId("computer-reading")).toContainText("Probe interrupted");
  await expect(check).toBeEnabled();
  await check.click();
  await expect(page.getByTestId("computer-ready")).toHaveText("Ready to use");
});

test("Computer reports the configured switch when Hermes locks it", async ({ page }) => {
  await mock("mock.computer", { status: { pinned: true }, bots: { kami: "on" } });
  await open(page, "computer");
  const control = page.getByTestId("computer-switch-kami");
  await expect(page.getByTestId("computer-why-kami")).toContainText("HERMES_TUI_TOOLSETS");
  await expect(control).toBeDisabled();
  await shot(page, "computer-pinned");
  await expect(control).toHaveAttribute("aria-checked", "true");
});

test("Computer ignores a late gateway read after a revoke", async ({ page }) => {
  await mock("mock.computer", { bots: { kami: "on" } });
  let hold = false;
  const late: Reply[] = [];
  await intercept(page, (req, reply) => {
    if (!hold || req.op !== "computer.bot" || req.bot !== "kami") return false;
    late.push(reply);
    return true;
  });
  await open(page, "computer");
  const control = page.getByTestId("computer-switch-kami");
  await expect(control).toHaveAttribute("aria-checked", "true");
  await expect(control).toBeEnabled();
  hold = true;
  await mock("mock.botStatus", { bot: "friren", status: "offline" });
  await expect(page.getByTestId("computer-why-friren")).toContainText("offline");
  // the status change re-read Kami, and that read is held until after the revoke
  await expect.poll(() => late.length).toBeGreaterThan(0);
  await control.click();
  await expect(control).toHaveAttribute("aria-checked", "false");
  hold = false;
  for (const reply of late) reply({ state: "on", why: "", code_focus: false });
  // A later response on this socket proves the old read reached the app.
  await mock("mock.computer", { status: { platform: "win32" } });
  await page.getByTestId("computer-check-again").click();
  await expect(page.getByTestId("computer-platform")).toHaveText("Windows");
  await expect(control).toHaveAttribute("aria-checked", "false");
});

const memoryActions = ["memory-reflect-btn", "memory-wiki-btn", "memory-discord-sync-btn", "memory-slack-export-btn"];
async function expectMemoryLocked(page: Page) {
  for (const id of memoryActions) await expect(page.getByTestId(id)).toBeDisabled();
}

test("Memory never substitutes a local profile for an SSH bot", async ({ page }) => {
  const calls: Request[] = [];
  await intercept(page, req => {
    if (req.op.startsWith("memory.")) calls.push(req);
    return false;
  });
  await open(page, "memory", true);
  const target = page.getByTestId("memory-bot-select");
  await expect(target).toBeVisible();
  await shot(page, "memory-peer");
  await expect(target).toHaveValue("");
  await expectMemoryLocked(page);
  expect(calls).toEqual([]);
  await target.selectOption("friren");
  await expect(page.getByTestId("memory-stat-approved")).toContainText("14");
  await page.getByTestId("memory-discord-sync-btn").click();
  await expect(page.getByTestId("memory-discord-status")).toContainText("Synced");
  expect(calls.filter(c => c.op !== "memory.summary").map(c => [c.op, c.bot])).toEqual([["memory.sync_discord_emoji", "friren"]]);
  await mock("mock.noBots");
  await expect(target).toBeDisabled();
  await expectMemoryLocked(page);
  await expect(page.getByTestId("memory-discord-status")).toHaveCount(0);
});

test("Memory requires a matching summary and revokes actions when its refresh fails", async ({ page }) => {
  let mode = "wrong";
  await intercept(page, (req, reply) => {
    if (req.op !== "memory.summary" || !mode) return false;
    if (mode === "wrong") reply({ bot: "default", approved_count: 70, drawer_count: 42, graph_edges: 2, discord_connected: true });
    else reply(null, "unavailable");
    return true;
  });
  await open(page, "memory");
  await expect(page.getByTestId("memory-load-error")).toBeVisible();
  await expectMemoryLocked(page);
  await expect(page.getByTestId("memory-discord-badge")).toHaveCount(0);
  mode = "";
  await page.getByTestId("memory-retry").click();
  await expect(page.getByTestId("memory-stat-approved")).toContainText("14");
  mode = "fail";
  await page.getByTestId("memory-reflect-btn").click();
  await expect(page.getByTestId("memory-load-error")).toContainText("Probe interrupted");
  await expectMemoryLocked(page);
  await shot(page, "memory-error");
  mode = "";
  await page.getByTestId("memory-retry").click();
  await expect(page.getByTestId("memory-reflect-btn")).toBeEnabled();
});

test("Memory exports original text only when chosen for that profile", async ({ page }) => {
  const exports: Request[] = [];
  await intercept(page, req => {
    if (req.op === "memory.export_wiki") exports.push(req);
    return false;
  });
  await page.addInitScript(() => Object.assign(window, { __omherPickFolder: "/tmp/vault" }));
  await open(page, "memory");
  const save = page.getByTestId("memory-wiki-btn");
  await expect(save).toBeEnabled();
  await shot(page, "memory-ready");
  await save.click();
  await expect(page.getByTestId("memory-wiki-status")).toContainText("Exported");
  expect(exports[0]).toMatchObject({ bot: "kami", include_drawers: false });
  const drawers = page.getByTestId("memory-include-drawers");
  await drawers.check();
  await save.click();
  await expect.poll(() => exports.length).toBe(2);
  expect(exports[1]).toMatchObject({ bot: "kami", include_drawers: true });
  await page.getByTestId("memory-bot-select").selectOption("friren");
  await expect(save).toBeEnabled();
  await expect(drawers).not.toBeChecked();
});

test("Memory rechecks the profile when only its own socket reconnects", async ({ page }) => {
  let disconnect: (() => void) | undefined;
  let interrupted = false;
  const actions: string[] = [];
  await page.routeWebSocket(url => url.port === port, client => {
    const server = client.connectToServer();
    client.onMessage(raw => {
      const req: Request = JSON.parse(String(raw));
      if (req.op === "memory.summary") {
        if (interrupted) {
          client.send(JSON.stringify({ id: req.id, ok: false, error: { code: "unavailable", message: "Probe interrupted" } }));
          return;
        }
        disconnect = () => void client.close({ code: 1011, reason: "lost link" });
      } else if (req.op.startsWith("memory.")) actions.push(req.op);
      server.send(raw);
    });
  });
  await open(page, "memory");
  await expect(page.getByTestId("memory-reflect-btn")).toBeEnabled();
  interrupted = true;
  expect(disconnect).toBeDefined();
  disconnect!();
  await expect(page.getByTestId("memory-load-error")).toContainText("Probe interrupted");
  await expectMemoryLocked(page);
  expect(actions).toEqual([]);
  interrupted = false;
  await page.getByTestId("memory-retry").click();
  await expect(page.getByTestId("memory-reflect-btn")).toBeEnabled();
});

test("Providers displays an SSH target without local terminal actions", async ({ page }) => {
  await open(page, "providers", true);
  await expect(page.getByTestId("providers-list")).toBeVisible();
  await shot(page, "providers-peer");
  await expect(page.getByTestId("providers-add-key")).toHaveCount(0);
  await expect(page.locator('[data-testid^="provider-key-"]')).toHaveCount(0);
  await expect(page.getByTestId("settings-page-providers")).toContainText("Mac mini");
  await expect(page.getByTestId("providers-copy")).toHaveCount(0);
});

test("Providers copies only the chosen profile command and reports clipboard rejection", async ({ page }) => {
  const copied: string[] = [];
  await page.exposeFunction("recordCommand", (command: string) => {
    copied.push(command);
    if (copied.length === 1) throw new Error("denied");
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: Reflect.get(window, "recordCommand") } });
  });
  await open(page, "providers");
  await page.getByTestId("providers-add-key").click();
  await page.getByTestId("providers-key-nous").click();
  const cmd = "hermes -p kami auth add nous --type api-key";
  await expect(page.getByTestId("providers-key-note")).toContainText(cmd);
  const copy = page.getByTestId("providers-copy");
  await copy.click();
  await expect.poll(() => copied).toEqual([cmd]);
  await expect(page.getByTestId("providers-copy-error")).toBeVisible();
  await copy.click();
  await expect(copy).toHaveText("Copied");
  expect(copied).toEqual([cmd, cmd]);
  await expect(page.getByTestId("providers-copy-error")).toHaveCount(0);
});

test("Providers reports a failed reload even with cached models and retries", async ({ page }) => {
  let block = false;
  await intercept(page, (req, reply) => {
    if (!block || req.op !== "models.options") return false;
    reply(null, "unavailable");
    return true;
  });
  await open(page, "providers");
  await expect(page.locator(".pv-row").first()).toBeVisible();
  block = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("providers-load-error")).toBeVisible();
  await expect(page.locator(".pv-row")).toHaveCount(0);
  block = false;
  await page.getByTestId("providers-retry").click();
  await expect(page.locator(".pv-row").first()).toBeVisible();
});

test("A late terminal result cannot replace another profile's command", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __omherAuthHost: {
        open: (_provider: string, bot: string) => bot === "kami"
          ? new Promise<void>(resolve => Object.assign(window, { finishOpen: resolve }))
          : Promise.resolve(),
      },
    });
  });
  await open(page, "providers");
  await page.getByTestId("providers-add-key").click();
  await page.getByTestId("providers-key-nous").click();
  await page.evaluate(async () => {
    const { actions } = (await import("/src/state/store.ts" as string)).getStore();
    actions.listBot("kami", false);
  });
  await page.getByTestId("providers-add-key").click();
  await page.getByTestId("providers-key-openrouter").click();
  const note = page.getByTestId("providers-key-note");
  await expect(note).toContainText("hermes -p friren auth add openrouter");
  await page.evaluate(() => Reflect.get(window, "finishOpen")());
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(note).toContainText("hermes -p friren auth add openrouter");
});

test("A phone offers the server command without opening a desktop terminal", async ({ page }) => {
  const attempts: string[] = [];
  await page.exposeFunction("recordOpen", (id: string) => attempts.push(id));
  await page.addInitScript(() => Object.assign(window, {
    __OMHER_RELAY__: "wss://omher.example/relay",
    __omherAuthHost: { open: (id: string) => Reflect.get(window, "recordOpen")(id) },
  }));
  await open(page, "providers");
  await page.getByTestId("providers-add-key").click();
  await page.getByTestId("providers-key-nous").click();
  await expect(page.getByTestId("providers-key-note")).toContainText("hermes -p kami auth add nous");
  expect(attempts).toEqual([]);
  await expect(page.getByTestId("providers-key-note")).toContainText("on the server");
  await shot(page, "providers-phone");
});

test("a local Claude record warning fits the narrow drawer without replacing valid numbers", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await intercept(page, (req, reply) => {
    if (req.op !== "usage.read") return false;
    reply({ claude_record_problem: true, providers: [{
      id: "claude", state: "ok", windows: [{ label: "Weekly", used_percent: 36, resets_at: Date.now() / 1000 + 300 }],
    }] });
    return true;
  });
  await page.goto("/");
  await expect(page.getByTestId("composer")).toBeEnabled();
  await page.getByTestId("menu").tap();
  await page.getByTestId("usage-claude").tap();
  const card = page.getByTestId("usage-card");
  const hint = card.getByTestId("usage-record-warning");
  await expect(card).toContainText("36% used");
  await expect(hint).toBeVisible();
  await expect(hint).toBeInViewport({ ratio: 0.99 });
  expect(await hint.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(13);
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await shot(page, "usage-record-card");
});

test("an unreadable Claude meter warns without hiding other readings and can be rechecked", async ({ page }) => {
  let unreadable = true;
  await intercept(page, (req, reply) => {
    if (req.op !== "usage.read") return false;
    reply({ ...(unreadable && { claude_record_problem: true }), providers: [{
      id: "codex", state: "ok", windows: [{ label: "Weekly", used_percent: 36, resets_at: Date.now() / 1000 + 300 }],
    }] });
    return true;
  });
  await open(page, "usage");
  const hint = page.getByTestId("usage-record-warning");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("Claude");
  await expect(hint).toContainText("preserved");
  await expect(page.getByTestId("usage-meter-row-codex")).toContainText("36%");
  await expect(page.getByTestId("usage-load-error")).toHaveCount(0);
  await shot(page, "usage-record-warning");
  const button = hint.getByRole("button");
  const { x, y, width, height } = (await button.boundingBox())!;
  for (const dy of [-21, 21]) {
    const target = { x: x + width / 2, y: y + height / 2 + dy };
    expect(await button.evaluate((el, point) => el.contains(document.elementFromPoint(point.x, point.y)), target)).toBe(true);
  }
  unreadable = false;
  await page.touchscreen.tap(x + width / 2, y + height / 2 + 21);
  await expect(hint).toHaveCount(0);
  await expect(page.getByTestId("usage-meter-row-codex")).toContainText("36%");
});

test("a failed meter source change never labels the old quota as a new reading", async ({ page }) => {
  let failed = true;
  await intercept(page, (req, reply) => {
    if (req.op !== "usage.read") return false;
    const next = req.sources?.codex === "ocx";
    if (next && failed) reply(null, "unavailable");
    else reply({ providers: [{ id: "codex", source: next ? "ocx" : "local", state: "ok",
      windows: [{ label: "Weekly", used_percent: next ? 24 : 73, resets_at: Date.now() / 1000 + 300 }] }] });
    return true;
  });
  await open(page, "usage");
  const meter = page.getByTestId("usage-meter-row-codex");
  await expect(meter).toContainText("73%");
  await page.getByTestId("usage-source-row-codex").getByText("OpenCodex", { exact: true }).click();
  await expect(meter).not.toContainText("73%");
  await expect(page.getByTestId("usage-load-error")).toBeVisible();
  await shot(page, "usage-source-error");
  failed = false;
  await page.getByTestId("usage-retry").click();
  await expect(meter).toContainText("24%");
  await expect(meter).toContainText("OpenCodex");
  await expect(page.getByTestId("usage-load-error")).toHaveCount(0);
});

test("phone search skips desktop controls and reveals a shortcut inside its collapsed group", async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" }));
  await open(page, "general");
  const input = page.getByTestId("settings-search");
  await input.fill("When the window closes");
  await expect(page.getByTestId("settings-result")).toHaveCount(0);
  await expect(page.getByTestId("shortcuts")).not.toHaveAttribute("open");
  await input.fill("Maximise or restore side panel");
  await page.getByTestId("settings-result").first().click();
  const shortcut = page.getByTestId("shortcuts").locator("[data-search-hit]");
  await expect(shortcut).toContainText("Maximise or restore side panel");
  await expect(shortcut).toBeInViewport();
});

test("switching a peer behind the same alias blocks an old reply and keeps the mobile draft", async ({ page }) => {
  const attach = (host: string) => mock("peers.attach", {
    peer: "mac", label: "Mac mini", host, url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
  });
  await attach("first.local");
  await page.goto("/");
  const box = page.getByTestId("composer");
  await expect(box).toBeEnabled();
  await page.evaluate(async () => {
    const { actions } = (await import("/src/state/store.ts" as string)).getStore();
    await actions.selectBot("mac:mini");
    actions.setReplyTo({ session_id: "shared-away-id", source: "channel", place: "place on A", kind: "thread" }, "mac:mini");
  });
  await expect(page.getByTestId("reply-chip")).toContainText("place on A");
  await box.pressSequentially("$pl");
  await expect(page.getByTestId("skill-picker")).toBeVisible();
  await mock("mock.noSkills", { bot: "mac:mini" });
  const typed = "답장 대상이 바뀌어도 남겨 둘 초안";
  await box.fill(typed);
  await expect(page.getByTestId("send")).toBeEnabled();
  await attach("second.local");
  const alert = page.getByTestId("reply-moved");
  await expect(alert).toBeVisible();
  await expect(alert).toBeInViewport({ ratio: 0.99 });
  const send = page.getByTestId("send");
  await expect(send).toBeDisabled();
  await expect(box).toHaveValue(typed);
  await shot(page, "peer-reply-blocked");
  await expect(send).toHaveCSS("background-image", "none");
  expect(await page.getByTestId("reply-chip").evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(13);
  await box.press("Enter");
  await expect(box).toHaveValue(typed + "\n"); // phone Enter still edits
  await box.press("Backspace");
  await expect(box).toHaveValue(typed);
  await expect(page.getByTestId("bot-offline-outbox")).toHaveCount(0);
  const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.send")).toHaveLength(0);
  await page.getByTestId("reply-chip-remove").tap();
  await expect(alert).toHaveCount(0);
  await expect(box).toHaveValue(typed);
  await expect(page.getByTestId("send")).toBeEnabled();
  await box.press("End");
  await box.pressSequentially(" $pl");
  await expect.poll(async () => {
    const { calls } = await mock<{ calls: { op: string }[] }>("mock.calls");
    return calls.filter(c => c.op === "skills.list").length;
  }).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("skill-picker")).toHaveCount(0);
  await expect(box).toHaveValue(typed + " $pl");
});

test("a plain draft needs confirmation after a peer switch and stays editable after cancel", async ({ page }) => {
  const attach = (host: string) => mock("peers.attach", {
    peer: "mac", label: "Mac mini", host, url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
  });
  await attach("first.local");
  await page.goto("/");
  const box = page.getByTestId("composer");
  await expect(box).toBeEnabled();
  await page.evaluate(async () => (await import("/src/state/store.ts" as string)).getStore().actions.selectBot("mac:mini"));
  await box.fill("첫 서버의 질문");
  await attach("second.local");
  await page.waitForFunction(async () => {
    const s = (await import("/src/state/store.ts" as string)).getStore().getState();
    return s.bots.find((b: { name: string }) => b.name === "mac:mini")?.host.host === "second.local" &&
      !s.chats["mac:mini"]?.hostChanged;
  });
  const dialogs: string[] = [];
  page.on("dialog", async d => { dialogs.push(d.message()); await d.dismiss(); });
  await page.getByTestId("send").tap();
  await expect(box).toHaveValue("첫 서버의 질문");
  expect(dialogs).toEqual([expect.stringContaining("second.local")]);
  const sent = async () => (await mock<{ calls: { op: string; params: { text?: string } }[] }>("mock.calls"))
    .calls.filter(c => c.op === "chat.send").map(c => c.params.text);
  expect(await sent()).toEqual([]);
  await box.fill("");
  await box.fill("두 번째 서버의 질문");
  await page.getByTestId("send").tap();
  await expect.poll(sent).toEqual(["두 번째 서버의 질문"]);
  expect(dialogs).toHaveLength(1);
});

test("turning a phone sideways cannot skip confirmation for a restored draft on a different peer", async ({ page }) => {
  await restoredToDifferentPeer(page, true);
});

test.describe("desktop keyboard", () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  test("Enter cannot send a restored draft to a different peer without confirmation", async ({ page }) => {
    await restoredToDifferentPeer(page, false);
  });
});

async function restoredToDifferentPeer(page: Page, phone: boolean) {
  const attach = (host: string) => mock("peers.attach", {
    peer: "mac", label: "Mac mini", host, url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
  });
  const select = () => page.evaluate(async () =>
    (await import("/src/state/store.ts" as string)).getStore().actions.selectBot("mac:mini"));
  await attach("first.local");
  await page.goto("/");
  const field = page.getByTestId("composer");
  await expect(field).toBeEnabled();
  await select();
  const text = "이전 서버의 작업";
  await field.fill(text);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("omher.resume"))).toContain(text);
  await attach("second.local");
  await page.reload();
  await expect(field).toBeEnabled();
  await select();
  await expect(field).toHaveValue(text);
  if (phone) {
    await page.evaluate(() => { Object.assign(window, { __OMHER_RELAY__: "test" }); });
    await page.setViewportSize({ width: 844, height: 390 });
  }
  const submit = () => phone ? page.getByTestId("send").tap() : field.press("Enter");
  const dialogs: string[] = [];
  const sent = async () => (await mock<{ calls: { op: string; params: { text?: string } }[] }>("mock.calls"))
    .calls.filter(c => c.op === "chat.send").map(c => c.params.text);
  page.on("dialog", async d => { dialogs.push(d.message()); await d.dismiss(); });
  await submit();
  await expect.poll(async () => dialogs.length + (await sent()).length).toBeGreaterThan(0);
  expect(await sent()).toEqual([]);
  expect(dialogs).toEqual([expect.stringContaining("second.local")]);
  await expect(field).toHaveValue(text);
  await field.fill("");
  await field.fill("지금 연결된 서버의 작업");
  await submit();
  await expect.poll(sent).toEqual(["지금 연결된 서버의 작업"]);
  expect(dialogs).toHaveLength(1);
}

test("a silent previous server cannot take a draft or hold up a replacement chat", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const switchTo = (host: string) => mock("peers.attach", {
    peer: "mac", label: "Mac mini", host, url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
  });
  const reads: Reply[] = [];
  const writes: string[] = [];
  let hold = false;
  await intercept(page, (req, reply) => {
    if (req.bot !== "mac:mini") return false;
    if (req.op === "chat.send" || req.op === "chat.steer") writes.push(req.op);
    if (!hold || req.op !== "chat.open") return false;
    reads.push(reply);
    return true;
  });
  await switchTo("first.local");
  await page.goto("/");
  const box = page.getByTestId("composer");
  await expect(box).toBeEnabled();
  await page.evaluate(async () => {
    const { actions } = (await import("/src/state/store.ts" as string)).getStore();
    await actions.selectBot("mac:mini");
  });
  const draft = "답장 전 확인할 메모";
  await box.fill(draft);
  const send = page.getByTestId("send");
  await expect(send).toBeEnabled();
  hold = true;
  await page.evaluate(async () => {
    const { actions } = (await import("/src/state/store.ts" as string)).getStore();
    void actions.refreshMain("mac:mini");
  });
  await expect.poll(() => reads.length).toBe(1);
  await switchTo("second.local");
  await expect.poll(() => reads.length).toBe(2);
  const notice = page.getByTestId("chat-moved");
  await expect(send).toBeDisabled();
  await expect(notice).toBeInViewport({ ratio: 0.99 });
  await expect(box).toHaveValue(draft);
  await expect(page.getByText("Did the nightly build pass?", { exact: true })).not.toBeVisible();
  await shot(page, "peer-chat-pending");
  reads[1](null, "bot_offline");
  await expect(page.getByText(/Probe interrupted/).first()).toBeVisible();
  await expect(send).toBeDisabled();
  const retry = notice.getByRole("button");
  const rect = await retry.boundingBox();
  expect(rect?.width).toBeGreaterThanOrEqual(44);
  expect(rect?.height).toBeGreaterThanOrEqual(44);
  await shot(page, "peer-chat-error");
  await retry.tap();
  await expect.poll(() => reads.length).toBe(3);
  const result = (label: string) => ({
    session_id: label, guarded_send: true, model: "m", provider: "p", reasoning: "", running: false,
    messages: [{ id: "shared", role: "assistant", text: label, ts: 15 }],
  });
  reads[2](result("current server text"));
  await expect(page.getByText("current server text", { exact: true }).first()).toBeVisible();
  await expect(notice).toHaveCount(0);
  reads[0](result("late previous text"));
  await box.press("End");
  await expect(send).toBeEnabled();
  await expect(box).toHaveValue(draft);
  await expect(page.getByText("late previous text", { exact: true })).toHaveCount(0);
  expect(reads.length).toBe(3);
  expect(writes).toEqual([]);
});

for (const lang of ["en", "ko"]) {
  test(`the phone header distinguishes same-name SSH bots in ${lang}`, async ({ page }) => {
    const peers = [
      { id: "build-a", host: "build-a.local", label: lang === "ko" ? "빌드 A" : "Build A" },
      { id: "build-b", host: "build-b.local", label: lang === "ko" ? "빌드 B" : "Build B" },
    ];
    await page.addInitScript(({ lang, peers }) => {
      localStorage.setItem("omher.lang", lang);
      localStorage.setItem("omher.theme", lang === "ko" ? "dark" : "light");
      localStorage.setItem("omher.mockPeers", JSON.stringify(peers));
      localStorage.setItem("omher.roster", JSON.stringify(["kami", ...peers.map(p => p.id + ":mini")]));
    }, { lang, peers });
    await page.goto("/");
    await expect(page.getByTestId("composer")).toBeEnabled();
    const header = page.getByTestId("header");
    const badge = header.getByTestId("head-ssh");
    const host = badge.locator(".ssh-l");
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      for (const { id, label } of peers) {
        await page.getByTestId("menu").tap();
        await page.getByTestId("bot-" + id + ":mini").tap();
        await expect(header.locator(".head-title")).toHaveText("mini");
        await expect(host).toHaveText(label);
        await page.evaluate(() => document.fonts.ready);
        await shot(page, `peer-${lang}-${id}-${width}`);
        const fit = await host.evaluate(el => ({
          width: el.clientWidth, text: el.scrollWidth, height: el.clientHeight, font: parseFloat(getComputedStyle(el).fontSize),
        }));
        expect(fit.width, label + " at " + width).toBeGreaterThanOrEqual(fit.text);
        expect(fit.height).toBeGreaterThanOrEqual(fit.font);
        expect(fit.font).toBeGreaterThanOrEqual(12);
        await expect(host).toBeInViewport({ ratio: 0.99 });
        await expect(header).toHaveCSS("height", "48px");
        await expect(header.getByTestId("model-label")).toBeVisible();
        await expect(header.getByTestId("reasoning-label")).toHaveCount(0);
        await header.getByTestId("model-pill").tap();
        await expect(page.getByTestId("reasoning-seg").getByRole("radio", { checked: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(header.getByTestId("model-pill")).toBeInViewport({ ratio: 1 });
        await expect(header.getByTestId("panel-button")).toBeInViewport({ ratio: 1 });
      }
    }
    await page.evaluate(() => Reflect.get(window, "__omherPeerState")("build-b", { state: "failed", kind: "auth" }));
    await expect(badge).toHaveAttribute("data-state", "failed");
    await expect(host).toHaveText(peers[1].label);
    expect(await host.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await badge.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight <= 48)).toBe(true);
    await shot(page, `peer-${lang}-failed-320`);
    await header.getByTestId("model-pill").tap();
    await expect(page.getByTestId("model-pop")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("model-pop")).not.toBeVisible();
    await header.getByTestId("panel-button").tap();
    await expect(page.getByTestId("panel-close-head")).toBeVisible();
  });
}

test("the peer marker stays between the name and model on a small phone", async ({ page }) => {
  await mock("peers.attach", {
    peer: "mac", label: "서울 빌드 컴퓨터", host: "long-label.local", url: "ws://127.0.0.1:5999/?token=" + "0".repeat(32),
  });
  await page.goto("/");
  await expect(page.getByTestId("composer")).toBeEnabled();
  await page.evaluate(async () => (await import("/src/state/store.ts" as string)).getStore().actions.selectBot("mac:mini"));
  const badge = page.getByTestId("head-ssh");
  await expect(badge).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 360, 390, 430, 699]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(badge.locator(".ssh-k")).toBeVisible();
    await expect(page.getByTestId("head-right").locator(".mp")).toBeVisible();
    const bounds = await badge.evaluate(mark => {
      const row = mark.closest("header")!;
      const box = (el: Element) => el.getBoundingClientRect();
      const last = Math.max(...[mark, ...mark.children].map(c => box(c).right));
      return {
        gapName: box(mark).left - box(row.querySelector(".who-btn")!).right,
        gapModel: box(row.querySelector(".mp")!).left - last,
        excess: box(row.querySelector(".head-pb")!).right - innerWidth,
        size: parseFloat(getComputedStyle(mark.querySelector(".ssh-k")!).fontSize),
      };
    });
    await shot(page, "peer-head-" + width);
    expect(bounds.gapName, String(width)).toBeGreaterThanOrEqual(0);
    expect(bounds.gapModel, String(width)).toBeGreaterThanOrEqual(0);
    expect(bounds.excess, String(width)).toBeLessThanOrEqual(0);
    expect(bounds.size).toBeGreaterThanOrEqual(12);
  }
});
