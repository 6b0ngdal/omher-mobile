import { expect, test, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clipWrites, mock, openApp } from "./term-find-helpers";

const shots = process.env.OMHER_SHOTS;

test.beforeEach(async () => {
  await mock("mock.reset");
});

async function agents(page: Page, theme: "light" | "dark" = "dark") {
  await openApp(page, { theme });
  if (page.viewportSize()!.width < 700) await page.getByTestId("menu").click();
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-agents").click();
  await expect(page.getByTestId("agents-row-cline")).toBeVisible();
  await expect(page.getByTestId("agents-catalog-refresh")).toBeEnabled();
}

async function shot(page: Page, name: string) {
  if (!shots) return;
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const target = page.getByTestId(name.includes("card") ? "agent-confirm" : "agents-catalog");
  await mkdir(shots, { recursive: true });
  await writeFile(join(shots, name + ".aria"), await target.ariaSnapshot());
  await page.screenshot({ path: join(shots, name + ".png"), animations: "disabled" });
}

async function fill(page: Page) {
  await page.getByTestId("agents-add").click();
  await page.getByTestId("agent-form-label").fill("Cursor");
  await page.getByTestId("agent-form-program").fill("cursor-agent");
}

test("a successful copy contains the exact install line and a new failed attempt clears its success", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-03-20T14:00:00Z"));
  await agents(page);
  const copy = page.getByTestId("agents-catalog-copy-qwen");
  await copy.scrollIntoViewIfNeeded();
  await shot(page, "desktop-catalog");
  await copy.click();
  await expect(copy).toHaveText("Copied");
  expect(await clipWrites(page)).toEqual(["npm install -g @qwen-code/qwen-code@latest"]);
  await page.evaluate(() => { navigator.clipboard.writeText = () => { throw new Error("blocked"); }; });
  await copy.click();
  await expect(copy).toHaveText("Copy");
  await expect(page.getByTestId("agents-catalog-install-qwen").getByRole("alert")).toContainText("Could not copy");
});

test("desktop keeps the normal Add and Cancel card", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-03-20T14:00:00Z"));
  await agents(page);
  await fill(page);
  await page.getByTestId("agent-form-save").click();
  await expect(page.getByTestId("agent-confirm-cancel")).toBeFocused();
  await shot(page, "desktop-card");
  await page.getByTestId("agent-confirm-cancel").click();
  await expect(page.getByTestId("agent-form-label")).toHaveValue("Cursor");
});

