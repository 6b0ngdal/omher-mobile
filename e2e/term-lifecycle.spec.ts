import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { Terminal } from "@xterm/xterm";
import type { SessionsStore } from "../src/sessions/sessions";
import type { SessionHost } from "../src/sessions/host";
import type { ShellHost } from "../src/terminal/host";
import { mock, openApp } from "./term-find-helpers";

type Fixture = {
  s: SessionsStore;
  host: SessionHost;
  shell: ShellHost;
  leave(code: number): void;
  out(bytes: string): void;
  writes: [number, string][];
  sizes: [number, number][];
  raw(): Terminal;
  calls: string[];
  release(): void;
  observed: string[];
};
declare global {
  interface Window { lifecycle: Fixture }
}

test.beforeEach(async ({ page }) => {
  await mock("mock.reset");
  await openApp(page, { term: { gpu: "off", keepHistory: true } });
  await page.evaluate(async () => {
    const s = (await import("/src/sessions/sessions.ts" as string)).getSessions() as SessionsStore;
    const host = (await import("/src/sessions/host.ts" as string)).getHost() as SessionHost;
    const shell = (await import("/src/terminal/host.ts" as string)).getShellHost() as ShellHost;
    await s.loadAgents();
    const writes: Fixture["writes"] = [];
    const fixture = window.lifecycle = {
      s, host, shell, writes, calls: [], sizes: [], observed: [],
      release() {}, leave() {}, out() {},
      raw: () => [...(window as unknown as { __omherTerms: Set<Terminal> }).__omherTerms].find(t => t.element?.isConnected)!,
    } satisfies Fixture;
    const start = host.start.bind(host);
    host.start = (...args) => {
      window.lifecycle.out = args[4];
      window.lifecycle.leave = args[5];
      return start(...args);
    };
    for (const io of [host, shell]) {
      const write = io.write.bind(io);
      io.write = (id, d) => {
        fixture.writes.push([typeof id === "number" ? id : id.id, d]);
        return write(id, d);
      };
    }
  });
});

async function start(page: Page) {
  const id = await page.evaluate(() => window.lifecycle.s.startTerminal("claude", "/work/example")!);
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.visibleLines(i).join(" "), id)).toContain("(mock)");
  return id;
}

for (const cancel of ["close", "shutdown", "end"]) {
  test("a remote start delayed during peer lookup respects " + cancel, async ({ page }) => {
    const result = await page.evaluate(async cancel => {
      const { s, host, calls } = window.lifecycle;
      const peers = (await import("/src/peers/host.ts" as string)).getPeersHost();
      const session = await import("/src/app/sessionEnd.ts" as string);
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      peers.list = async () => {
        ready.resolve();
        await release.promise;
        return [{ id: "mini", label: "Mini", state: "connected" }];
      };
      host.rtermStart = async () => { calls.push("start"); return 71; };
      host.rtermEnd = async () => { calls.push("end"); return true; };
      const id = s.startRemote("mini", "Mini")!;
      await ready.promise;
      if (cancel === "close") s.close(id);
      if (cancel === "shutdown") await session.onEndNotice({ ending: true, ttlMs: 120_000 });
      const end = cancel === "end" ? s.endRemote(id) : null;
      release.resolve();
      await end;
      await new Promise(requestAnimationFrame);
      return calls;
    }, cancel);
    expect(result).toEqual(cancel === "end" ? ["end"] : []);
  });
}

test("End session waits for an in-flight remote start and detaches its PTY first", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { s, host, calls } = window.lifecycle;
    const peers = (await import("/src/peers/host.ts" as string)).getPeersHost();
    peers.list = async () => [{ id: "mini", label: "Mini", state: "connected" }];
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    host.rtermStart = async () => { ready.resolve(); await gate.promise; calls.push("started"); return 71; };
    host.rtermEnd = async () => { calls.push("end"); return true; };
    host.close = async id => { calls.push("close " + id); };
    const id = s.startRemote("mini", "Mini")!;
    await ready.promise;
    const end = s.endRemote(id);
    const duplicate = s.endRemote(id);
    gate.resolve();
    await Promise.all([end, duplicate]);
    await new Promise(requestAnimationFrame);
    return calls;
  });
  expect(result).toEqual(["started", "close 71", "end"]);
});

test("late start failure cannot overwrite the restart that replaced it", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { s, host } = window.lifecycle;
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    host.start = async () => { ready.resolve(); await gate.promise; throw new Error("old launch"); };
    const id = s.startTerminal("claude", "/work/example")!;
    await ready.promise;
    await s.endAgent("claude");
    host.start = async () => 82;
    await s.restart(id);
    const running = new Promise<void>(resolve => {
      const check = () => {
        if (s.ptyOf(id) === 82) resolve();
        else requestAnimationFrame(check);
      };
      check();
    });
    await running;
    gate.resolve();
    await new Promise(requestAnimationFrame);
    return s.getState().list.find(r => r.id === id)?.status;
  });
  expect(result).toBe("running");
});

