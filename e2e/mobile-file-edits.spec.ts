import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { mockOp } from "./narrow-check";
import { allTerminalWrites } from "./term-writes";

const source = { bot: "friren", path: "src/app.ts" };
const first = "export const message = '초안 A';";
const newer = first + "\n// 途中 B";
const existing = "기존 초안 EN keep me";
const editor = (page: Page) => page.getByTestId("file-editor-textarea");
const save = (page: Page) => page.getByTestId("file-editor-save");
const disk = () => mockOp("files.read", source) as Promise<{ text: string; mtime_ns: number; sha256: string; version?: string; mtime_ns_exact?: string }>;

type Call = { op: string; id: string; content?: string; bot?: string; cwd?: string; path?: string };
type Reply = { ok: boolean; id: string; result: Record<string, unknown> };

async function intercept(page: Page) {
  const calls: Call[] = [];
  const link = {
    connections: 0,
    drop: async () => {},
    calls: (op: string) => calls.filter(c => c.op === op),
    before: (_req: Call, _client: WebSocketRoute) => false,
    after: (_req: Call, _reply: Reply, _client: WebSocketRoute) => false,
  };
  await page.routeWebSocket(/\?token=e2e$/, client => {
    const server = client.connectToServer();
    const requests = new Map<string, Call>();
    link.connections++;
    link.drop = async () => {
      await client.close({ code: 1012, reason: "connection lost" });
      await server.close();
    };
    client.onMessage(raw => {
      const req: Call = JSON.parse(String(raw));
      calls.push(req);
      requests.set(req.id, req);
      if (!link.before(req, client)) server.send(raw);
    });
    server.onMessage(raw => {
      const reply: Reply = JSON.parse(String(raw));
      const req = requests.get(reply.id);
      if (!req || !link.after(req, reply, client)) client.send(raw);
    });
  });
  return link;
}

function holdReply(link: Awaited<ReturnType<typeof intercept>>, op: string, path?: string) {
  let release: (() => void) | undefined;
  link.after = (req, reply, client) => {
    if (release || req.op !== op || !reply.ok || (path && req.path !== path)) return false;
    release = () => client.send(JSON.stringify(reply));
    return true;
  };
  return async () => {
    await expect.poll(() => !!release).toBe(true);
    return release!;
  };
}

function startTerminal(page: Page, cwd = "/work/example") {
  return page.evaluate(async folder => {
    const { getSessions } = await import("/src/sessions/sessions.ts" as string);
    return getSessions().startTerminal("claude", folder);
  }, cwd);
}

async function boot(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
}

async function chat(page: Page, bot = source.bot) {
  await page.getByTestId("menu").click();
  await page.getByTestId("bot-" + bot).click();
  await expect(page.getByTestId("composer")).toBeVisible();
}

async function files(page: Page) {
  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-files").click();
}

async function openFile(page: Page) {
  await files(page);
  await page.getByTestId("files-row-src").click();
  await page.getByTestId("files-row-app.ts").click();
  await expect(page.getByTestId("file-code-viewer")).toBeVisible();
}

async function edit(page: Page) {
  await boot(page);
  await chat(page);
  await openFile(page);
  await page.getByTestId("file-viewer-edit-toggle").click();
  await editor(page).fill(first);
}

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test.beforeEach(async ({ page }) => {
  await mockOp("mock.reset");
  await page.addInitScript(() => {
    localStorage.setItem("omher.lang", "en");
    Object.assign(window, { __omherMockAgents: ["claude", "codex", "omh"] });
  });
});

test("deleting text between CR and LF still leaves an empty line after save and reopen", async ({ page }) => {
  const original = await disk();
  await mockOp("files.write", {
    ...source, content: "가\rb\nc\r\n", expected_sha256: original.sha256, expected_mtime_ns: original.mtime_ns,
    expected_mtime_ns_exact: original.mtime_ns_exact, expected_version: original.version,
  });
  await boot(page);
  await chat(page);
  await openFile(page);
  const edit = page.getByTestId("file-viewer-edit-toggle");
  await edit.click();
  await expect(editor(page)).toHaveValue("가\nb\nc\n");
  await editor(page).fill("가\n\nc\n");
  await save(page).click();
  await expect(page.getByTestId("file-saved-notice")).toBeVisible();
  expect((await disk()).text).toBe("가\r\r\nc\r\n");
  await edit.click();
  await expect(editor(page)).toHaveValue("가\n\nc\n");
});