test.describe("phone", () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

  for (const mode of ["missing", "denied"]) {
    test(`clipboard ${mode} leaves a retry and selects the exact command for manual copy`, async ({ page }) => {
      await agents(page);
      await page.evaluate(mode => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: mode === "missing" ? undefined : { writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); } },
        });
      }, mode);
      const row = page.getByTestId("agents-catalog-install-qwen");
      const copy = page.getByTestId("agents-catalog-copy-qwen");
      await copy.tap();
      await shot(page, "phone-clipboard-" + mode);
      await expect(copy).toHaveText("Copy");
      await expect(copy).toBeEnabled();
      await expect(row.getByRole("alert")).toContainText("Could not copy");
      expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(await row.locator("code").textContent());
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } });
      });
      await copy.tap();
      await expect(copy).toHaveText("Copied");
      await expect(row.getByRole("alert")).toHaveCount(0);
    });
  }

  test("a slow clipboard cannot race a second install line", async ({ page }) => {
    await agents(page);
    const clipboard = await page.evaluateHandle(() => {
      let release!: () => void;
      const writes: string[] = [];
      navigator.clipboard.writeText = text => new Promise<void>(resolve => { writes.push(text); release = resolve; });
      return { finish: () => release(), writes };
    });
    const copy = page.getByTestId("agents-catalog-copy-qwen");
    await copy.tap();
    await expect(copy).toBeDisabled();
    await expect(copy).toHaveText("Copying…");
    const other = page.getByTestId("agents-catalog-copy-grok");
    await expect(other).toBeDisabled();
    await clipboard.evaluate(c => c.finish());
    await expect(copy).toHaveText("Copied");
    await expect(other).toBeEnabled();
    expect(await clipboard.evaluate(c => c.writes)).toEqual(["npm install -g @qwen-code/qwen-code@latest"]);
  });

  test("no health data or capabilities are guessed while unavailable, re-check restores verified entries", async ({ page }) => {
    let unavailable: "empty" | "error" | null = "empty";
    await page.routeWebSocket(/\?token=e2e$/, client => {
      const server = client.connectToServer();
      client.onMessage(raw => {
        const request = JSON.parse(String(raw));
        if (unavailable && request.op === "agents.catalog") {
          client.send(JSON.stringify(unavailable === "empty"
            ? { id: request.id, ok: true, result: { agents: [] } }
            : { id: request.id, ok: false, error: { code: "unsupported", message: "unavailable" } }));
        } else server.send(raw);
      });
    });
    await agents(page);
    const summary = page.getByTestId("agents-catalog-summary");
    await summary.scrollIntoViewIfNeeded();
    await shot(page, "phone-unavailable");
    await expect(summary).toContainText("unavailable");
    await expect(page.getByTestId("agents-catalog-status-grok")).toHaveText("Unknown");
    await expect(page.getByTestId("agents-catalog").locator(".agc-cap")).toHaveCount(0);
    await expect(page.getByTestId("agents-catalog-copy-grok")).toBeVisible();
    unavailable = null;
    await page.getByTestId("agents-catalog-refresh").tap();
    await expect(summary).toHaveText("7 of 15 installed");
    const grok = page.getByTestId("agents-catalog-row-grok");
    await expect(grok).toContainText("Tap approvals");
    await expect(grok).not.toContainText("Model & level");
    unavailable = "error";
    await page.getByTestId("agents-catalog-refresh").tap();
    await expect(summary).toContainText("unavailable");
    await expect(grok.locator(".agc-cap")).toHaveCount(0);
  });
});

async function hold(page: Page, method: "customPreview" | "customConfirm") {
  return page.evaluateHandle(async method => {
    const { getHost } = await import("/src/sessions/host.ts" as string);
    const host = getHost();
    const original = host[method].bind(host);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    host[method] = async (...args: unknown[]) => {
      host[method] = original;
      started.resolve();
      await gate.promise;
      try {
        return await original(...args);
      } finally {
        done.resolve();
      }
    };
    return {
      started: started.promise,
      release: async () => {
        gate.resolve();
        await done.promise;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      },
    };
  }, method);
}

test("edit, cancel and leave all invalidate pending previews, including late errors", async ({ page }) => {
  await agents(page);
  await fill(page);
  const save = page.getByTestId("agent-form-save");
  const field = page.getByTestId("agent-form-program");
  const card = page.getByTestId("agent-confirm");
  const old = await hold(page, "customPreview");
  await save.click();
  await old.evaluate(g => g.started);
  await field.fill("stub-acp");
  await old.evaluate(g => g.release());
  await expect(card).toHaveCount(0);
  await field.fill("kilo");
  const bad = await hold(page, "customPreview");
  await save.click();
  await bad.evaluate(g => g.started);
  await page.getByTestId("agent-form-cancel").click();
  await fill(page);
  await bad.evaluate(g => g.release());
  await expect(page.getByTestId("agents-error")).toHaveCount(0);
  const stale = await hold(page, "customPreview");
  await save.click();
  await stale.evaluate(g => g.started);
  await page.getByTestId("agent-form-cancel").click();
  await fill(page);
  await field.fill("stub-acp");
  await save.click();
  const command = page.getByTestId("agent-confirm-command");
  await expect(command).toHaveText("/usr/local/bin/stub-acp acp");
  await stale.evaluate(g => g.release());
  await expect(command).toHaveText("/usr/local/bin/stub-acp acp");
  await page.keyboard.press("Escape");
  const unmounted = await hold(page, "customPreview");
  await save.click();
  await unmounted.evaluate(g => g.started);
  await page.getByTestId("settings-nav-general").click();
  await page.getByTestId("settings-nav-agents").click();
  await unmounted.evaluate(g => g.release());
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId("agents-add")).toBeEnabled();
});

