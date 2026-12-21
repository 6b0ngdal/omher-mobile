import { expect, test, type Page } from "@playwright/test";
import { terminalWrites } from "./term-writes";
import { feed, mock, openApp, typed } from "./term-find-helpers";

type App = {
  __omherSessions: {
    startTerminal(agent: string, cwd: string): string;
    ptyOf(id: string): number | null;
    inputTarget(id: string): object | undefined;
    visibleLines(id: string): string[];
  };
  __omherSessionCalls: { op: string; id: number; data?: string }[];
  __omherMockOut(pty: number, text: string): void;
  __omherEmitSessionFg(event: { id: number; agent: string | null }): void;
};

async function terminal(page: Page, agent = "claude") {
  const id = await page.evaluate(name => (window as unknown as App).__omherSessions.startTerminal(name, "/home/you/code/web-app"), agent);
  const frame = page.locator(`[data-testid="terminal"][data-session="${id}"]`);
  await expect(frame).toBeVisible();
  // WebKit can use a WebGL canvas. Wait for the same text in the visible xterm buffer.
  await expect.poll(() => page.evaluate(i => (window as unknown as App).__omherSessions.visibleLines(i).some(s => s.includes("(mock)")), id)).toBe(true);
  const pty = await page.evaluate(i => (window as unknown as App).__omherSessions.ptyOf(i), id);
  if (pty === null) throw new Error("Missing mock PTY");
  return { id, pty, input: frame.locator(".xterm-helper-textarea") };
}

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await openApp(page);
});

const screen = "\x1b[2J\x1b[H";

test("replacing or removing a secret prompt discards its value without sending or interrupting", async ({ page }) => {
  await terminal(page);
  const field = page.getByTestId("secret-input-field");
  await feed(page, screen + "Password: ");
  await expect(field).toBeFocused();
  await field.fill("test");
  const before = await terminalWrites(page, "agent");
  await feed(page, screen + "OTP: ");
  await expect(page.getByTestId("secret-prompt-text")).toHaveText("OTP:");
  await expect(field).toHaveValue("");
  await field.fill("test");
  await feed(page, screen + "done > ");
  await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
  expect(await terminalWrites(page, "agent")).toEqual(before);
});

for (const action of ["submit", "cancel"]) {
  test(`an output change already queued for xterm invalidates secret ${action} before rendering`, async ({ page }) => {
    const { pty } = await terminal(page);
    await feed(page, screen + "암호: ");
    await page.getByTestId("secret-input-field").fill("test");
    const writes = await page.evaluate(({ pty, action }) => {
      const w = window as unknown as App;
      const count = () => w.__omherSessionCalls.filter(c => c.op === "write").length;
      const button = document.querySelector<HTMLButtonElement>(`[data-testid="secret-${action}"]`);
      if (!button) throw new Error("Missing action");
      const before = count();
      w.__omherMockOut(pty, "\r\nnext > ");
      button.click();
      return count() - before;
    }, { pty, action });
    expect(writes).toBe(0);
    await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
  });
}

test("a manual secret sheet also expires when the program output changes", async ({ page }) => {
  await terminal(page);
  await page.getByTestId("tkey-secret").tap();
  await page.getByTestId("secret-input-field").fill("test");
  const before = await terminalWrites(page, "agent");
  await feed(page, screen + "done > ");
  await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
  expect(await terminalWrites(page, "agent")).toEqual(before);
});

test("old prompts above a blank cursor line never take focus", async ({ page }) => {
  await terminal(page);
  await page.getByTestId("term-ime-toggle").tap();
  const field = page.getByTestId("term-ime-input");
  await field.fill("draft");
  await page.clock.install();
  await feed(page, screen + "Password: \r\n");
  await page.clock.runFor(500);
  await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
  await expect(field).toBeFocused();
});

test("relay loss drops the open secret, without a cancel byte", async ({ page }) => {
  await terminal(page);
  await feed(page, screen + "OTP: ");
  await page.getByTestId("secret-input-field").fill("test");
  const before = await terminalWrites(page, "agent");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("omher-relay-down")));
  await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
  expect(await terminalWrites(page, "agent")).toEqual(before);
});