test("a delayed save updates the revision but keeps later edits in the editor", async ({ page }) => {
  const link = await intercept(page);
  const held = holdReply(link, "files.write");
  await edit(page);
  await save(page).click();
  const release = await held();
  await expect(save(page)).toBeDisabled();
  await editor(page).fill(newer);
  release();
  await expect(save(page)).toBeEnabled();
  await expect(editor(page)).toHaveValue(newer);
  await expect(page.getByTestId("file-saved-notice")).toHaveCount(0);
  const a = await disk();
  expect(a.text).toBe(first);
  await save(page).click();
  await expect(page.getByTestId("file-saved-notice")).toBeVisible();
  expect(link.calls("files.write").map(c => c.content)).toEqual([first, newer]);
  expect((await disk()).text).toBe(newer);
});

test("unrelated approval leaves a focused editor and its selection intact without a reload", async ({ page }) => {
  const link = await intercept(page);
  await edit(page);
  await editor(page).evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(2, 7));
  const reads = link.calls("files.read").length;
  await mockOp("mock.ask", { bot: "default" });
  await expect.poll(() => page.evaluate(async () => {
    const { getStore, selectAsks } = await import("/src/state/store.ts" as string);
    return selectAsks(getStore().getState()).length;
  })).toBeGreaterThan(0);
  await expect(editor(page)).toHaveValue(first);
  await expect(editor(page)).toBeFocused();
  expect(await editor(page).evaluate(node => (node as HTMLTextAreaElement).selectionEnd)).toBe(7);
  expect(link.calls("files.read")).toHaveLength(reads);
});

test("a draft stays with its bot across tabs, closing the panel, and viewing the same path elsewhere", async ({ page }) => {
  const link = await intercept(page);
  await edit(page);
  await page.getByTestId("panel-tab-pr").click();
  await expect(page.getByTestId("file-editor")).toHaveCount(0);
  await page.getByTestId("panel-tab-files").click();
  await expect(editor(page)).toHaveValue(first);
  await page.getByTestId("panel-close-head").click();
  await chat(page, "kami");
  await openFile(page);
  await page.getByTestId("file-viewer-edit-toggle").click();
  await expect(editor(page)).not.toHaveValue(first);
  await editor(page).fill(newer);
  await page.getByTestId("panel-close-head").click();
  await chat(page);
  await files(page);
  await expect(editor(page)).toHaveValue(first);
  expect(link.calls("files.write")).toHaveLength(0);
  expect(await page.evaluate(text => [localStorage, sessionStorage].some(storage => JSON.stringify(storage).includes(text)), first)).toBe(false);
});

for (const stage of ["unsent", "request", "response"] as const) {
  test("disconnect at " + stage + " preserves the draft without replay", async ({ page }) => {
    const link = await intercept(page);
    await edit(page);
    const original = await disk();
    const reads = link.calls("files.read").length;
    const cut = (req: Call) => {
      if (req.op !== "files.write") return false;
      void link.drop();
      return true;
    };
    if (stage === "unsent") await link.drop();
    else {
      if (stage === "request") link.before = cut;
      else link.after = cut;
      await save(page).click();
    }
    await expect.poll(() => link.connections).toBeGreaterThan(1);
    await expect.poll(() => link.calls("files.read").length).toBeGreaterThan(reads);
    await expect(editor(page)).toHaveValue(first);
    await expect(page.getByTestId("file-saved-notice")).toHaveCount(0);
    if (stage === "unsent") await expect(save(page)).toBeEnabled();
    else {
      await expect(page.getByTestId("file-conflict-banner")).toContainText(/could not confirm/i);
      await expect(save(page)).toBeDisabled();
    }
    expect(link.calls("files.write")).toHaveLength(stage === "unsent" ? 0 : 1);
    expect((await disk()).text).toBe(stage === "response" ? first : original.text);
  });
}