test("a shell does not receive a late file or output from the CLI that exited", async ({ page }) => {
  const id = await start(page);
  const result = await page.evaluate(async id => {
    const { s, leave, out, writes } = window.lifecycle;
    const first = s.ptyOf(id);
    const gate = Promise.withResolvers<Uint8Array>();
    const adding = s.dropOnTerminal(id, [{ name: "test.txt", read: () => gate.promise }], false);
    leave(0);
    await new Promise<void>(resolve => {
      const check = () => {
        if (s.ptyOf(id) !== first && s.canType(id)) resolve();
        else requestAnimationFrame(check);
      };
      check();
    });
    out("\r\nOLD OUTPUT\r\n");
    gate.resolve(new Uint8Array([1]));
    const sent = await adding;
    await new Promise<void>(resolve => window.lifecycle.raw().write("", resolve));
    return { sent, writes, stale: s.visibleLines(id).some(line => line.includes("OLD OUTPUT")) };
  }, id);
  expect(result).toEqual({ sent: false, writes: [], stale: false });
});

for (const change of ["input", "foreground", "undo", "conversation", "relay", "dialog"]) {
  test("a late drop is refused after " + change, async ({ page }) => {
    const id = await start(page);
    const result = await page.evaluate(async ({ id, change }) => {
      const { s, writes, out, raw } = window.lifecycle;
      const gate = Promise.withResolvers<Uint8Array>();
      const adding = s.dropOnTerminal(id, [{ name: "test.txt", read: () => gate.promise }], false);
      if (change === "input") raw().input("a", true);
      if (change === "foreground") s.setSessionFg(id, "codex");
      if (change === "undo") {
        Object.assign(window, { __omherCloseGraceMs: 5000 });
        s.close(id);
        if (!s.undoClose(id)) throw new Error("Undo failed");
      }
      if (change === "conversation") Object.assign(window, { __omherMockFgOwn: { [s.ptyOf(id)!]: "81111111-2222-4333-8444-555555555555" } });
      if (change === "relay") window.dispatchEvent(new Event("omher-relay-down"));
      if (change === "dialog") {
        out("\x1b[2J\x1b[HPassword: ");
        await new Promise<void>(resolve => raw().write("", resolve));
      }
      gate.resolve(new Uint8Array([1]));
      return { sent: await adding, writes, pty: s.ptyOf(id) };
    }, { id, change });
    expect(result.sent).toBe(false);
    expect(result.writes).toEqual(change === "input" ? [[result.pty, "a"]] : []);
  });
}

test("a late TermChat upload cannot be used after replacement and close cleans up the final save", async ({ page }) => {
  const id = await start(page);
  const result = await page.evaluate(async id => {
    const { s, host, calls } = window.lifecycle;
    const saving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    host.saveFile = async () => { saving.resolve(); await release.promise; calls.push("save"); return "/sample/file"; };
    host.removeFiles = async id => { calls.push("remove " + id); };
    const adding = s.saveFilesForTerminal(id, [{ name: "a", read: async () => new Uint8Array([1]) }]);
    await saving.promise;
    s.close(id);
    await new Promise(requestAnimationFrame);
    release.resolve();
    const sent = await adding.then(() => true, () => false);
    await new Promise(requestAnimationFrame);
    return { sent, calls };
  }, id);
  expect(result).toEqual({ sent: false, calls: ["save", "remove " + id] });
});

test("a current file reaches the original CLI as one quoted path", async ({ page }) => {
  const id = await start(page);
  const result = await page.evaluate(async id => {
    const { s, writes, host } = window.lifecycle;
    host.saveFile = async () => "/work/example/1-file name.txt";
    const sent = await s.dropOnTerminal(id, [{ name: "file name.txt", read: async () => new Uint8Array([1]) }], false);
    return { sent, writes, pty: s.ptyOf(id) };
  }, id);
  expect(result.sent).toBe(true);
  expect(result.writes).toEqual([[result.pty, "'/work/example/1-file name.txt' "]]);
});

test("late resize completion cannot roll the PTY back after the viewport changes", async ({ page }) => {
  await start(page);
  await page.evaluate(async () => {
    const { host, raw, sizes } = window.lifecycle;
    const { resizeHold } = await import("/src/terminal/resizeHold.ts" as string);
    const gate = Promise.withResolvers<void>();
    const t = raw();
    const c = t.cols;
    const r = t.rows;
    host.resize = async (_, cols, rows) => {
      sizes.push([cols, rows]);
      if (sizes.length === 1) await gate.promise;
    };
    const release = resizeHold.hold();
    t.resize(c - 1, r);
    t.resize(c, r);
    release();
    const finish = resizeHold.hold();
    t.resize(c - 5, r - 2);
    finish();
    gate.resolve();
    await new Promise(requestAnimationFrame);
  });
  const result = await page.evaluate(() => {
    const { raw, sizes } = window.lifecycle;
    return { sizes, want: [raw().cols, raw().rows] };
  });
  expect(result.sizes[0]).toEqual([result.want[0] + 6, result.want[1] + 2]);
  expect(result.sizes.at(-1)).toEqual(result.want);
});

