// Wave 5 mobile & desktop E2E: rich TermChat attachments, TermKeys upload/clipboard-image paste,
// long-paste-as-file + 1-tap Paste-as-text toggle, `/` commands & `/resume` picker, `terminal-required` -> TerminalPeek,
// `/btw` Side Questions, conversation search/minimap, ContextRing, BackgroundTasksPill, and desktop zero-regression.
import { expect, test, type Page } from "@playwright/test";
import { expectMockPrompt, mock, openApp } from "./term-find-helpers";

// Include the blank attachment separator plus wrapped header and file path. On a narrow
// terminal the fixed bottom rule would otherwise be overwritten by the last line of the mock echo.
const MOBILE_IDLE = "\x1b[2J\x1b[H\x1b[?2004h────────────────────────\r\n❯ \r\n\r\n\r\n\r\n\r\n\r\n\r\n\r\n────────────────────────\x1b[2;3H";

type W = {
  __omherSessions: {
    startTerminal(agent: string, cwd?: string): string | null;
    ptyOf(id: string): number | null;
  };
  __omherSessionCalls?: { op: string; id?: number; data?: string; name?: string; path?: string; session?: string }[];
  __omherMockOut(id: number, d: string): boolean;
};

async function openClaudeTerminal(page: Page, cwd = "/home/you/code/web-app") {
  const id = (await page.evaluate((dir) => (window as unknown as W).__omherSessions.startTerminal("claude", dir), cwd))!;
  await expectMockPrompt(page, id);
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}

const writes = (page: Page, pty: number) =>
  page.evaluate(
    (p) => ((window as unknown as W).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""),
    pty,
  );