test("Tab and Escape stay in the card, cancel restores focus to Save and never writes", async ({ page }) => {
  await agents(page);
  await fill(page);
  const save = page.getByTestId("agent-form-save");
  await save.click();
  const cancel = page.getByTestId("agent-confirm-cancel");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("agent-confirm-add")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  const escapes = await page.evaluateHandle(() => {
    const seen: string[] = [];
    window.addEventListener("keydown", event => { if (event.key === "Escape") seen.push(event.key); });
    return seen;
  });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("agent-confirm")).toHaveCount(0);
  await expect(save).toBeFocused();
  expect(await escapes.jsonValue()).toEqual([]);
  await expect(page.getByTestId("agents-mine-cursor")).toHaveCount(0);
});

test("a confirmed write cannot be cancelled by button, Escape, or backdrop, and commits once", async ({ page }) => {
  await agents(page);
  await fill(page);
  const write = await hold(page, "customConfirm");
  await page.getByTestId("agent-form-save").click();
  await page.getByTestId("agent-confirm-add").click();
  await write.evaluate(g => g.started);
  await expect(page.getByTestId("agent-confirm-cancel")).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.mouse.click(10, 10);
  await expect(page.getByTestId("agent-confirm-add")).toBeDisabled();
  await write.evaluate(g => g.release());
  await expect(page.getByTestId("agents-mine-cursor")).toContainText("/opt/homebrew/bin/cursor-agent acp");
  expect(await page.evaluate(() => (window as Window & { __omherSessionCalls: { op: string }[] }).__omherSessionCalls.filter(c => c.op === "custom.confirm"))).toHaveLength(1);
});