test("rejected phone keystrokes produce a visible uncertainty notice without echoing their contents", async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "mock" }));
  await page.reload();
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await page.evaluate(async () => {
    const s = (await import("/src/sessions/sessions.ts" as string)).getSessions() as SessionsStore;
    const host = (await import("/src/sessions/host.ts" as string)).getHost() as SessionHost;
    host.write = async () => { throw new Error("test marker"); };
    s.startTerminal("claude", "/work/example");
  });
  const input = page.getByTestId("terminal").locator(".xterm-helper-textarea");
  await expect(page.locator(".xterm-rows")).toContainText("(mock)");
  await input.press("a");
  await expect(page.locator(".phone-notice")).toContainText("Check the terminal");
  await expect(page.locator(".phone-notice")).not.toContainText("test marker");
});

test("the first asynchronous mount binds the phone scroll control", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = await start(page);
  await page.evaluate(async () => {
    const { out, raw } = window.lifecycle;
    out("scrolling\r\n".repeat(150));
    await new Promise<void>(resolve => raw().write("", resolve));
    raw().scrollToTop();
  });
  await expect(page.getByTestId("term-scroll-bottom")).toBeVisible();
  await page.getByTestId("term-scroll-bottom").click();
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.visibleLines(i).join(" "), id)).not.toContain("(mock)");
});

test("a screen observer follows the replacement xterm across parking and clears on close", async ({ page }) => {
  const id = await start(page);
  await page.evaluate(i => {
    const { s, observed } = window.lifecycle;
    s.watchScreen(i, lines => observed.push(lines.join(" ")));
    const park = (window as unknown as { __omherPark: { set(l: object): void } }).__omherPark;
    park.set({ hiddenMs: 200, idleMs: 200, sweepMs: 100 });
    s.startTerminal("shell", "/work/example");
  }, id);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __omherPark: { parked(): number } }).__omherPark.parked())).toBe(1);
  await page.evaluate(() => {
    // Restore the normal idle interval before feeding. A second accelerated park
    // would clear the observed screen while Playwright waits between polls.
    const park = (window as unknown as { __omherPark: { set(l: object): void } }).__omherPark;
    park.set({ hiddenMs: 120000, idleMs: 60000, sweepMs: 15000 });
    window.lifecycle.out("\r\nUpdated screen");
  });
  await expect.poll(() => page.evaluate(() => window.lifecycle.observed.at(-1))).toContain("Updated screen");
  await page.evaluate(i => window.lifecycle.s.close(i), id);
  expect(await page.evaluate(() => window.lifecycle.observed.at(-1))).toBe("");
});