test("a valid shielded write bypasses the trace, browser storage and mock call log", async ({ page }) => {
  const { pty } = await terminal(page);
  await feed(page, screen + "Password: ");
  const field = page.getByTestId("secret-input-field");
  await expect(field).toBeFocused();
  await page.evaluate(async () => (await import("/src/sessions/inputTrace.ts" as string)).setTrace(true));
  await field.fill("fixture-only");
  await page.getByTestId("secret-submit").tap();
  await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
  const observed = await page.evaluate(async pty => {
    const trace = await import("/src/sessions/inputTrace.ts" as string);
    const history = await import("/src/sessions/term/history.ts" as string);
    await history.flushHistoryNow();
    const calls = (window as unknown as App).__omherSessionCalls.filter(c => c.op === "write" && c.id === pty);
    return {
      calls: calls.length,
      logged: calls.some(c => c.data?.includes("fixture-only")),
      trace: trace.traceLines().length,
      stored: [localStorage, sessionStorage].some(s => Object.values(s).some(v => v.includes("fixture-only"))),
    };
  }, pty);
  expect(observed).toEqual({ calls: 1, logged: false, trace: 0, stored: false });
});

test("Enter activates a focused paste Cancel and the full payload is available for inspection", async ({ page }) => {
  const { input } = await terminal(page);
  const before = await typed(page);
  const payload = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
  await input.focus();
  await input.evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
  }, payload);
  const dialog = page.getByTestId("term-paste-confirm");
  await expect(page.getByTestId("term-paste-ok")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("term-paste-cancel")).toBeFocused();
  const preview = await page.getByTestId("term-paste-preview").evaluate(el => ({
    full: el.textContent?.includes("seven"), scroll: getComputedStyle(el).overflowY,
  }));
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await typed(page)).toBe(before);
  expect(preview).toEqual({ full: true, scroll: "auto" });
});

test("a deferred clipboard read cannot paste after the dock goes away", async ({ page }) => {
  await terminal(page);
  const before = await typed(page);
  await page.evaluate(() => {
    navigator.clipboard.readText = () => new Promise(resolve => {
      window.addEventListener("test-clipboard-ready", () => resolve("delayed"), { once: true });
    });
  });
  await page.getByTestId("tkey-paste").tap();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.getByTestId("term-dock")).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("test-clipboard-ready")));
  expect(await typed(page)).toBe(before);
});

test("a failed copy reports a clipboard error instead of success", async ({ page }) => {
  await terminal(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.getByTestId("tkey-select").tap();
  await page.getByTestId("term-select-copy").tap();
  await expect(page.getByTestId("term-select-notice")).toContainText("Could not copy");
});

test("a session switch starts with an empty closed keyboard and releases Ctrl while keeping each draft", async ({ page }) => {
  const jump = async (id: string) => {
    await page.evaluate(async id => {
      const { getStore } = await import("/src/state/store.ts" as string);
      getStore().actions.openSession(id);
    }, id);
    await expect(toggle).toHaveAttribute("aria-controls", "term-ime-" + id);
  };
  const toggle = page.getByTestId("term-ime-toggle");
  const ctrl = page.getByTestId("tkey-ctrl");
  const field = page.getByTestId("term-ime-input");
  const a = await terminal(page);
  await toggle.tap();
  await field.fill("첫 초안");
  await ctrl.tap();
  await expect(ctrl).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

  const b = await terminal(page);
  expect(b.id).not.toBe(a.id);
  await expect(toggle).toHaveAttribute("aria-controls", "term-ime-" + b.id);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(ctrl).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("term-ime-form")).toBeHidden();
  await toggle.tap();
  await expect(field).toHaveValue("");
  await field.fill("둘째 초안");
  await jump(a.id);
  await expect(ctrl).toHaveAttribute("aria-pressed", "false");
  await expect(field).toHaveValue("첫 초안");
  await jump(b.id);
  await expect(field).toHaveValue("둘째 초안");
  expect(await terminalWrites(page, "agent", a.id)).toEqual([]);
  expect(await terminalWrites(page, "agent", b.id)).toEqual([]);
});

