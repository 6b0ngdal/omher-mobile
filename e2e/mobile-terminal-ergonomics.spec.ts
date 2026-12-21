// Wave 4 mobile terminal ergonomics, touch selection, multilingual secret shield, key bar editor,
// TerminalPeek overlay, high-volume burst output responsiveness, and desktop zero-regression E2E.
import { expect, test, type Page } from "@playwright/test";
import { mock, openApp } from "./term-find-helpers";

type W = {
  __omherSessions: {
    startTerminal(agent: string, cwd?: string): string | null;
    ptyOf(id: string): number | null;
  };
  __omherSessionCalls?: { op: string; id?: number; data?: string }[];
  __omherMockOut(id: number, d: string): boolean;
};

async function openMockTerminal(page: Page) {
  await openApp(page);
  const id = (await page.evaluate(() => (window as unknown as W).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
  await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("(mock)");
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}

const writes = (page: Page, pty: number) =>
  page.evaluate(
    (p) => ((window as unknown as W).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""),
    pty,
  );

test.describe("mobile terminal ergonomics, secret shield & burst responsiveness", () => {
  test.beforeEach(async () => {
    await mock("mock.reset");
  });

  test("supports custom keys, exact multiline input, a shielded write, touch quotes and TerminalPeek across phone widths", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { id, pty } = await openMockTerminal(page);

    // 1. Resting TermKeys bar stays 44px; open & expand multi-line TermIme then reset on send
    const keysBar = page.getByTestId("term-keys");
    await expect(keysBar).toBeVisible();
    const restBox = await keysBar.boundingBox();
    expect(restBox?.height).toBe(44);

    await page.getByTestId("term-ime-toggle").click();
    await expect(page.getByTestId("term-ime-input")).toBeVisible();
    await page.getByTestId("term-ime-expand").click();
    await expect(page.getByTestId("term-ime-textarea")).toBeVisible();
    await page.getByTestId("term-ime-textarea").fill("echo line1\necho line2");
    const beforeSend = (await writes(page, pty)).length;
    await page.getByTestId("term-ime-send").click();
    await expect.poll(async () => (await writes(page, pty)).slice(beforeSend).join("")).toBe("echo line1\recho line2\r");
    await expect(page.getByTestId("term-ime-form")).toHaveAttribute("data-multiline", "false");

    // 2. Key Bar Editor: add custom key + preset, verify rendered on bar, then Undo / Reset
    await page.getByTestId("tkey-edit-bar").click();
    await expect(page.getByTestId("keybar-editor-modal")).toBeVisible();
    await page.getByTestId("keybar-preset-preset-ctrl-z").click();
    await page.getByTestId("keybar-custom-label").fill("Run");
    await page.getByTestId("keybar-custom-text").fill("ls -la");
    await page.getByTestId("keybar-custom-submit").click();
    await page.getByTestId("keybar-close").click();
    await expect(page.getByTestId("tkey-custom-1")).toBeVisible();
    await expect(page.getByTestId("tkey-preset-ctrl-z")).toBeVisible();

    const beforeCustom = (await writes(page, pty)).length;
    await page.getByTestId("tkey-custom-1").click();
    await expect.poll(async () => (await writes(page, pty)).slice(beforeCustom).join("")).toBe("ls -la");

    // 3. Multilingual Secret Input Shield: auto-detect Korean prompt -> Cancel sends Ctrl+C; English prompt -> Submit sends secret+CR with ZERO storage leak
    await page.evaluate((p) => (window as unknown as W).__omherMockOut(p, "\r\n[sudo] user의 암호: "), pty);
    await expect(page.getByTestId("secret-input-sheet")).toBeVisible();
    const beforeCancel = (await writes(page, pty)).length;
    await page.getByTestId("secret-cancel").click();
    await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
    await expect.poll(async () => (await writes(page, pty)).slice(beforeCancel).join("")).toBe("\x03");

    await page.evaluate((p) => (window as unknown as W).__omherMockOut(p, "\r\nPassword: "), pty);
    await expect(page.getByTestId("secret-input-sheet")).toBeVisible();
    await expect(page.getByTestId("secret-input-sheet")).toContainText("terminal history");
    const secretVal = "S3cr3t-Zero-Leak-9876!";
    await page.getByTestId("secret-input-field").fill(secretVal);
    const beforeSecret = (await writes(page, pty)).length;
    const matched = await page.evaluateHandle(async ({ pty, secretVal }) => {
      const { getHost } = await import("/src/sessions/host.ts" as string);
      const host = getHost();
      const write = host.write.bind(host);
      const matches: boolean[] = [];
      host.write = (id: number, data: string, shield?: boolean) => {
        matches.push(id === pty && data === `${secretVal}\r` && shield === true);
        return write(id, data, shield);
      };
      return () => {
        host.write = write;
        return matches;
      };
    }, { pty, secretVal });
    await page.getByTestId("secret-submit").click();
    await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
    expect(await matched.evaluate(finish => finish())).toEqual([true]);
    await matched.dispose();
    expect((await writes(page, pty)).slice(beforeSecret)).toEqual([""]);

    const leaked = await page.evaluate((needle) => {
      const ls = Object.values(localStorage).join("\n");
      const ss = Object.values(sessionStorage).join("\n");
      return ls.includes(needle) || ss.includes(needle);
    }, secretVal);
    expect(leaked).toBe(false);

    // 4. After 20,000 queued lines, Ctrl+C still goes to the same terminal.
    await page.evaluate((p) => {
      const w = window as unknown as W;
      let chunk = "";
      for (let i = 1; i <= 500; i++) chunk += `burst-line-${i} 0123456789abcdef\r\n`;
      for (let b = 0; b < 40; b++) w.__omherMockOut(p, chunk);
    }, pty);
    const beforeInt = (await writes(page, pty)).length;
    await page.getByTestId("tkey-int").click();
    await expect.poll(async () => (await writes(page, pty)).slice(beforeInt).join("")).toContain("\x03");

    // 5. Frozen Touch Selection Overlay: works even after tmux mouse mode escape; Quote inserts into draft (unsent)
    await page.evaluate((p) => (window as unknown as W).__omherMockOut(p, "\x1b[?1000h\r\nselectable-frozen-line-alpha\r\nselectable-frozen-line-beta\r\n"), pty);
    await expect(page.locator(`[data-testid="terminal"][data-session="${id}"] .xterm-rows`)).toContainText("selectable-frozen-line-beta");
    await page.getByTestId("tkey-select").click();
    await expect(page.getByTestId("term-select-overlay")).toBeVisible();
    await expect(page.getByTestId("term-select-lines")).toContainText("selectable-frozen-line-alpha");
    await page.getByTestId("term-select-quote").click();
    await expect(page.getByTestId("term-select-notice")).toBeVisible();
    await page.getByTestId("term-select-close").click();

    await page.getByTestId("session-terminal-toggle").click();
    await expect(page.getByTestId("term-chat")).toBeVisible();
    await expect(page.getByTestId("term-chat").getByTestId("composer")).toHaveValue(/selectable-frozen-line-alpha/);
    await expect(page.getByTestId("term-peek-open")).toHaveCount(0);
    await page.getByTestId("context-ring").click();
    await page.getByTestId("term-peek-open").click();
    await expect(page.getByTestId("terminal-peek")).toBeVisible();
    await page.getByTestId("terminal-peek-close").click();
    await expect(page.getByTestId("terminal-peek")).toHaveCount(0);

    // Zero horizontal overflow on 390x844 and 412x915
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
    await page.setViewportSize({ width: 412, height: 915 });
    await page.getByTestId("context-ring").click();
    await page.getByTestId("term-peek-open").click();
    await expect(page.getByTestId("terminal-peek")).toBeInViewport({ ratio: 0.99 });
    await page.getByTestId("terminal-peek-close").click();
    await expect(page.getByTestId("term-chat").getByTestId("composer")).toHaveValue(/selectable-frozen-line-alpha/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  });

  test("desktop viewport (1280x800) keeps TermKeys and TerminalPeek hidden (zero regression)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openMockTerminal(page);
    await expect(page.getByTestId("term-keys")).toHaveCount(0);
    await page.getByTestId("session-terminal-toggle").click();
    await expect(page.getByTestId("term-chat")).toBeVisible();
    await expect(page.getByTestId("term-peek-open")).toHaveCount(0);
  });
});

test("an interrupt reaches the correct PTY while 20,000 lines are arriving on a 412px phone", async ({ page }, testInfo) => {
  await mock("mock.reset");
  await page.setViewportSize({ width: 320, height: 640 });
  const { pty } = await openMockTerminal(page);
  const interrupt = page.getByTestId("tkey-int");
  await expect(interrupt).toBeInViewport({ ratio: 0.99 });
  if (process.env.OMHER_SHOTS) await page.screenshot({ path: `${process.env.OMHER_SHOTS}/interrupt-320.png` });
  await page.setViewportSize({ width: 412, height: 915 });
  await expect(interrupt).toBeInViewport({ ratio: 0.99 });
  const run = await interrupt.evaluateHandle(async (element, pty) => {
    const { getHost } = await import("/src/sessions/host.ts" as string);
    const host = getHost();
    const write = host.write.bind(host);
    const samples: { id: number; batches: number; fromPointerDownMs: number }[] = [];
    let batches = 0;
    let down = -1;
    element.addEventListener("pointerdown", (e) => { down = e.timeStamp; }, { once: true });
    host.write = (id: number, data: string, shield?: boolean) => {
      if (data === "\x03") samples.push({ id, batches, fromPointerDownMs: performance.now() - down });
      return write(id, data, shield);
    };
    const chunk = "while-typing 0123456789abcdef\r\n".repeat(200);
    const pump = () => {
      (window as unknown as W).__omherMockOut(pty, chunk);
      if (++batches < 100) requestAnimationFrame(pump);
    };
    pump();
    return { status: () => ({ batches, down, samples }), restore: () => { host.write = write; } };
  }, pty);
  await interrupt.click();
  await expect.poll(() => run.evaluate(r => r.status().batches), { timeout: 15000 }).toBe(100);
  const status = await run.evaluate(r => { r.restore(); return r.status(); });
  await run.dispose();
  await testInfo.attach("mock-key-to-pty", { body: JSON.stringify(status), contentType: "application/json" });
  if (process.env.OMHER_SHOTS) console.log("mock-key-to-pty", JSON.stringify(status));
  expect(status.down).toBeGreaterThanOrEqual(0);
  expect(status.samples).toHaveLength(1);
  expect(status.samples[0].id).toBe(pty);
  expect(status.samples[0].batches).toBeGreaterThan(0);
  expect(status.samples[0].batches).toBeLessThan(100);
  expect((await writes(page, pty)).filter(d => d === "\x03")).toHaveLength(1);
});