const recorded = readFileSync(new URL("../src/sessions/term/fixtures/claude-bash-dialog.bin", import.meta.url), "utf8")
  .replace(/\x1b\[c|\x1b\[>0q|\x1b\[\?u|\x1b\]7501;\?\x07|\x1b\[\?1004h/g, "");

for (const change of ["conversation", "composition", "write refusal", "redraw"]) {
  test("revalidate an approval before Enter after " + change, async ({ page }) => {
    const id = await start(page);
    await page.evaluate(dialog => window.lifecycle.out("\x1b[2J\x1b[H" + dialog), recorded);
    await expect(page.getByTestId("needs-strip")).toBeVisible();
    const result = await page.evaluate(async ({ id, change, dialog }) => {
      const { s, host, writes, raw, out } = window.lifecycle;
      const { termAsks } = await import("/src/sessions/termAsks.ts" as string);
      const menu = () => termAsks().find((a: {session: string}) => a.session === id);
      const pty = s.ptyOf(id)!;
      const w = window as unknown as { __omherMockMenu(id: number, m: object): void };
      w.__omherMockMenu(pty, { rows: [21, 22, 24, 25], col: 2, at: 0, app: false });
      if (change === "write refusal") host.write = async () => { throw new Error("lost acknowledgement"); };
      else {
        const write = host.write.bind(host);
        host.write = async (target, d) => {
          await write(target, d);
          if (!d.includes("[B")) return;
          if (change === "conversation") Object.assign(window, { __omherMockFgOwn: { [pty]: "81111111-2222-4333-8444-555555555555" } });
          if (change === "composition") {
            const field = raw().textarea!;
            field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
            field.dispatchEvent(new CompositionEvent("compositionupdate", { data: "가", bubbles: true }));
          }
          if (change === "redraw") {
            out("\x1b[2J\x1b[H");
            await new Promise<void>(resolve => raw().write("", resolve));
            out(dialog + "\x1b[21;2H \x1b[25;2H❯");
          }
        };
      }
      const sent = await s.answerTermAsk(id, menu().menu.key, 3);
      return { sent, writes, unsent: !!menu()?.unsent };
    }, { id, change, dialog: recorded });
    expect(result.sent).toBe(false);
    expect(result.writes.map(([, d]) => d)).toEqual(change === "write refusal" ? [] : ["\x1b[B\x1b[B\x1b[B"]);
    if (change === "write refusal") expect(result.unsent).toBe(true);
  });
}

test("a restored CLI or Program Resume line is never typed in a fallback folder", async ({ page }) => {
  await page.clock.install();
  await page.evaluate(async () => {
    const { host } = window.lifecycle;
    const { createSessions } = await import("/src/sessions/sessions.ts" as string);
    const s: SessionsStore = createSessions(host);
    Object.assign(window, { __omherShellFolders: ["/work/correct"] });
    const data = (id: string, cwd: string) => ({
      id, cwd, agent: "shell", startedAt: Date.now(), view: "terminal", running: true,
      fgCli: "claude", fgSession: "81111111-2222-4333-8444-555555555555",
    } as const);
    localStorage.setItem("__omherMockResume", JSON.stringify({ abcd2345wx: "editor" }));
    s.restore([data("s810", "/work/correct"), data("s811", "/work/missing"),
      { id: "s812", cwd: "/work/missing", agent: "shell", startedAt: Date.now(), view: "terminal", running: true, linkId: "abcd2345wx" }]);
    window.lifecycle.s = s;
  });
  await expect.poll(() => page.evaluate(() => window.lifecycle.s.getState().list.find(r => r.id === "s812")?.resumeProgram)).toBe("editor");
  await page.evaluate(async () => {
    const { s } = window.lifecycle;
    await s.resume("s812");
    s.attach("s812", document.body.appendChild(document.createElement("div")), "dark");
  });
  await expect.poll(() => page.evaluate(() => window.lifecycle.s.getState().list.every(r => r.status === "running"))).toBe(true);
  await page.clock.runFor(4500);
  const { writes, expected, back } = await page.evaluate(() => {
    const { s, writes } = window.lifecycle;
    return { writes, expected: s.ptyOf("s810"), back: s.getState().list.find(r => r.id === "s811")?.fgBack };
  });
  expect(writes).toEqual([[expected, "claude --resume 81111111-2222-4333-8444-555555555555\r"]]);
  expect(back).toBeUndefined();
  const messages = await page.evaluate(() => ["s811", "s812"].map(i => window.lifecycle.s.visibleLines(i).join(" ")));
  for (const shown of messages) expect(shown).toContain("Paused when omher restarted");
});

test("a late shared phone attachment releases this viewer and leaves the program alone", async ({ page }) => {
  const calls = await page.evaluate(async () => {
    const { host, calls } = window.lifecycle;
    const { resetKept } = await import("/src/sessions/kept.ts" as string);
    const { createSessions } = await import("/src/sessions/sessions.ts" as string);
    const s: SessionsStore = createSessions(host);
    Object.assign(window, { __OMHER_RELAY__: "mock", __OMHER_KEPT__: ["abcd2345wx"] });
    resetKept();
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    host.keptAttach = async () => {
      ready.resolve();
      await gate.promise;
      return { id: 44, cols: 80, rows: 24, detach: () => calls.push("detach 44") };
    };
    host.close = async id => { calls.push("close " + id); };
    s.restore([{ id: "s915", startedAt: Date.now(), cwd: "/w", agent: "shell", view: "terminal", running: true, linkId: "abcd2345wx" }]);
    await ready.promise;
    s.close("s915");
    gate.resolve();
    await new Promise(requestAnimationFrame);
    return calls;
  });
  expect(calls).toEqual(["detach 44"]);
});

for (const replacement of ["reused", "new", "none"]) {
  test("a late start closes only an unclaimed PTY after replacement " + replacement, async ({ page }) => {
    const result = await page.evaluate(async replacement => {
      const { s, host, calls } = window.lifecycle;
      const ready = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      host.start = async () => { ready.resolve(); await gate.promise; return 41; };
      host.close = async id => { calls.push("close " + id); };
      const id = s.startTerminal("claude", "/work/example")!;
      await ready.promise;
      if (replacement === "none") s.close(id);
      else {
        await s.endAgent("claude");
        host.start = async () => replacement === "reused" ? 41 : 42;
        await s.restart(id);
        while (!s.ptyOf(id)) await new Promise(requestAnimationFrame);
      }
      gate.resolve();
      await new Promise(requestAnimationFrame);
      return calls;
    }, replacement);
    expect(result).toEqual(replacement === "reused" ? [] : ["close 41"]);
  });
}

test("a failed terminal import settles the row and permits a retry", async ({ page }) => {
  let blocked = false;
  await page.route(/.*xterm.*addon-fit.*\.js.*/, async route => {
    blocked = true;
    await route.abort();
  });
  const id = await page.evaluate(() => window.lifecycle.s.startTerminal("claude", "/work/example")!);
  await expect.poll(() => blocked).toBe(true);
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.getState().list.find(r => r.id === i)?.status, id)).toBe("failed");
  await page.unrouteAll();
  await page.evaluate(i => window.lifecycle.s.restart(i), id);
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.getState().list.find(r => r.id === i)?.status, id)).toBe("running");
});