test("a write completed after remount refreshes the list without clearing a new draft", async ({ page }) => {
  await agents(page);
  await fill(page);
  const write = await hold(page, "customConfirm");
  await page.getByTestId("agent-form-save").click();
  await page.getByTestId("agent-confirm-add").click();
  await write.evaluate(g => g.started);
  await page.evaluate(async () => (await import("/src/state/store.ts" as string)).getStore().actions.openSettings("general"));
  await expect(page.getByTestId("agents-page")).toHaveCount(0);
  const stale = await page.evaluateHandle(async () => {
    const host = (await import("/src/sessions/host.ts" as string)).getHost();
    const list = host.customList.bind(host);
    const snapshot = await list();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    host.customList = async () => {
      host.customList = list;
      started.resolve();
      await gate.promise;
      return snapshot;
    };
    return { started: started.promise, release: gate.resolve };
  });
  await page.getByTestId("settings-nav-agents").click();
  await stale.evaluate(g => g.started);
  await fill(page);
  await page.getByTestId("agent-form-label").fill("Other draft");
  await write.evaluate(g => g.release());
  await expect(page.getByTestId("agents-mine-cursor")).toBeVisible();
  await stale.evaluate(async g => {
    g.release();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(page.getByTestId("agents-mine-cursor")).toBeVisible();
  await expect(page.getByTestId("agent-form-label")).toHaveValue("Other draft");
});

test("only removal of a valid custom agent ends its sessions, never broken or built-in ids", async ({ page }) => {
  await page.addInitScript(() => {
    const entry = { label: "Cursor", program: "cursor-agent", args: ["acp"], install: "" };
    Object.assign(window, { __omherCustomFile: [
      ...["claude", "gemini", "shell", "cursor"].map(id => ({ ...entry, id })),
      { id: "broken" }, { id: "cursor" },
    ] });
  });
  await agents(page);
  const terminal = await page.evaluateHandle(async () => {
    const sessions = (await import("/src/sessions/sessions.ts" as string)).getSessions();
    const id = sessions.startTerminal("claude", "/home/you/code/web-app");
    return () => sessions.ptyOf(id);
  });
  await expect.poll(() => terminal.evaluate(pty => pty())).not.toBeNull();
  const active = await terminal.evaluate(pty => pty());
  const custom = await page.evaluateHandle(async () => {
    const sessions = (await import("/src/sessions/sessions.ts" as string)).getSessions();
    const id = sessions.startTerminal("cursor", "/home/you/code/web-app");
    return () => sessions.ptyOf(id);
  });
  await expect.poll(() => custom.evaluate(pty => pty())).not.toBeNull();
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-agents").click();
  const ended = await page.evaluateHandle(async () => {
    const { getSessions } = await import("/src/sessions/sessions.ts" as string);
    const sessions = getSessions();
    const end = sessions.endAgent;
    const ids: string[] = [];
    sessions.endAgent = (id: string) => { ids.push(id); return end(id); };
    return ids;
  });
  for (const id of ["claude", "gemini", "shell", "broken"]) {
    await page.getByTestId(`agents-remove-${id}`).click();
    await expect(page.getByTestId("agents-remove-confirm")).toContainText("Existing sessions will stay open");
    await page.getByTestId("agents-remove-yes").click();
    await expect(page.getByTestId(`agents-broken-${id}`)).toHaveCount(0);
    expect(await terminal.evaluate(pty => pty())).toBe(active);
    expect(await ended.jsonValue()).toEqual([]);
  }
  await expect(page.getByTestId("agents-broken-cursor").getByRole("button")).toHaveCount(0);
  await page.getByTestId("agents-remove-cursor").click();
  await expect(page.getByTestId("agents-remove-confirm")).toContainText("Cursor and all entries with the same ID");
  await page.getByTestId("agents-remove-yes").click();
  await expect(page.getByTestId("agents-mine-cursor")).toHaveCount(0);
  await expect(page.getByTestId("agents-broken-cursor")).toHaveCount(0);
  expect(await ended.jsonValue()).toEqual(["cursor"]);
  expect(await custom.evaluate(pty => pty())).toBeNull();
  expect(await terminal.evaluate(pty => pty())).toBe(active);
});

test("the entire command survives wrapping and scrolling, phone Back keeps the form", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const path = "/opt/Cursor  Agent/bin/cursor-agent";
  const args = Array.from({ length: 8 }, (_, i) => i + "a".repeat(63)).join(" ");
  await page.addInitScript(path => { Object.assign(window, { __omherMockPrograms: { "cursor-agent": path } }); }, path);
  await agents(page);
  await fill(page);
  await page.getByTestId("agent-form-args").fill(args);
  await page.getByTestId("agent-form-save").click();
  const dialog = page.getByTestId("agent-confirm");
  await expect(dialog).toBeVisible();
  await shot(page, "phone-card");
  expect(await page.getByTestId("agent-confirm-command").innerText()).toBe(`${path} ${args}`);
  const command = page.getByTestId("agent-confirm-command");
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await expect(dialog.getByText("Approvals follow this agent's own settings.")).toBeInViewport();
  await page.keyboard.press("Home");
  await expect(dialog.getByText("Add Cursor?")).toBeInViewport();
  for (const [width, height] of [[320, 568], [568, 320], [360, 800], [375, 812], [390, 844], [412, 915], [430, 932], [699, 375], [700, 375], [320, 568]]) {
    await page.setViewportSize({ width, height });
    const dimensions = await dialog.evaluate(el => {
      const { top, bottom } = el.getBoundingClientRect();
      return { top, bottom, overflow: el.scrollWidth - el.clientWidth };
    });
    expect(dimensions.top).toBeGreaterThanOrEqual(0);
    expect(dimensions.bottom).toBeLessThanOrEqual(height);
    expect(dimensions.overflow).toBe(0);
    await command.scrollIntoViewIfNeeded();
    await expect(command).toBeInViewport();
    await page.getByTestId("agent-confirm-cancel").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("agent-confirm-cancel")).toBeInViewport({ ratio: 1 });
  }
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--vv-top", "30px");
    document.documentElement.style.setProperty("--vv-bottom", "236px");
  });
  await expect.poll(() => dialog.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(30);
  expect(await dialog.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(332);
  await shot(page, "phone-card-keyboard");
  await expect.poll(() => page.evaluate(() => history.state?.omherScreens)).toBe(2);
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("agent-form-args")).toHaveValue(args);
});