test.describe("Wave 5 rich mobile TermChat composer, attachments, slash/btw & telemetry", () => {
  test.beforeEach(async () => {
    await mock("mock.reset");
  });

  for (const [width, height] of [[390, 844], [412, 915]] as const) test(`TermKeys upload/paste-image, TermChat attachments, long paste, /resume, peek, /btw, search and ContextRing on ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openApp(page);

    // Start two Claude sessions so /resume picker lists an earlier session too
    await openClaudeTerminal(page, "/home/you/code/web-app");
    const { id, pty } = await openClaudeTerminal(page, "/home/you/code/web-app");
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      canvas.getContext("2d")!.fillRect(0, 0, 2, 2);
      const encoded = canvas.toDataURL("image/png").split(",")[1];
      const image = new Blob([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], { type: "image/png" });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { read: async () => [{ types: ["image/png"], getType: async () => image }] },
      });
      return encoded;
    });
    const buffer = Buffer.from(png, "base64");
    const saved = async (name: string, data: Buffer, from: number) => {
      const record = await page.evaluate(async (fileName) => {
        const { getHost } = await import("/src/sessions/host.ts" as string);
        const files = ((window as unknown as W).__omherSessionCalls ?? []).filter(c => c.op === "file.save" && c.name === fileName);
        if (files.length !== 1) return null;
        const { path, session } = files[0];
        return { session, path, bytes: [...await getHost().readFile(path)] };
      }, name);
      expect(record?.session).toBe(id);
      expect(record?.bytes).toEqual([...data]);
      const wire = (await writes(page, pty)).slice(from).join("");
      expect(wire.split(record!.path!)).toHaveLength(2);
      return record!.path!;
    };

    // 1. TermKeys mobile file upload & clipboard image paste fallback notice
    await expect(page.getByTestId("tkey-upload")).toBeVisible();
    await expect(page.getByTestId("tkey-paste-image")).toBeVisible();
    const beforeUpload = (await writes(page, pty)).length;
    await page.getByTestId("tkey-upload-input").setInputFiles({
      name: "shot.png",
      mimeType: "image/png",
      buffer,
    });
    await expect.poll(async () => (await writes(page, pty)).slice(beforeUpload).join("")).toContain("shot.png");
    await expect(page.getByTestId("term-keys-notice")).toHaveText("Attached 1 file(s) to terminal.");
    await saved("shot.png", buffer, beforeUpload);
    // the camera key asks the phone for its back camera, and the photo goes where an uploaded file does
    await expect(page.getByTestId("tkey-camera")).toBeVisible();
    const camera = page.getByTestId("tkey-camera-input");
    await expect(camera).toHaveAttribute("accept", "image/*");
    await expect(camera).toHaveAttribute("capture", "environment");
    const beforePhoto = (await writes(page, pty)).length;
    await camera.setInputFiles({ name: "photo.png", mimeType: "image/png", buffer });
    await expect.poll(async () => (await writes(page, pty)).slice(beforePhoto).join("")).toContain("photo.png");

    await saved("photo.png", buffer, beforePhoto);
    const beforePaste = (await writes(page, pty)).length;
    await page.getByTestId("tkey-paste-image").click();
    await expect(page.getByTestId("term-keys-notice")).toHaveText("Image attached to terminal.");
    await saved("clipboard-1.png", buffer, beforePaste);

    // Put Claude screen in idle ready state and switch to TermChat
    await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [pty, MOBILE_IDLE] as const);
    await page.getByTestId("session-terminal-toggle").click();
    const chat = page.getByTestId("term-chat");
    await expect(chat).toBeVisible();
    await expect(chat.getByTestId("bubble-user").first()).toContainText("login page redirects");

    // 2. ContextRing popover & in-conversation search bar
    const ring = chat.getByTestId("context-ring");
    await expect(ring).toBeVisible();
    await ring.click();
    await expect(chat.getByTestId("context-ring-popover")).toBeVisible();
    await ring.click();

    await chat.getByTestId("chat-search-toggle").click();
    await expect(chat.getByTestId("chat-search-bar")).toBeVisible();
    await chat.getByTestId("chat-search-input").fill("Found");
    await expect(chat.getByTestId("chat-search-count")).toContainText("1/1");
    await chat.getByTestId("chat-search-close").click();
    await expect(chat.getByTestId("chat-search-bar")).toHaveCount(0);

    // 3. Long-paste-as-file chip + 1-tap "Paste as text" toggle
    const box = chat.getByTestId("composer");
    await box.focus();
    const longText = Array.from({ length: 34 }, (_, i) => `log-line-${i + 1}: payload detail`).join("\n");
    await box.evaluate((el, txt) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", txt);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, longText);
    await expect(chat.getByTestId("long-paste-chip")).toBeVisible();
    await expect(box).toHaveValue("");
    await chat.getByTestId("paste-as-text-btn").click();
    await expect(chat.getByTestId("long-paste-chip")).toHaveCount(0);
    await expect(box).toHaveValue(/log-line-34/);
    await box.fill("");

    // 4. TermChat attachment via + picker routes through session_file_save -> wireText -> terminal
    await expect(chat.getByTestId("attach")).toBeVisible();
    await chat.getByTestId("attach-file-input").setInputFiles({
      name: "spec-note.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("hello from mobile termchat", "utf8"),
    });
    await expect(chat.getByTestId("attach-chip")).toBeVisible();
    await box.fill("please check this");
    // Three file echoes and the prompt repaint can still look like active output.
    // Send only once the real terminal decision sees this synthetic CLI as idle.
    await expect.poll(() => page.evaluate(async (session) => {
      const { termActs, flowing } = await import("/src/sessions/termActivity.ts" as string);
      return flowing(termActs.get(session), Date.now());
    }, id)).toBe(false);
    const beforeAttachSend = (await writes(page, pty)).length;
    await chat.getByTestId("send").click();
    await expect.poll(async () => (await writes(page, pty)).slice(beforeAttachSend).join(""), { timeout: 8000 }).toContain("spec-note.txt");
    await expect(box).toHaveValue("");
    await saved("spec-note.txt", Buffer.from("hello from mobile termchat"), beforeAttachSend);
    expect((await writes(page, pty)).slice(beforeAttachSend)).toEqual([
      expect.stringMatching(/^\x1b\[200~please check this\n\nAttached file [\s\S]*spec-note\.txt\x1b\[201~$/),
      "\r",
    ]);

    // 5. `/` slash menu + `/resume` Earlier Sessions picker
    await box.focus();
    await box.fill("/res");
    await expect(chat.getByTestId("command-picker")).toBeVisible();
    await chat.getByTestId("command-option").first().click();
    await expect(chat.getByTestId("term-resume-picker")).toBeVisible();
    await chat.getByTestId("term-resume-close").click();
    await expect(chat.getByTestId("term-resume-picker")).toHaveCount(0);

    // 6. Interactive slash command outcome chip (`terminal-required`) -> 1-tap TerminalPeek
    await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [pty, MOBILE_IDLE] as const);
    await box.fill("/model");
    await chat.getByTestId("send").click();
    const outcome = chat.getByTestId("term-command-outcome");
    await expect(outcome).toBeVisible();
    await expect(outcome).toHaveAttribute("data-outcome", "terminal-required");
    await chat.getByTestId("term-outcome-peek").click();
    await expect(page.getByTestId("terminal-peek")).toBeVisible();
    await page.getByTestId("terminal-peek-close").click();
    await expect(page.getByTestId("terminal-peek")).toHaveCount(0);

    // 7. `/btw` ephemeral Side Questions card (never sends to PTY; "Add to message" inserts into draft only)
    const beforeBtw = (await writes(page, pty)).length;
    await box.fill("/btw what port does vite use?");
    await chat.getByTestId("send").click();
    await expect(chat.getByTestId("side-question-card")).toBeVisible();
    await expect(chat.getByTestId("side-question-answer")).toBeVisible();
    expect((await writes(page, pty)).length).toBe(beforeBtw);
    await chat.getByTestId("side-question-add-draft").click();
    await expect(box).toHaveValue(/what port does vite use/);
    await chat.getByTestId("side-question-dismiss").click();
    await expect(chat.getByTestId("side-question-card")).toHaveCount(0);

    // Zero horizontal overflow on 390x844 and 412x915
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
    await page.setViewportSize({ width: 412, height: 915 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  });

  test("desktop viewport (1280x800) keeps mobile utility bar, minimap, context ring, and peek controls hidden (zero regression)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openApp(page);
    await openClaudeTerminal(page, "/home/you/code/web-app");
    await page.getByTestId("session-terminal-toggle").click();
    const chat = page.getByTestId("term-chat");
    await expect(chat).toBeVisible();
    await expect(chat.getByTestId("term-util-bar")).toHaveCount(0);
    await expect(chat.getByTestId("context-ring")).toHaveCount(0);
    await expect(chat.getByTestId("chat-search-toggle")).toHaveCount(0);
    await expect(chat.getByTestId("term-peek-open")).toHaveCount(0);
  });
});

test("rotating with a terminal attachment never sends its caption alone", async ({ page }) => {
  await mock("mock.reset");
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const { id, pty } = await openClaudeTerminal(page);
  await page.evaluate(({ pty, screen }) => (window as unknown as W).__omherMockOut(pty, screen), { pty, screen: MOBILE_IDLE });
  await page.getByTestId("session-terminal-toggle").click();
  const chat = page.getByTestId("term-chat");
  const box = chat.getByTestId("composer");
  const button = chat.getByTestId("send");
  await chat.getByTestId("attach-file-input").setInputFiles({
    name: "rotation.txt", mimeType: "text/plain", buffer: Buffer.from("keep across rotation"),
  });
  await box.fill("read this attachment");
  await expect(chat.getByTestId("attach-chip")).toHaveCount(1);
  await expect.poll(() => page.evaluate(async (session) => {
    const { termActs, flowing } = await import("/src/sessions/termActivity.ts" as string);
    return flowing(termActs.get(session), Date.now());
  }, id)).toBe(false);
  const before = await writes(page, pty);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(chat.getByTestId("attach-chip")).toBeVisible();
  await expect(chat.getByTestId("attach")).toHaveCount(0);
  await box.press("Enter");
  await expect(button).toBeDisabled();
  await expect(chat.getByRole("alert")).toContainText("attachment");
  await expect(box).toHaveValue("read this attachment");
  expect(await writes(page, pty)).toEqual(before);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(chat.getByTestId("attach")).toBeVisible();
  await expect(chat.getByRole("alert")).toHaveCount(0);
  await expect(button).toBeEnabled();
  await expect(box).toHaveValue("read this attachment");
  await expect(chat.getByTestId("attach-chip")).toHaveCount(1);
});