test("the phone reports an upload failure without disclosing file or host details", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await start(page);
  await page.evaluate(() => {
    window.lifecycle.host.saveFile = async () => { throw new Error("storage detail"); };
  });
  await page.getByTestId("tkey-upload-input").setInputFiles({
    name: "private-name.txt", mimeType: "text/plain", buffer: Buffer.from("sample"),
  });
  await expect(page.getByTestId("term-keys-notice")).toContainText("Couldn't attach the file.");
  await expect(page.locator(".xterm-rows")).not.toContainText("storage detail");
  await expect(page.locator(".xterm-rows")).not.toContainText("private-name.txt");
  await expect(page.locator(".xterm-rows")).not.toContainText("Couldn't attach the file.");
  expect(await page.evaluate(() => window.lifecycle.writes)).toEqual([]);
});

test("ending a foreground CLI on a shell PTY stops the delayed approval", async ({ page }) => {
  const id = await page.evaluate(() => window.lifecycle.s.startTerminal("shell", "/work/example")!);
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.canType(i), id)).toBe(true);
  await page.evaluate(async ({ id, dialog }) => {
    const { host, shell, s, raw } = window.lifecycle;
    const { feed } = await import("/src/sessions/term/engine.ts" as string);
    const uuid = "81111111-2222-4333-8444-555555555555";
    Object.assign(window, { __omherMockFgOwn: { [s.ptyOf(id)!]: uuid }, __omherMockShellBusy: true });
    s.setSessionFg(id, "claude");
    // Inject through the mock shell so session watchers see the original dialog.
    const w = window as unknown as { __omherMockOut?: (pty: number, data: string) => void };
    if (!w.__omherMockOut) throw new Error("No mock shell output");
    w.__omherMockOut(s.ptyOf(id)!, "\x1b[2J\x1b[H" + dialog);
    const write = shell.write.bind(shell);
    shell.write = async (target, d) => {
      if (!d.includes("[B")) return write(target, d);
      window.lifecycle.writes.push([typeof target === "number" ? target : target.id, d]);
      feed(raw(), "\x1b[21;2H \x1b[25;2H❯");
      Object.assign(window, { __omherMockShellBusy: false });
      host.claudeConversation = async () => null;
    };
  }, { id, dialog: recorded });
  await expect(page.getByTestId("needs-strip")).toBeVisible();
  const result = await page.evaluate(async id => {
    const { s, writes } = window.lifecycle;
    const { termAsks } = await import("/src/sessions/termAsks.ts" as string);
    const ask = termAsks().find((a: {session: string}) => a.session === id);
    return { sent: await s.answerTermAsk(id, ask.menu.key, 3), writes };
  }, id);
  expect(result.sent).toBe(false);
  expect(result.writes.map(([, d]) => d)).toEqual(["\x1b[B\x1b[B\x1b[B"]);
});

test("the stored draft survives until its first message is actually started", async ({ page }) => {
  const id = await page.evaluate(() => {
    const { s } = window.lifecycle;
    const id = s.draft("claude");
    s.setDraft(id, { cwd: "/w" });
    return id;
  });
  const chat = page.getByTestId("session-chat");
  await chat.getByTestId("composer").fill("/status");
  await chat.getByTestId("send").click();
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.getState().list.find(r => r.id === i)?.status, id)).toBe("running");
  await expect(chat.getByTestId("bubble-user").first()).toContainText("/status");
});

test("canceling a draft upload keeps the typed text and its chips", async ({ page }) => {
  const id = await page.evaluate(() => {
    const { s, host } = window.lifecycle;
    const id = s.draft("claude");
    s.setDraft(id, { cwd: "/w" });
    const resume = Promise.withResolvers<void>();
    host.saveFile = async () => {
      window.lifecycle.release = resume.resolve;
      window.lifecycle.calls.push("saving");
      await resume.promise;
      return "/w/note";
    };
    return id;
  });
  const chat = page.getByTestId("session-chat");
  const chooser = page.waitForEvent("filechooser");
  await chat.getByTestId("attach").click();
  await (await chooser).setFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("sample") });
  await expect(chat.getByTestId("attach-chip")).toHaveCount(1);
  await chat.getByTestId("composer").fill("draft");
  await chat.getByTestId("send").click();
  await expect.poll(() => page.evaluate(() => window.lifecycle.calls)).toEqual(["saving"]);
  await page.evaluate(i => {
    window.lifecycle.s.setDraft(i, { cwd: "/other" });
    window.lifecycle.release();
  }, id);
  await expect(chat.getByTestId("composer")).toHaveValue("draft");
  await expect(chat.getByTestId("send")).toBeEnabled();
  await expect(chat.getByTestId("attach-chip")).toHaveCount(1);
  expect(await page.evaluate(i => window.lifecycle.s.getState().list.find(r => r.id === i)?.status, id)).toBe("draft");
});