test("edit echoes exact nanoseconds and opaque version, including the first save's new revision", async ({ page }) => {
  const link = await intercept(page);
  await edit(page);
  const original = await disk();
  expect(original.mtime_ns_exact).toBe("1700000000123456789");
  expect(original.version).toMatch(/^[a-f0-9]{64}$/);
  await save(page).click();
  await expect(page.getByTestId("file-saved-notice")).toBeVisible();
  const saved = await disk();
  expect(saved.mtime_ns).toBe(original.mtime_ns);
  expect(saved.mtime_ns_exact).toBe("1700000000123456790");
  expect(saved.version).not.toBe(original.version);
  await page.getByTestId("file-viewer-edit-toggle").click();
  await editor(page).fill(newer);
  await save(page).click();
  await expect(page.getByTestId("file-saved-notice")).toBeVisible();
  expect((await disk()).text).toBe(newer);
  expect(link.calls("files.write")).toEqual([original, saved].map(revision => expect.objectContaining({
    ...source, cwd: "/w/workspace", expected_sha256: revision.sha256, expected_mtime_ns: revision.mtime_ns,
    expected_mtime_ns_exact: revision.mtime_ns_exact, expected_version: revision.version,
  })));
});

test("a conflict never claims to copy without a clipboard or discards edits on a failed reload", async ({ page }) => {
  const link = await intercept(page);
  await edit(page);
  const original = await disk();
  const other = "export const message = 'other writer';";
  await mockOp("files.write", {
    ...source, content: other, expected_sha256: original.sha256, expected_mtime_ns: original.mtime_ns,
    expected_mtime_ns_exact: original.mtime_ns_exact, expected_version: original.version,
  });
  await save(page).click();
  await expect(page.getByTestId("file-conflict-banner")).toBeVisible();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  const copy = page.getByTestId("file-conflict-copy");
  await copy.click();
  await expect(page.getByTestId("file-copy-error")).toBeVisible();
  await expect(copy).toHaveText("Copy my edits");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async () => { throw new Error("Permission denied"); } },
    });
  });
  await copy.click();
  await expect(page.getByTestId("file-copy-error")).toBeVisible();
  await expect(copy).toHaveText("Copy my edits");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
    });
  });
  await copy.click();
  await expect(copy).toHaveText("Copied");
  expect(await page.evaluate(() => document.body.dataset.copied)).toBe(first);
  await editor(page).fill(newer);
  await expect(copy).toHaveText("Copy my edits");
  await editor(page).fill(first);
  await expect(editor(page)).toHaveValue(first);
  await expect(save(page)).toBeDisabled();
  await page.getByTestId("file-conflict-reload").click();
  await expect(page.getByTestId("file-confirm-discard")).toContainText("Discard");
  await page.getByTestId("file-keep-edits").click();
  await expect(editor(page)).toHaveValue(first);
  link.before = (req, client) => {
    if (req.op !== "files.read") return false;
    client.send(JSON.stringify({ id: req.id, ok: false, error: { code: "io_error", message: "Disk unavailable" } }));
    return true;
  };
  await page.getByTestId("file-conflict-reload").click();
  await page.getByTestId("file-confirm-discard").click();
  await expect(page.getByTestId("file-editor-error")).toContainText("Disk unavailable");
  await expect(editor(page)).toHaveValue(first);
  link.before = () => false;
  await page.getByTestId("file-conflict-reload").click();
  await page.getByTestId("file-confirm-discard").click();
  await expect(page.getByTestId("file-code-viewer")).toContainText("other writer");
  expect(link.calls("files.write")).toHaveLength(1);
});

test("a rejected edit shows the bridge's reason and only retries on an explicit save", async ({ page }) => {
  const link = await intercept(page);
  await edit(page);
  link.before = (req, client) => {
    if (req.op !== "files.write") return false;
    client.send(JSON.stringify({ id: req.id, ok: false, error: { code: "quick_edit_disabled", message: "Editing disabled by server policy" } }));
    return true;
  };
  await save(page).click();
  await expect(page.getByTestId("file-editor-error")).toContainText("Editing disabled by server policy");
  await expect(editor(page)).toHaveValue(first);
  link.before = () => false;
  await save(page).click();
  await expect(page.getByTestId("file-saved-notice")).toBeVisible();
  expect(link.calls("files.write")).toHaveLength(2);
});