test("the newest invalid preview wins over a delayed success on the same form", async ({ page }) => {
  await agents(page);
  await fill(page);
  const old = await hold(page, "customPreview");
  const save = page.getByTestId("agent-form-save");
  await save.click();
  await old.evaluate(g => g.started);
  await page.getByTestId("agent-form-program").fill("kilo");
  await save.click();
  const error = page.getByTestId("agents-error");
  await expect(error).toHaveText("Kilo Code is not offered.");
  await old.evaluate(g => g.release());
  await expect(error).toHaveText("Kilo Code is not offered.");
  await expect(page.getByTestId("agent-confirm")).toHaveCount(0);
});

test("a failed background write can be recovered without overwriting a new draft", async ({ page }) => {
  await agents(page);
  await fill(page);
  await page.getByTestId("agent-form-args").fill("--mode=review");
  const write = await hold(page, "customConfirm");
  await page.getByTestId("agent-form-save").click();
  await page.getByTestId("agent-confirm-add").click();
  await write.evaluate(g => g.started);
  await page.evaluate(async () => {
    Object.assign(window, { __omherMockPrograms: {} });
    (await import("/src/state/store.ts" as string)).getStore().actions.openSettings("general");
  });
  await expect(page.getByTestId("agents-page")).toHaveCount(0);
  await page.getByTestId("settings-nav-agents").click();
  await fill(page);
  const label = page.getByTestId("agent-form-label");
  await label.fill("Other draft");
  await expect(page.getByTestId("agent-form-save")).toBeDisabled();
  await write.evaluate(g => g.release());
  await expect(page.getByRole("alert")).toContainText("Cursor");
  await expect(label).toHaveValue("Other draft");
  await expect(page.getByTestId("agent-form-save")).toBeEnabled();
  await page.getByTestId("agent-form-cancel").click();
  await page.getByTestId("agents-restore").click();
  await expect(label).toHaveValue("Cursor");
  await expect(page.getByTestId("agent-form-args")).toHaveValue("--mode=review");
  await expect(page.getByTestId("agent-confirm")).toHaveCount(0);
  await page.getByTestId("agent-form-save").click();
  await expect(page.getByTestId("agent-confirm-missing")).toBeVisible();
});

test("a repaired file entry cannot be removed through its old broken confirmation", async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __omherCustomFile: [{ id: "cursor" }] }); });
  await agents(page);
  await page.getByTestId("agents-remove-cursor").click();
  await page.evaluate(() => {
    Object.assign(window, { __omherCustomFile: [{ id: "cursor", label: "Cursor", program: "cursor-agent", args: ["acp"], install: "" }] });
  });
  await page.getByTestId("agents-remove-yes").click();
  await expect(page.getByTestId("agents-mine-cursor")).toBeVisible();
  await expect(page.getByTestId("agents-remove-confirm")).toHaveCount(0);
  await expect(page.getByTestId("agents-error")).toContainText("changed");
  await page.getByTestId("agents-remove-cursor").click();
  await page.getByTestId("agents-remove-yes").click();
  await expect(page.getByTestId("agents-mine-cursor")).toHaveCount(0);
});

test("an unresponsive clipboard releases the buttons and late success cannot replace another row", async ({ page }) => {
  await agents(page);
  await page.clock.install();
  const release = await page.evaluateHandle(() => {
    const held = Promise.withResolvers<void>();
    const original = navigator.clipboard.writeText;
    navigator.clipboard.writeText = () => {
      navigator.clipboard.writeText = original;
      return held.promise;
    };
    return held.resolve;
  });
  const slow = page.getByTestId("agents-catalog-copy-qwen");
  await slow.click();
  await page.clock.fastForward(10_000);
  const next = page.getByTestId("agents-catalog-copy-grok");
  await expect(next).toBeEnabled();
  await expect(page.getByTestId("agents-catalog-install-qwen").getByRole("alert")).toBeVisible();
  await next.click();
  await expect(next).toHaveText("Copied");
  await release.evaluate(done => done());
  await expect(slow).toHaveText("Copy");
  await expect(next).toHaveText("Copied");
});