test("the phone distinguishes a lost path acknowledgement from a failed upload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = await start(page);
  await page.evaluate(() => {
    const { host, calls } = window.lifecycle;
    const write = host.write.bind(host);
    host.write = async (pty, data) => {
      await write(pty, data);
      calls.push("accepted");
      throw new Error("ack unknown");
    };
  });
  await page.getByTestId("tkey-upload-input").setInputFiles({
    name: "test.txt", mimeType: "text/plain", buffer: Buffer.from("sample"),
  });
  await expect(page.getByTestId("term-keys-notice")).toContainText("Delivery unknown");
  const result = await page.evaluate(i => {
    const { s, writes, calls } = window.lifecycle;
    return { writes, calls, pty: s.ptyOf(i) };
  }, id);
  expect(result.calls).toEqual(["accepted"]);
  expect(result.writes).toHaveLength(1);
  expect(result.writes[0][0]).toBe(result.pty);
});

for (const state of ["disconnect before click", "lost Enter acknowledgement"]) {
  test("a card never replays input after " + state, async ({ page }) => {
    const id = await start(page);
    await page.evaluate(dialog => window.lifecycle.out("\x1b[2J\x1b[H" + dialog), recorded);
    await expect(page.getByTestId("needs-strip")).toBeVisible();
    const result = await page.evaluate(async ({ id, state }) => {
      const { s, host, writes, calls } = window.lifecycle;
      const { termAsks } = await import("/src/sessions/termAsks.ts" as string);
      const menu = () => termAsks().find((a: {session: string}) => a.session === id);
      const key = menu().menu.key;
      Object.assign(window, { __OMHER_RELAY__: "mock" });
      window.addEventListener("omher-input-unknown", () => calls.push("unknown"));
      if (state === "disconnect before click") window.dispatchEvent(new Event("omher-relay-down"));
      else {
        const write = host.write.bind(host);
        host.write = async (pty, d) => {
          await write(pty, d);
          throw new Error("ack unknown");
        };
      }
      const sent = await s.answerTermAsk(id, key, 0);
      return { sent, calls, writes, unsent: !!menu()?.unsent };
    }, { id, state });
    expect(result.sent).toBe(false);
    expect(result.writes.map(([, d]) => d)).toEqual(state === "disconnect before click" ? [] : ["\r"]);
    expect(result.calls).toEqual(state === "disconnect before click" ? [] : ["unknown"]);
    expect(result.unsent).toBe(false);
  });
}

test("a failed folder open leaves the original prompt editable for retry", async ({ page }) => {
  const id = await page.evaluate(async () => {
    const { getStore } = await import("/src/state/store.ts" as string);
    const store = getStore();
    store.actions.folderOpen = async () => { throw new Error("folder unavailable"); };
    const { s } = window.lifecycle;
    const id = s.draft("omh");
    s.setDraft(id, { cwd: "/w" });
    return id;
  });
  const chat = page.getByTestId("session-chat");
  await chat.getByTestId("composer").fill("draft folder prompt");
  await chat.getByTestId("send").click();
  await expect(page.getByText("folder unavailable", { exact: false }).first()).toBeVisible();
  await expect(chat.getByTestId("composer")).toHaveValue("draft folder prompt");
  await expect(chat.getByTestId("send")).toBeEnabled();
  expect(await page.evaluate(i => window.lifecycle.s.getState().list.find(r => r.id === i)?.status, id)).toBe("draft");
});

test("a shell taking over an ended CLI does not swallow input in the CLI's hold", async ({ page }) => {
  const id = await start(page);
  const result = await page.evaluate(async id => {
    const { s, leave, raw, writes } = window.lifecycle;
    const before = s.ptyOf(id);
    const staged = await s.typeAllowed(id, "paste", "test");
    if (staged.rev === null || !s.deliverLook(id)?.holding) throw new Error("No simulated hold");
    leave(0);
    while (!s.canType(id) || before === s.ptyOf(id)) await new Promise(requestAnimationFrame);
    raw().input("a", true);
    await new Promise(requestAnimationFrame);
    return { writes, before, after: s.ptyOf(id) };
  }, id);
  expect(result.writes).toEqual([[result.before, "test"], [result.after, "a"]]);
});