test("a foreground change leaves a multiline draft recoverable but cannot send it to the shell", async ({ page }) => {
  const { id, pty } = await terminal(page, "shell");
  const foreground = (agent: string | null) => page.evaluate(({ id, pty, agent }) => {
    const w = window as unknown as App;
    const target = w.__omherSessions.inputTarget(id);
    w.__omherEmitSessionFg({ id: pty, agent });
    return target !== w.__omherSessions.inputTarget(id);
  }, { id, pty, agent });
  expect(await foreground("claude")).toBe(true);
  await page.getByTestId("term-ime-toggle").tap();
  await page.getByTestId("term-ime-expand").tap();
  const content = "first\n둘째";
  await page.getByTestId("term-ime-textarea").fill(content);
  const writes = () => terminalWrites(page, "shell", id);
  const before = await writes();
  expect(await foreground(null)).toBe(true);
  await expect(page.getByTestId("term-ime-form")).toBeHidden();
  expect(await writes()).toEqual(before);
  await expect(page.getByTestId("term-ime-send")).toBeDisabled();
  await expect(page.getByTestId("term-ime-toggle")).toBeDisabled();
  await page.getByTestId("term-ime-recover").tap();
  await expect(page.getByTestId("term-ime-textarea")).toHaveValue(content);
  expect(await writes()).toEqual(before);
  await page.getByTestId("term-ime-send").tap();
  await expect.poll(async () => (await writes()).slice(before.length).join("")).toBe("first\r둘째\r");
});

for (const outcome of ["accepted", "failed"] as const) {
  test(`an old ${outcome} send resolves after two foreground changes without sending again`, async ({ page }) => {
    const { id, pty } = await terminal(page, "shell");
    const program = (agent: string | null) => page.evaluate(({ agent, pty }) => {
      (window as unknown as App).__omherEmitSessionFg({ id: pty, agent });
    }, { agent, pty });
    await program("claude");
    const ack = await page.evaluateHandle(async () => {
      const { getShellHost } = await import("/src/terminal/host.ts" as string);
      const host = getShellHost();
      const write = host.write.bind(host);
      let finish: ((ok: boolean) => void) | undefined;
      host.write = async (id: number, data: string, shield?: boolean) => {
        host.write = write;
        await write(id, data, shield);
        return new Promise<void>((resolve, reject) => {
          finish = ok => ok ? resolve() : reject(new Error("reply lost"));
        });
      };
      return (ok: boolean) => {
        if (!finish) throw new Error("Missing send");
        finish(ok);
      };
    });
    const input = page.getByTestId("term-ime-input");
    await page.getByTestId("term-ime-toggle").tap();
    await input.fill("old draft");
    await page.getByTestId("term-ime-send").tap();
    await expect(input).toHaveAttribute("readonly", "");
    await program(null);
    const toggle = page.getByTestId("term-ime-toggle");
    await expect(toggle).toBeDisabled();
    await expect(page.getByTestId("term-ime-form")).toBeHidden();
    await program("claude");
    await expect(toggle).toBeDisabled();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.getByTestId("term-dock")).toHaveCount(0);
    await ack.evaluate((finish, ok) => finish(ok), outcome === "accepted");
    await ack.dispose();
    await page.setViewportSize({ width: 390, height: 844 });
    const recover = page.getByTestId("term-ime-recover");
    if (outcome === "failed") {
      await expect(recover).toBeVisible();
      await recover.tap();
      await expect(input).toHaveValue("old draft");
      await program(null);
      await page.getByTestId("term-ime-discard").tap();
    }
    await expect(toggle).toBeEnabled();
    await expect(recover).toHaveCount(0);
    await toggle.tap();
    await expect(input).toHaveValue("");
    await input.fill("new text");
    await expect(input).toHaveValue("new text");
    expect(await terminalWrites(page, "shell", id)).toEqual(["old draft\r"]);
  });
}

test("a multiline draft stays visible, survives rotation and only its explicit Send writes it", async ({ page }) => {
  await terminal(page);
  await page.getByTestId("term-ime-toggle").tap();
  await page.getByTestId("term-ime-expand").tap();
  const area = page.getByTestId("term-ime-textarea");
  const content = "first\n둘째";
  await area.fill(content);
  const collapse = page.getByTestId("term-ime-expand");
  await expect(collapse).toBeDisabled();
  await collapse.evaluate((button: HTMLButtonElement) => button.click());
  await expect(area).toHaveValue(content);
  await area.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 3));
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.getByTestId("term-dock")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(area).toHaveValue(content);
  await expect(area).toBeFocused();
  expect(await area.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([1, 3]);
  const before = await typed(page);
  await page.getByTestId("term-ime-send").tap();
  await expect.poll(() => typed(page)).toBe(before + "first\r둘째\r");
});