test("the saved command and its removal refresh even if the session picker fails to load", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const path = "/opt/Cursor  Agent/bin/cursor-agent";
  const arg = "x".repeat(64);
  await page.addInitScript(() => { localStorage.setItem("omher.lang", "ko"); });
  await agents(page, "light");
  await page.evaluate(async path => {
    Object.assign(window, { __omherMockPrograms: { "cursor-agent": path } });
    const host = (await import("/src/sessions/host.ts" as string)).getHost();
    host.agents = async () => { throw new Error("temporarily unavailable"); };
  }, path);
  await fill(page);
  await page.getByTestId("agent-form-args").fill(arg);
  const input = page.getByTestId("agent-form-program");
  expect(await input.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await page.getByTestId("agent-form-save").click();
  await shot(page, "phone-card-ko-light");
  await page.getByTestId("agent-confirm-add").click();
  const saved = page.getByTestId("agents-mine-cursor").locator(".ag-cmd");
  await expect(saved).toBeVisible();
  expect(await saved.innerText()).toBe(path + " " + arg);
  expect(await saved.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.getByTestId("agents-remove-cursor").click();
  await page.getByTestId("agents-remove-yes").click();
  await expect(saved).toHaveCount(0);
});

test("a clipboard write from a closed page cannot show success after returning", async ({ page }) => {
  await agents(page);
  const release = await page.evaluateHandle(() => {
    const held = Promise.withResolvers<void>();
    navigator.clipboard.writeText = () => held.promise;
    return held.resolve;
  });
  const copy = page.getByTestId("agents-catalog-copy-qwen");
  await copy.click();
  await expect(copy).toHaveText("Copying…");
  await page.getByTestId("settings-nav-general").click();
  await expect(copy).toHaveCount(0);
  await page.getByTestId("settings-nav-agents").click();
  await expect(copy).toBeVisible();
  await release.evaluate(async done => {
    done();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(copy).toHaveText("Copy");
  await expect(page.getByTestId("agents-catalog-copy-grok")).toHaveText("Copy");
});

test("a replacement between the list check and the write keeps its file and sessions", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __omherCustomFile: [
      { id: "cursor", label: "Cursor", program: "cursor-agent", args: ["acp"], install: "" },
    ] });
  });
  await agents(page);
  await page.getByTestId("agents-remove-cursor").click();
  const ends = await page.evaluateHandle(async () => {
    const host = (await import("/src/sessions/host.ts" as string)).getHost();
    const sessions = (await import("/src/sessions/sessions.ts" as string)).getSessions();
    const ended: string[] = [];
    sessions.endAgent = async (id: string) => { ended.push(id); };
    const remove = host.customRemove.bind(host);
    host.customRemove = (id: string, version: string) => {
      host.customRemove = remove;
      Object.assign(window, { __omherCustomFile: [
        { id, label: "Replacement", program: "cursor-agent", args: ["acp"], install: "" },
      ] });
      return remove(id, version);
    };
    return ended;
  });
  await page.getByTestId("agents-remove-yes").click();
  await expect(page.getByTestId("agents-error")).toContainText("changed");
  await expect(page.getByTestId("agents-remove-confirm")).toHaveCount(0);
  await expect(page.getByTestId("agents-mine-cursor")).toContainText("Replacement");
  expect(await ends.jsonValue()).toEqual([]);
  await page.getByTestId("agents-remove-cursor").click();
  await page.getByTestId("agents-remove-yes").click();
  await expect(page.getByTestId("agents-mine-cursor")).toHaveCount(0);
  expect(await ends.jsonValue()).toEqual(["cursor"]);
});