for (const target of ["terminal", "thread"]) {
  test("line quotes append only to the current " + target + " composer", async ({ page }) => {
    const link = await intercept(page);
    await boot(page);
    if (target === "terminal") {
      await startTerminal(page);
      await page.getByTestId("session-terminal-toggle").click();
      await expect(page.getByTestId("term-chat")).toBeVisible();
    } else {
      await chat(page);
      await page.evaluate(async bot => {
        const { getStore } = await import("/src/state/store.ts" as string);
        await getStore().actions.newThread(bot);
      }, source.bot);
      await expect(page.getByTestId("thread-chat")).toBeVisible();
    }
    await page.getByTestId("composer").fill(existing);
    // A thread can have no PTY at all. Observe both hosts even before the first call.
    await page.evaluate(() => { (window as unknown as { __omherSessionCalls?: unknown[] }).__omherSessionCalls ??= []; });
    const written = await allTerminalWrites(page);
    await openFile(page);
    await page.getByTestId("file-ln-2").click();
    await page.getByTestId("file-ln-3").click();
    await page.getByTestId("file-quote-btn").click();
    await page.getByTestId("details-panel").getByRole("button", { name: "Close details" }).click();
    await expect(page.getByTestId("composer")).toHaveValue(/^기존 초안 EN keep me\n\n`src\/app\.ts:L2-L3`/);
    expect(link.calls("chat.send")).toHaveLength(0);
    expect(await allTerminalWrites(page)).toEqual(written);
  });
}

test("Go to opens the highlighted file and ignores a committing IME Enter", async ({ page }) => {
  const link = await intercept(page);
  link.before = (req, client) => {
    if (req.op !== "files.search") return false;
    client.send(JSON.stringify({ id: req.id, ok: true, result: {
      root: "/w/workspace", entries: [{ path: source.path, name: "app.ts", kind: "file", size: 12, mtime_ns: 7 }],
      truncated: false,
    } }));
    return true;
  };
  await boot(page);
  await chat(page);
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  await page.keyboard.press(mac ? "Meta+p" : "Control+Shift+p");
  const input = page.getByTestId("goto-input");
  await input.fill("space");
  const row = page.locator('[data-goto-id="file:src/app.ts"]');
  await expect(row).toBeVisible();
  await expect(page.locator('[data-goto-id^="action:"]').first()).toBeVisible();
  await input.press("Home");
  const order = await page.getByTestId("goto-row").evaluateAll(rows => rows.map(r => r.getAttribute("data-goto-id")));
  for (let i = 0; i < order.indexOf("file:src/app.ts"); i++) await input.press("ArrowDown");
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await row.getAttribute("id"))!);
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await expect(input).toBeVisible();
  expect(link.calls("files.read")).toHaveLength(0);
  await input.press("Enter");
  await expect(page.getByTestId("file-code-viewer")).toBeVisible();
  expect(link.calls("files.read")).toEqual([expect.objectContaining(source)]);
});

test("dismissing the panel while saving keeps a single write tied to the correct terminal", async ({ page }) => {
  const link = await intercept(page);
  await boot(page);
  const close = () => page.getByTestId("details-panel").getByRole("button", { name: "Close details" }).click();
  const original = await startTerminal(page);
  await openFile(page);
  await page.getByTestId("file-viewer-edit-toggle").click();
  await editor(page).fill(first);
  const held = holdReply(link, "files.write");
  await save(page).click();
  const release = await held();
  await editor(page).fill(newer);
  await close();
  const second = await startTerminal(page);
  expect(second).not.toBe(original);
  await openFile(page);
  await expect(page.getByTestId("file-code-viewer")).toContainText(first);
  await expect(editor(page)).toHaveCount(0);
  release();
  await close();
  await page.evaluate(async id => {
    const { getStore } = await import("/src/state/store.ts" as string);
    getStore().actions.openSession(id);
  }, original);
  await files(page);
  await expect(editor(page)).toHaveValue(newer);
  await expect(save(page)).toBeEnabled();
  expect(link.calls("files.write")).toEqual([expect.objectContaining({ cwd: "/work/example", content: first })]);
});