test("switching agents drops stale permission state before the next poll", async ({ page }) => {
  const id = await start(page);
  const state = await page.evaluate(async id => {
    const { agentStateOf, setAgentState } = await import("/src/sessions/agentState.ts" as string);
    setAgentState(id, { state: "waiting", wait: "permission", by: "list" });
    window.lifecycle.s.setSessionFg(id, "codex");
    return agentStateOf(id);
  }, id);
  expect(state).toBeUndefined();
});

async function startPi(page: Page) {
  const id = await page.evaluate(async () => {
    Object.assign(window, { __omherMockAgents: ["pi"] });
    const { s } = window.lifecycle;
    await s.loadAgents();
    return s.startTerminal("pi", "/work/example")!;
  });
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.visibleLines(i).join(" "), id)).toContain("(mock)");
  await expect.poll(() => page.evaluate(i => {
    const look = window.lifecycle.s.deliverLook(i);
    return look?.running && !look.working && !look.screen().pending;
  }, id)).toBe(true);
  return id;
}

for (const switchAfterPaste of [false, true]) {
  test("fixed launch id, " + (switchAfterPaste ? "a target change withholds Enter" : "one message reaches the same terminal"), async ({ page }) => {
    const id = await startPi(page);
    const result = await page.evaluate(async ({ id, switchAfterPaste }) => {
      const { s, host, writes } = window.lifecycle;
      const { getTermShare } = await import("/src/sessions/termShare.ts" as string);
      const front = s.deliverLook(id)?.front;
      const probe = await s.deliverFront(id);
      let current = true;
      const write = host.write.bind(host);
      host.write = async (pty, data) => {
        await write(pty, data);
        if (switchAfterPaste) current = false;
      };
      const outcome = await getTermShare().send(id, "ordinary input", () => current);
      return { agent: front?.agent, bound: !!front?.conv, probe, outcome, writes, pty: s.ptyOf(id) };
    }, { id, switchAfterPaste });
    expect(result.agent).toBe("pi");
    expect(result.bound).toBe(true);
    expect(result.probe).toEqual({ conv: null }); // no live conversation probe for a bot's delayed request
    expect(result.outcome).toEqual(switchAfterPaste
      ? { phase: "done", outcome: "pasted", why: "changed" }
      : { phase: "done", outcome: "typed" });
    expect(result.writes).toEqual([
      [result.pty, expect.stringMatching(/^(?:ordinary input|\x1b\[200~ordinary input\x1b\[201~)$/)],
      ...(switchAfterPaste ? [] : [[result.pty, "\r"]]),
    ]);
  });
}

test("a missing live conversation probe cannot fall back to a fixed launch id", async ({ page }) => {
  const id = await start(page);
  const result = await page.evaluate(async id => {
    const { s, host, writes } = window.lifecycle;
    const bound = s.deliverLook(id)?.front.conv;
    host.claudeConversation = undefined;
    host.saveFile = async () => "/work/not-sent";
    const sent = await s.dropOnTerminal(id, [{ name: "test.txt", read: async () => new Uint8Array([1]) }], false);
    return { bound, sent, writes };
  }, id);
  expect(result.bound).toBeTruthy();
  expect(result.sent).toBe(false);
  expect(result.writes).toEqual([]);
});

test("a direct file drop still works for a dedicated CLI with a fixed launch id and no live conversation probe", async ({ page }) => {
  const id = await startPi(page);
  const result = await page.evaluate(async id => {
    const { s, host, writes } = window.lifecycle;
    host.saveFile = async () => "/work/a b.txt";
    const sent = await s.dropOnTerminal(id, [{ name: "test.txt", read: async () => new Uint8Array([1]) }], false);
    return { sent, writes, pty: s.ptyOf(id), session: s.getState().list.find(r => r.id === id)?.agentSession };
  }, id);
  expect(result.session).toBeTruthy();
  expect(result.sent).toBe(true);
  expect(result.writes).toEqual([[result.pty, "'/work/a b.txt' "]]);
});

test("input during the initial foreground probe cancels a drop before it reads the file", async ({ page }) => {
  const id = await page.evaluate(() => window.lifecycle.s.startTerminal("shell", "/work/example")!);
  await expect.poll(() => page.evaluate(i => window.lifecycle.s.visibleLines(i).join(" "), id)).toContain("(mock)");
  const result = await page.evaluate(async id => {
    const { s, shell, raw, writes } = window.lifecycle;
    let reads = 0;
    const gate = Promise.withResolvers<boolean>();
    shell.shellInFront = () => gate.promise;
    const adding = s.dropOnTerminal(id, [{ name: "test.txt", read: async () => { reads++; return new Uint8Array([1]); } }], false);
    raw().input("a", true);
    gate.resolve(true);
    return { sent: await adding, reads, writes, pty: s.ptyOf(id) };
  }, id);
  expect(result.sent).toBe(false);
  expect(result.reads).toBe(0);
  expect(result.writes).toEqual([[result.pty, "a"]]);
});

for (const undo of [false, true]) {
  test("a refused phone close preserves the same terminal for explicit retry, undo " + undo, async ({ page }) => {
    const id = await start(page);
    const before = await page.evaluate(async ({ id, undo }) => {
      Object.assign(window, { __OMHER_RELAY__: "mock", __omherCloseGraceMs: undo ? 20 : 0 });
      const { s, host, calls } = window.lifecycle;
      const { termDraftKey } = await import("/src/sessions/termConv.ts" as string);
      const { setDraft } = await import("/src/app/drafts.ts" as string);
      const key = termDraftKey(s.getState().list.find(r => r.id === id));
      setDraft(key, "pending close");
      const gate = Promise.withResolvers<void>();
      window.lifecycle.release = () => gate.reject(new Error("disconnected"));
      window.addEventListener("omher-close-unknown", () => calls.push("unknown"));
      host.close = async () => {
        calls.push("close");
        if (calls.length === 1) await gate.promise;
      };
      const target = s.ptyOf(id);
      const next = s.startTerminal("claude", "/work/second")!;
      s.close(id);
      return { next, target, key };
    }, { id, undo });
    const draft = () => page.evaluate(async key => (await import("/src/app/drafts.ts" as string)).getDraft(key), before.key);
    await expect.poll(() => page.evaluate(() => window.lifecycle.calls)).toEqual(["close"]);
    expect(await draft()).toBe("pending close");
    const state = await page.evaluate(async id => {
      const { s, release, calls } = window.lifecycle;
      const blocked = !s.canType(id);
      const revoked = !s.undoClose(id);
      s.close(id);
      release();
      await new Promise(requestAnimationFrame);
      const { getStore } = await import("/src/state/store.ts" as string);
      return {
        blocked, revoked, calls, active: getStore().getState().ui.session, canType: s.canType(id),
        rows: s.getState().list.filter(r => r.id === id).length, target: s.ptyOf(id),
      };
    }, id);
    expect(state).toEqual({ blocked: true, revoked: true, calls: ["close", "unknown"], active: before.next, canType: true, rows: 1, target: before.target });
    expect(await draft()).toBe("pending close");
    await page.evaluate(id => window.lifecycle.s.close(id), id);
    await expect.poll(() => page.evaluate(() => window.lifecycle.calls)).toEqual(["close", "unknown", "close"]);
    await expect.poll(() => page.evaluate(id => window.lifecycle.s.ptyOf(id), id)).toBeNull();
    await expect(page.getByTestId("session-" + id)).toHaveCount(0);
    expect(await draft()).toBe("");
  });
}

test.describe("small phones", () => {
  test.use({ viewport: { width: 320, height: 568 } });

  test("the first phone grid already leaves room for the terminal keys", async ({ page }) => {
    const initial = await page.evaluate(async () => {
      await document.fonts.ready;
      const { s, host } = window.lifecycle;
      const ready = Promise.withResolvers<number[]>();
      const gate = Promise.withResolvers<void>();
      window.lifecycle.release = gate.resolve;
      host.start = async (_agent, _cwd, cols, rows) => {
        ready.resolve([cols, rows]);
        await gate.promise;
        return 81;
      };
      s.startTerminal("claude", "/work/example");
      return ready.promise;
    });
    const pane = page.getByTestId("terminal");
    const before = (await pane.boundingBox())!;
    await expect(page.getByTestId("term-dock")).toHaveCount(0);
    await page.evaluate(() => window.lifecycle.release());
    await expect(page.getByTestId("term-dock")).toBeVisible();
    await expect(pane).toBeVisible();
    const after = (await pane.boundingBox())!;
    expect(after.height).toBe(before.height);
    expect(await page.evaluate(() => {
      const term = window.lifecycle.raw();
      return [term.cols, term.rows];
    })).toEqual(initial);
  });

  test("a lost terminal start reply asks the user to check before trying again", async ({ page }) => {
    const id = await page.evaluate(() => {
      const { host, s, calls } = window.lifecycle;
      host.start = async () => {
        calls.push("start");
        throw { code: "start_unconfirmed", sent: true, message: "relay disconnected" };
      };
      return s.startTerminal("claude", "/work/example")!;
    });
    const ended = page.getByTestId("session-ended");
    await expect(ended).toContainText("Reload to check whether the terminal started");
    expect(await ended.locator("span").evaluate(el => ({
      readable: parseFloat(getComputedStyle(el).fontSize) >= 13,
      fits: el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight,
    }))).toEqual({ readable: true, fits: true });
    await expect(page.getByTestId("session-restart")).toHaveCount(0);
    await expect(page.getByText("Could not start", { exact: true })).toHaveCount(0);
    await page.evaluate(id => window.lifecycle.s.restart(id), id);
    expect(await page.evaluate(() => window.lifecycle.calls)).toEqual(["start"]);
    await expect(ended).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});