for (const surface of ["xterm", "line"]) {
  test(`Chromium composing Enter commits only the chosen text in the ${surface}`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "CDP input method events are Chromium's");
    const { input } = await terminal(page);
    if (surface === "line") await page.getByTestId("term-ime-toggle").tap();
    const field = surface === "line" ? page.getByTestId("term-ime-input") : input;
    await field.focus();
    const before = await typed(page);
    const cdp = await page.context().newCDPSession(page);
    for (const text of ["ㄱ", "그", "글"]) {
      await cdp.send("Input.imeSetComposition", { text, selectionStart: 1, selectionEnd: 1 });
    }
    await page.keyboard.press("Enter");
    expect(await typed(page)).toBe(before);
    await cdp.send("Input.insertText", { text: "글" });
    await cdp.detach();
    if (surface === "line") await expect(field).toHaveValue("글");
    else await expect.poll(() => typed(page)).toBe(before + "글");
    await page.keyboard.press("Enter");
    await expect.poll(() => typed(page)).toBe(before + "글\r");
  });
}

test("a held 2-Set syllable reaches xterm before the dock arrow", async ({ page }) => {
  const { input } = await terminal(page);
  await input.focus();
  const before = await typed(page);
  await input.evaluate(el => {
    for (const [inputType, data] of [["insertText", "ㅎ"], ["insertReplacementText", "한"]]) {
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data, inputType }));
    }
  });
  await page.getByTestId("tkey-up").tap();
  expect(await typed(page)).toBe(before + "한\x1b[A");
});

test("the held arrow ends with its pane, even while the finger stays down", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP is required to hold one finger while another touches the opposite pane");
  const a = await terminal(page);
  const b = await terminal(page);
  await page.evaluate(async ([a, b]) => (await import("/src/sessions/SplitView.tsx" as string)).splitWith(a, b, "right"), [a.id, b.id]);
  const pane = (id: string) => page.locator(`[data-testid="split-pane"][data-session="${id}"]`);
  await expect(pane(b.id)).toHaveAttribute("data-focused", "true");
  const arrow = page.getByTestId("tkey-up");
  await arrow.scrollIntoViewIfNeeded();
  const key = await arrow.boundingBox();
  const other = await pane(a.id).boundingBox();
  if (!key || !other) throw new Error("Missing pane or key");
  const first = { id: 1, x: key.x + key.width / 2, y: key.y + key.height / 2 };
  const second = { id: 2, x: other.x + other.width / 2, y: other.y + other.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  await page.clock.install();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [first] });
  await page.clock.runFor(600);
  const sent = async () => (await terminalWrites(page, "agent", b.id)).join("");
  await expect.poll(sent).toContain("\x1b[A");
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [first, second] });
  await expect(pane(a.id)).toHaveAttribute("data-focused", "true");
  const atSwitch = await sent();
  await page.clock.runFor(600);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
  expect(await sent()).toBe(atSwitch);
  expect(await page.evaluate(pty => (window as unknown as App).__omherSessionCalls.some(c => c.id === pty && c.op === "write"), a.pty)).toBe(false);
});

test("a paste confirmation expires when the relay is gone", async ({ page }) => {
  const { input } = await terminal(page);
  await input.focus();
  await input.evaluate(el => {
    const dt = new DataTransfer();
    dt.setData("text/plain", "one\ntwo");
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
  });
  const button = page.getByTestId("term-paste-ok");
  await expect(button).toBeFocused();
  const before = await typed(page);
  await button.evaluate((el: HTMLButtonElement) => {
    window.dispatchEvent(new CustomEvent("omher-relay-down"));
    el.click();
  });
  expect(await typed(page)).toBe(before);
  await expect(button).toHaveCount(0);
});