const previous = (page: Page) => page.getByRole("button", { name: /Edits from other sessions/ });
const unloadProtected = (page: Page) => page.evaluate(() =>
  !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

async function copyEdits(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
    });
  });
  await page.getByRole("button", { name: "Copy my edits" }).click();
  return page.evaluate(() => document.body.dataset.copied);
}

for (const [failure, width, height] of [["removed", 390, 844], ["unavailable", 320, 568]] as const) {
  test(`recover edits in this chat beyond four recent files when the source is ${failure}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const link = await intercept(page);
    await edit(page);
    const original = await disk();
    const siblings = ["b.ts", "c.ts", "d.ts", "e.ts"];
    let changed = false;
    link.before = (req, client) => {
      if (req.op !== "files.read" || !siblings.some(name => req.path === "src/" + name)) return false;
      client.send(JSON.stringify({ id: req.id, ok: true, result: { ...original, path: req.path } }));
      return true;
    };
    link.after = (req, reply, client) => {
      if (req.op !== "files.tree") return false;
      if (changed && failure === "unavailable") {
        client.send(JSON.stringify({ id: req.id, ok: false, error: { code: "io_error", message: "Folder unavailable" } }));
      } else {
        const names = changed ? siblings : ["app.ts", ...siblings];
        const entries = names.map(name => ({ name, path: "src/" + name, kind: "file", size: 10, mtime_ns: original.mtime_ns }));
        client.send(JSON.stringify({ ...reply, result: { ...reply.result, entries } }));
      }
      return true;
    };
    const back = page.getByTestId("file-viewer-back");
    for (const name of siblings) {
      await back.click();
      await page.getByTestId("files-row-" + name).click();
      await expect(page.getByTestId("file-code-viewer")).toBeVisible();
    }
    changed = true;
    await back.click();
    if (failure === "unavailable") await expect(page.getByRole("alert")).toContainText("Folder unavailable");
    else await expect(page.getByTestId("files-recent").getByRole("button")).toHaveCount(4);
    await expect(page.getByTestId("files-row-app.ts")).toHaveCount(0);
    await expect(page.getByTestId("files-recent-app.ts")).toHaveCount(0);
    await expect(previous(page)).toHaveCount(0);
    expect(await unloadProtected(page)).toBe(true);
    if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + `/my-edits-${width}.png` });
    const mine = page.getByRole("button", { name: /Unsaved edits/ });
    await expect(mine).toBeVisible();
    if (failure === "unavailable") {
      await page.getByTestId("panel-close-head").click();
      await files(page);
      await expect(page.getByRole("alert")).toContainText("Folder unavailable");
      await expect(mine).toBeVisible();
    }
    await mine.click();
    await page.getByRole("button", { name: /src\/app\.ts/ }).click();
    const review = page.getByTestId("file-draft-text");
    await expect(review).toHaveValue(first);
    await expect(review).toHaveJSProperty("readOnly", true);
    await expect(save(page)).toHaveCount(0);
    if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + `/my-edits-review-${width}.png` });
    await expect(page.getByRole("button", { name: "Copy my edits" })).toBeInViewport({ ratio: 1 });
    expect(await copyEdits(page)).toBe(first);
    await page.getByRole("button", { name: "Discard edits" }).click();
    await expect(review).toHaveValue(first);
    if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + `/my-edits-confirm-${width}.png` });
    const confirm = page.getByRole("alert").getByRole("button", { name: "Discard edits" });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await confirm.click();
    await expect(mine).toHaveCount(0);
    expect(await unloadProtected(page)).toBe(false);
    expect(link.calls("files.read").map(req => req.path)).toEqual([source.path, ...siblings.map(name => "src/" + name)]);
    expect(link.calls("files.write")).toHaveLength(0);
    expect(await disk()).toEqual(original);
  });
}

test("after a terminal closes, recover its edits only by reviewing them in the same folder", async ({ page }) => {
  const link = await intercept(page);
  await boot(page);
  const original = await startTerminal(page);
  await openFile(page);
  await page.getByTestId("file-viewer-edit-toggle").click();
  await editor(page).fill(first);
  const close = () => page.getByTestId("details-panel").getByRole("button", { name: "Close details" }).click();
  await close();
  expect(await page.evaluate(async id => {
    const { getSessions } = await import("/src/sessions/sessions.ts" as string);
    const sessions = getSessions();
    sessions.close(id);
    return sessions.undoClose(id);
  }, original)).toBe(false);
  await startTerminal(page, "/work/other");
  await files(page);
  await expect(page.getByTestId("files-row-src")).toBeVisible();
  await expect(previous(page)).toHaveCount(0);
  await close();
  await startTerminal(page);
  await openFile(page);
  await expect(page.getByTestId("file-code-viewer")).not.toContainText(first);
  await expect(editor(page)).toHaveCount(0);
  await page.getByTestId("file-viewer-back").click();
  await expect(page.getByTestId("files-row-app.ts")).toBeVisible();
  expect(await unloadProtected(page)).toBe(true);
  const review = page.getByTestId("file-draft-text");
  await expect(review).toHaveCount(0);
  if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + "/draft-list.png" });
  await expect(previous(page)).toBeVisible();
  await previous(page).click();
  await expect(review).toHaveCount(0);
  await page.getByRole("button", { name: /src\/app\.ts/ }).click();
  await expect(review).toHaveValue(first);
  await expect(review).toHaveJSProperty("readOnly", true);
  await expect(save(page)).toHaveCount(0);
  if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + "/draft-review.png" });
  expect(await copyEdits(page)).toBe(first);
  const discard = page.getByRole("button", { name: "Discard edits" });
  await discard.click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(review).toHaveValue(first);
  expect(await unloadProtected(page)).toBe(true);
  await discard.click();
  await page.getByRole("alert").getByRole("button", { name: "Discard edits" }).click();
  await expect(previous(page)).toHaveCount(0);
  expect(await unloadProtected(page)).toBe(false);
  expect(link.calls("files.write")).toHaveLength(0);
});

test("a rotated chat can review later typing when the previous save finishes", async ({ page }) => {
  const link = await intercept(page);
  const held = holdReply(link, "files.write");
  await edit(page);
  await save(page).click();
  const release = await held();
  await editor(page).fill(newer);
  await page.getByTestId("panel-close-head").click();
  link.after = (req, reply, client) => {
    if (req.op !== "chat.open" || req.bot !== source.bot) return false;
    client.send(JSON.stringify({ ...reply, result: { ...reply.result, session_id: "new-conversation" } }));
    return true;
  };
  await page.evaluate(async bot => {
    const { getStore } = await import("/src/state/store.ts" as string);
    await getStore().actions.chatClear(bot);
  }, source.bot);
  await files(page);
  await expect(page.getByTestId("files-row-src")).toBeVisible();
  await expect(previous(page)).toHaveCount(0);
  release();
  await expect(previous(page)).toBeVisible();
  await previous(page).click();
  await page.getByRole("button", { name: /src\/app\.ts/ }).click();
  await expect(page.getByTestId("file-draft-text")).toHaveValue(newer);
  await page.getByTestId("panel-close-head").click();
  await chat(page, "kami");
  await files(page);
  await expect(page.getByTestId("files-row-src")).toBeVisible();
  await expect(previous(page)).toHaveCount(0);
  expect((await disk()).text).toBe(first);
  expect(link.calls("files.write")).toHaveLength(1);
});

test("changes typed after discard confirmation survive the delayed reload", async ({ page }) => {
  const link = await intercept(page);
  await edit(page);
  const held = holdReply(link, "files.read");
  await page.getByTestId("file-editor-cancel").click();
  await page.getByTestId("file-confirm-discard").click();
  const release = await held();
  await editor(page).fill(newer);
  await expect(save(page)).toBeDisabled();
  release();
  await expect(save(page)).toBeEnabled();
  await expect(editor(page)).toHaveValue(newer);
  expect(link.calls("files.write")).toHaveLength(0);
});

test("a save during the wake probe is never queued for automatic delivery", async ({ page }) => {
  const link = await intercept(page);
  await edit(page);
  const count = link.calls("hello").length;
  await save(page).evaluate(node => {
    window.dispatchEvent(new Event("online"));
    (node as HTMLButtonElement).click();
  });
  await expect(page.getByTestId("file-editor-error")).toContainText("Save request not sent");
  await expect.poll(() => link.calls("hello").length).toBeGreaterThan(count);
  await expect(editor(page)).toHaveValue(first);
  expect(link.calls("files.write")).toHaveLength(0);
  await save(page).click();
  await expect(page.getByTestId("file-saved-notice")).toBeVisible();
  expect(link.calls("files.write")).toHaveLength(1);
});

test("a late file read cannot replace the file picked next", async ({ page }) => {
  const link = await intercept(page);
  await boot(page);
  await chat(page);
  await files(page);
  const held = holdReply(link, "files.read", "README.md");
  await page.getByTestId("files-row-README.md").click();
  const release = await held();
  await page.getByTestId("file-viewer-back").click();
  await page.getByTestId("files-row-src").click();
  await page.getByTestId("files-row-app.ts").click();
  await page.getByTestId("file-viewer-edit-toggle").click();
  await editor(page).fill(newer);
  release();
  await page.evaluate(async () => {
    const { getStore } = await import("/src/state/store.ts" as string);
    await getStore().actions.filesRead({ bot: "friren", path: "src/app.ts" });
  });
  await expect(editor(page)).toHaveValue(newer);
  expect(link.calls("files.write")).toHaveLength(0);
});

for (const mode of ["session", "bot"]) {
  test("the " + mode + " panel keeps the first file actions below its sticky tabs", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 360 });
    await boot(page);
    if (mode === "session") {
      await startTerminal(page);
    } else await chat(page);
    await openFile(page);
    const panel = page.getByTestId("details-panel");
    const tabs = page.getByTestId("panel-tabs");
    const button = page.getByTestId("file-viewer-edit-toggle");
    const geometry = () => panel.evaluate(node => {
      const header = node.querySelector(".pn-bot-head")?.getBoundingClientRect();
      const tabs = node.querySelector(".pn-tabs")!.getBoundingClientRect();
      const edit = node.querySelector('[data-testid="file-viewer-edit-toggle"]')!.getBoundingClientRect();
      const hit = document.elementFromPoint(edit.left + edit.width / 2, edit.top + edit.height / 2);
      return {
        aligned: Math.abs(tabs.top - (header?.bottom ?? node.getBoundingClientRect().top)) < 1,
        usable: edit.top >= tabs.bottom && hit?.closest("button")?.dataset.testid === "file-viewer-edit-toggle",
      };
    });
    await expect(button).toBeVisible();
    await expect.poll(geometry).toEqual({ aligned: true, usable: true });
    await panel.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect.poll(() => panel.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    await expect(tabs).toBeInViewport({ ratio: 1 });
    expect((await geometry()).aligned).toBe(true);
    await button.evaluate(node => node.scrollIntoView({ block: "start" }));
    await expect.poll(geometry).toEqual({ aligned: true, usable: true });
    await button.click();
    await expect(editor(page)).toBeVisible();
  });
}

test("mock edits before any tree read stay in one workspace, including on reset", async () => {
  const other = { cwd: "/w/second", path: source.path };
  const initial = await disk();
  const copy = await mockOp("files.read", other) as typeof initial;
  expect(initial.text).toBe(copy.text);
  const edit = {
    content: newer,
    expected_sha256: initial.sha256,
    expected_mtime_ns: initial.mtime_ns,
    expected_mtime_ns_exact: initial.mtime_ns_exact,
    expected_version: initial.version,
  };
  await mockOp("files.write", { ...source, ...edit });
  expect((await disk()).text).toBe(newer);
  expect(await mockOp("files.read", other)).toEqual(copy);
  expect(copy.version).not.toEqual(initial.version);
  await expect(mockOp("files.write", { ...other, ...edit })).rejects.toMatchObject({ code: "changed" });
  expect(await mockOp("files.read", other)).toEqual(copy);
  const entries = await mockOp("files.search", { ...source, query: "app.ts" }) as { entries: {size: number}[] };
  expect(entries.entries[0].size).toBe(Buffer.byteLength(newer));
  await mockOp("mock.reset");
  expect(await disk()).toEqual(initial);
});