test("a deferred clipboard read expires on disconnect, even in the same pane", async ({ page }) => {
  await terminal(page);
  const before = await typed(page);
  await page.evaluate(() => {
    navigator.clipboard.readText = () => new Promise(resolve => {
      window.addEventListener("test-clipboard-ready", () => resolve("delayed"), { once: true });
    });
  });
  await page.getByTestId("tkey-paste").tap();
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("omher-relay-down"));
    window.dispatchEvent(new Event("test-clipboard-ready"));
  });
  expect(await typed(page)).toBe(before);
});

test("pasting several lines into the line editor preserves line breaks and caret", async ({ page }) => {
  await terminal(page);
  const before = await typed(page);
  await page.getByTestId("term-ime-toggle").tap();
  const field = page.getByTestId("term-ime-input");
  await field.fill("abc");
  await field.evaluate((el: HTMLInputElement) => {
    el.setSelectionRange(1, 2);
    const dt = new DataTransfer();
    dt.setData("text/plain", "1\r\n2");
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
  });
  const area = page.getByTestId("term-ime-textarea");
  await expect(area).toHaveValue("a1\n2c", { timeout: 1500 });
  await expect(area).toBeFocused();
  expect(await area.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(4);
  expect(await typed(page)).toBe(before);
});

test("refusing a line write keeps a readable, editable draft", async ({ page }) => {
  await terminal(page);
  await page.getByTestId("term-ime-toggle").tap();
  const field = page.getByTestId("term-ime-input");
  await field.fill("keep me");
  await page.evaluate(async () => {
    const host = (await import("/src/sessions/host.ts" as string)).getHost();
    host.write = () => Promise.reject(new Error("offline"));
  });
  await page.getByTestId("term-ime-send").tap();
  await expect(page.getByTestId("term-keys-notice")).toBeVisible();
  await expect(field).toBeEditable();
  await expect(field).toHaveValue("keep me");
});

for (const [trigger, sheet, initial] of [
  ["tkey-edit-bar", "keybar-editor-modal", "keybar-close"],
  ["tkey-select", "term-select-overlay", "term-select-close"],
  ["tkey-secret", "secret-input-sheet", "secret-input-field"],
]) {
  test(`keyboard focus stays in ${sheet} and returns to the opener after Escape`, async ({ page }) => {
    await terminal(page);
    const opener = page.getByTestId(trigger);
    await opener.focus();
    await page.keyboard.press("Enter");
    const modal = page.getByTestId(sheet);
    await expect(modal).toBeVisible();
    await expect(page.getByTestId(initial)).toBeFocused({ timeout: 1000 });
    const controls = modal.locator("button:enabled,input:enabled");
    await controls.last().focus();
    await page.keyboard.press("Tab");
    await expect(controls.first()).toBeFocused({ timeout: 1000 });
    await page.keyboard.press("Shift+Tab");
    await expect(controls.last()).toBeFocused({ timeout: 1000 });
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0, { timeout: 1000 });
    await expect(opener).toBeFocused();
  });
}

test("dragging the start handle picks the line at release without an extra step", async ({ page }) => {
  await terminal(page);
  await feed(page, screen + "first\r\nsecond\r\nthird\r\nfourth");
  await page.getByTestId("tkey-select").tap();
  const handle = page.getByTestId("term-select-handle-start");
  const rect = await handle.boundingBox();
  const row = await page.getByTestId("term-select-line-2").boundingBox();
  if (!rect || !row) throw new Error("Missing selection handle or line");
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2, { steps: 4 });
  await expect(handle).toContainText("L3");
  await page.mouse.up();
  await expect(handle).toContainText("L3", { timeout: 1000 });
});

test("a bracketed direct send reaches the mock CLI as its exact multiline body followed by one Enter", async ({ page }) => {
  const { id } = await terminal(page);
  const idle = screen + "\x1b[?2004h────────────────────────\r\n❯ \r\n\r\n\r\n\r\n\r\n────────────────────────\x1b[2;3H";
  await feed(page, idle);
  const before = await typed(page);
  const text = "test alpha\nsecond";
  await page.evaluate(async ({ id, text }) => {
    const { getTermShare } = await import("/src/sessions/termShare.ts" as string);
    void getTermShare().send(id, text);
  }, { id, text });
  await expect.poll(() => typed(page)).toBe(before + "\x1b[200~" + text + "\x1b[201~\r");
});
