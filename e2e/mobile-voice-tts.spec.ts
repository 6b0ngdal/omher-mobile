// Wave 7 mobile & desktop E2E: 10-minute voice input everywhere (TermChat, TermKeys, Bot Chat),
// live waveform + tidy toggle + code-preserving tidy pass (NO auto-send), browser SpeechSynthesis fallback,
// universal Read-Aloud on TermChat assistant replies, and desktop (>=700px) zero-regression.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { feed, mock, openApp } from "./term-find-helpers";

const MOBILE_IDLE = "\x1b[2J\x1b[H\x1b[?2004h────────────────────────\r\n❯ \r\n\r\n\r\n\r\n\r\n────────────────────────\x1b[2;3H";

type W = {
  __omherSessions: {
    startTerminal(agent: string, cwd?: string): string | null;
    ptyOf(id: string): number | null;
    visibleLines(id: string): string[];
  };
  __omherSessionCalls?: { op: string; id?: number; data?: string }[];
  __omherMockOut(id: number, d: string): boolean;
  __voiceMock?: {
    live: number;
    plays: string[];
    browserSpoken: string[];
    browserCancelled: number;
  };
};

type Capture = {
  held?: boolean;
  deny?: boolean;
  browser?: boolean;
  blockedAudio?: boolean;
  holdAudio?: boolean;
  stall?: boolean;
};
declare global {
  interface Window {
    __capture: {
      opened: number;
      live: number;
      recorded: number;
      stops: number;
      pauses: number;
      resumed: number;
      closed: number;
      recognition: number;
      aborted: number;
      spoken: number;
      playing: number;
      sound: boolean;
      grant(): void;
      emit(bytes: number): void;
      result(words: string): void;
      fail(): void;
      interrupt(): void;
    };
  }
}

async function installVoiceFakes(page: Page, opts: Capture = {}) {
  await page.addInitScript((options: Capture) => {
    const w = window as unknown as Record<string, any>;
    const v = (w.__voiceMock = { live: 0, plays: [] as string[], browserSpoken: [] as string[], browserCancelled: 0 });
    const c = window.__capture = {
      opened: 0, live: 0, recorded: 0, stops: 0, pauses: 0, resumed: 0, closed: 0,
      recognition: 0, aborted: 0, spoken: 0, playing: 0, sound: true,
      interrupt() {}, fail() {}, grant() {}, emit(_bytes: number) {}, result(_words: string) {},
    };
    class Track {
      stopped = false;
      stop() {
        if (this.stopped) return;
        this.stopped = true;
        v.live -= 1;
        c.live -= 1;
      }
    }
    class Stream {
      tracks = [new Track()];
      constructor() {
        v.live += 1;
        c.live += 1;
      }
      getTracks() {
        return this.tracks;
      }
    }
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          c.opened += 1;
          if (options.deny) throw new DOMException("denied", "NotAllowedError");
          if (options.held) await new Promise<void>(resolve => { c.grant = resolve; });
          return new Stream();
        },
      },
    });
    class FakeRecorder {
      static isTypeSupported(t: string) {
        return t === "audio/webm;codecs=opus" || t === "audio/webm";
      }
      state = "inactive";
      mimeType: string;
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      constructor(_s: unknown, opt?: { mimeType?: string }) {
        this.mimeType = opt?.mimeType ?? "audio/webm";
      }
      start() {
        c.recorded += 1;
        c.fail = () => this.onerror?.(new Event("error"));
        c.interrupt = () => this.stop();
        c.emit = (bytes) => this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) });
        this.state = "recording";
      }
      pause() {
        if (this.state === "recording") { c.pauses++; this.state = "paused"; }
      }
      resume() {
        if (this.state === "paused") { c.resumed++; this.state = "recording"; }
      }
      stop() {
        if (this.state === "inactive") return;
        c.stops++;
        this.state = "inactive";
        if (options.stall) return;
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob(["fake-audio-wave7"], { type: this.mimeType }) });
          this.onstop?.();
        }, 15);
      }
    }
    w.MediaRecorder = FakeRecorder;
    w.AudioContext = class {
      state = "running";
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() {
        return {
          frequencyBinCount: 128,
          getByteTimeDomainData: (data: Uint8Array) => data.fill(c.sound ? 192 : 128),
          getByteFrequencyData: (data: Uint8Array) => data.fill(c.sound ? 200 : 0),
        };
      }
      async close() { c.closed++; }
    };
    w.webkitSpeechRecognition = undefined;
    w.SpeechRecognition = !options.browser ? undefined : class {
      onresult?: (event: unknown) => void;
      onend?: () => void;
      start() {
        c.recognition++;
        c.result = words => this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: words } }] });
      }
      stop() { this.onend?.(); }
      abort() { c.aborted++; }
    };

    // Stub HTMLAudioElement playback
    const halted = new WeakSet<HTMLMediaElement>();
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      v.plays.push(this.src);
      if (options.blockedAudio) return Promise.reject(new Error('blocked'));
      c.playing++;
      if (options.holdAudio) return Promise.resolve();
      setTimeout(() => {
        if (!halted.has(this)) this.dispatchEvent(new Event("ended"));
      }, 80);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function (this: HTMLMediaElement) {
      if (!halted.has(this) && c.playing) c.playing--;
      halted.add(this);
    };

    // Stub browser speechSynthesis for universal fallback test
    class FakeUtterance {
      text: string;
      lang = "";
      onend: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    w.SpeechSynthesisUtterance = FakeUtterance;
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak(u: FakeUtterance) {
          v.browserSpoken.push(u.text);
          c.spoken++;
          if (!options.holdAudio) setTimeout(() => u.onend?.(), 60);
        },
        cancel() {
          v.browserCancelled += 1;
        },
      },
    });
  }, opts);
}

async function openClaudeTerminal(page: Page, cwd = "/home/you/code/web-app") {
  const id = (await page.evaluate((dir) => (window as unknown as W).__omherSessions.startTerminal("claude", dir), cwd))!;
  const frame = page.locator(`[data-testid="terminal"][data-session="${id}"]`);
  await expect(frame).toBeVisible();
  await expect.poll(() => page.evaluate(i => (window as unknown as W).__omherSessions.visibleLines(i).some(s => s.includes("(mock)")), id)).toBe(true);
  if (await frame.locator(".xterm-rows").count()) await expect(frame.locator(".xterm-rows")).toContainText("(mock)");
  await expect.poll(() => page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id)).not.toBeNull();
  const pty = (await page.evaluate((i) => (window as unknown as W).__omherSessions.ptyOf(i), id))!;
  return { id, pty };
}

const writes = (page: Page, pty: number) =>
  page.evaluate(
    (p) => ((window as unknown as W).__omherSessionCalls ?? []).filter((c) => c.op === "write" && c.id === p).map((c) => c.data ?? ""),
    pty,
  );

test.describe("Wave 7 mobile 10-minute voice input & universal Read-Aloud", () => {
  test.beforeEach(async () => {
    await mock("mock.reset");
  });

  test("verifies TermKeys, TermChat, and Bot Chat dictation (tidy + NO auto-send) and TermChat Read-Aloud with browser fallback on 390x844 and 412x915", async ({
    page,
  }) => {
    await installVoiceFakes(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await page.evaluate(() =>
      localStorage.setItem("omher.voice.ok", JSON.stringify({ mic: ["default", "kami"], read: ["default", "kami"] })),
    );

    await mock("mock.voice", {
      transcript: "어... 음... src/app/App.tsx 에서 um, /resume 실행해줘",
      provider: "local",
      ms: 40,
    });

    const { pty } = await openClaudeTerminal(page, "/home/you/code/web-app");

    // 1. TermKeys TermIme dictation: inserts tidied transcript into draft only, NEVER auto-sends to PTY
    await page.getByTestId("term-ime-toggle").click();
    const imeInput = page.getByTestId("term-ime-input");
    await expect(imeInput).toBeVisible();
    const imeMic = page.getByTestId("term-ime-mic");
    await expect(imeMic).toBeVisible();

    const ptyBefore = (await writes(page, pty)).length;
    await imeMic.click();
    await expect(page.getByTestId("mic-recording")).toBeVisible();
    await expect(page.getByTestId("mic-recording")).toContainText("/ 10:00");
    await expect(page.getByTestId("mic-waveform")).toBeVisible();
    await expect(page.getByTestId("mic-tidy-toggle")).toHaveAttribute("aria-pressed", "true");
    await imeMic.click();

    await expect(imeInput).toHaveValue("src/app/App.tsx 에서 /resume 실행해줘");
    expect((await writes(page, pty)).length).toBe(ptyBefore);

    // 2. TermChat dictation + universal Read-Aloud (server TTS + browser speechSynthesis fallback)
    await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [pty, MOBILE_IDLE] as const);
    await page.getByTestId("session-terminal-toggle").click();
    const chat = page.getByTestId("term-chat");
    await expect(chat).toBeVisible();
    await expect(chat.getByTestId("bubble-bot").first()).toBeVisible();

    const chatMic = chat.getByTestId("mic");
    await expect(chatMic).toBeVisible();
    const chatBox = chat.getByTestId("composer");
    await chatMic.click();
    await expect(chat.getByTestId("mic-recording")).toBeVisible();
    await expect(chat.getByTestId("mic-recording")).toContainText("/ 10:00");
    await chatMic.click();
    await expect(chatBox).toHaveValue("src/app/App.tsx 에서 /resume 실행해줘");
    expect((await writes(page, pty)).length).toBe(ptyBefore);

    // TermChat Read-Aloud button on assistant reply (server TTS)
    const speakBtn = chat.getByTestId("read-aloud").first();
    await expect(speakBtn).toBeVisible();
    await speakBtn.click();
    await expect.poll(() => page.evaluate(() => (window as unknown as W).__voiceMock?.plays.length ?? 0)).toBeGreaterThan(0);

    await expect(speakBtn).toHaveAttribute("data-state", "idle");

    // Server TTS unavailable -> optional browser speechSynthesis fallback
    await mock("mock.voice", { next: { op: "speak", code: "voice_no_provider", message: "No TTS provider available." } });
    await speakBtn.click();
    await expect(page.getByTestId("read-notice")).toContainText("browser");
    expect(await page.evaluate(() => window.__capture.spoken)).toBe(0);
    await page.getByTestId("read-notice-continue").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as W).__voiceMock?.browserSpoken.length ?? 0))
      .toBeGreaterThan(0);

    // 3. Bot Chat dictation on Android narrow viewport (412x915)
    await page.setViewportSize({ width: 412, height: 915 });
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByTestId("bot-kami").click();
    const botMic = page.getByTestId("mic");
    await expect(botMic).toBeVisible();
    const botBox = page.getByTestId("composer");
    await mock("mock.voice", { transcript: "check deploy logs", provider: "local", ms: 30 });
    await botMic.click();
    await expect(page.getByTestId("mic-recording")).toContainText("/ 10:00");
    await botMic.click();
    await expect(botBox).toHaveValue("check deploy logs");
    expect(await page.evaluate(() => (window as unknown as W).__voiceMock?.live ?? -1)).toBe(0);
  });

  test("desktop (>=700px) TermChat has zero voice/read-aloud regression", async ({ page }) => {
    await installVoiceFakes(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await openApp(page);

    const { pty } = await openClaudeTerminal(page, "/home/you/code/web-app");
    await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p as number, s as string), [pty, MOBILE_IDLE] as const);
    await page.getByTestId("session-terminal-toggle").click();
    const chat = page.getByTestId("term-chat");
    await expect(chat).toBeVisible();
    await expect(chat.getByTestId("bubble-bot").first()).toBeVisible();
    await expect(chat.getByTestId("mic")).toHaveCount(0);
    await expect(chat.getByTestId("read-aloud")).toHaveCount(0);
  });
});

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);
async function phone(page: Page, options: Capture = {}, allow = true) {
  await installVoiceFakes(page, options);
  await openApp(page);
  if (allow) await page.evaluate(() => localStorage.setItem("omher.voice.ok", JSON.stringify({ mic: ["kami"], read: ["kami"] })));
  const mic = page.getByTestId("mic");
  await expect(mic).toBeVisible();
  return { mic, box: page.getByTestId("composer"), read: page.getByTestId("read-aloud").first() };
}

async function background(page: Page, event: "hidden" | "pagehide") {
  await page.evaluate(kind => {
    if (kind === "pagehide") {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    } else {
      for (const value of ["hidden", "visible"]) {
        Object.defineProperty(document, "visibilityState", { value, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    }
  }, event);
}

async function intercept(page: Page, hold?: string) {
  const calls: string[] = [];
  const types: string[] = [];
  let release: (() => void) | undefined;
  await page.routeWebSocket(url => url.port === String(MOCK), client => {
    const server = client.connectToServer();
    let pending: string | undefined;
    client.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      calls.push(msg.op);
      if (msg.op === "voice.transcribe") types.push(msg.mime);
      if (msg.op === hold && !pending) pending = msg.id;
      server.send(raw);
    });
    server.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (pending && msg.id === pending) release = () => client.send(raw);
      else client.send(raw);
    });
  });
  return {
    calls, types,
    held: () => expect.poll(() => !!release).toBe(true),
    async resume() {
      if (!release) throw new Error("no reply to release");
      release();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    },
  };
}

async function checkHitArea(button: Locator) {
  await expect(button).toBeVisible();
  await expect(button).toBeInViewport({ ratio: 1 });
  const area = await button.evaluate(el => {
    const { left, top, width, height } = el.getBoundingClientRect();
    const cx = left + width / 2;
    const cy = top + height / 2;
    // The 44 consecutive CSS pixels can start 21 or 22 pixels before the centre.
    for (const dx of [22, 21]) {
      for (const dy of [22, 21]) {
        let hits = 0;
        for (let x = 0; x < 44; x++) {
          for (let y = 0; y < 44; y++) {
            if (el.contains(document.elementFromPoint(cx - dx + x, cy - dy + y))) hits++;
          }
        }
        if (hits === 44 * 44) return true;
      }
    }
    return false;
  });
  expect(area, "every point of a 44px square hits " + await button.getAttribute("data-testid")).toBe(true);
}

test.describe("phone voice lifecycle", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test.beforeEach(async () => { await mock("mock.reset"); });

  for (const event of ["hidden", "pagehide", "cancel", "switch"] as const) {
    test(`late permission after ${event} closes the track without recording`, async ({ page }) => {
      const net = await intercept(page);
      const { mic } = await phone(page, { held: true });
      await mic.tap();
      await expect(page.getByTestId("mic-opening")).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.__capture.opened)).toBe(1);
      if (event === "switch") {
        await page.getByRole("button", { name: "Menu" }).tap();
        await page.getByTestId("bot-friren").tap();
      } else if (event === "cancel") await page.getByTestId("mic-cancel").tap();
      else await background(page, event);
      await page.evaluate(() => window.__capture.grant());
      expect(await page.evaluate(() => {
        const { opened, live, recorded } = window.__capture;
        return { opened, live, recorded };
      })).toEqual({ opened: 1, live: 0, recorded: 0 });
      await expect(mic).toHaveAttribute("data-state", "idle");
      expect(net.calls).not.toContain("voice.transcribe");
    });
  }

  test("hide cancels a pending voice choice before browser recognition can start", async ({ page }) => {
    await mock("mock.voice", { info: { supported: false } });
    const net = await intercept(page, "voice.info");
    const { mic } = await phone(page, { browser: true }, false);
    await mic.tap();
    await net.held();
    await background(page, "hidden");
    await net.resume();
    expect(await page.evaluate(() => window.__capture.recognition)).toBe(0);
    await expect(page.getByTestId("mic-notice")).toHaveCount(0);
    await expect(mic).toHaveAttribute("data-state", "idle");
  });

  test("waiting for stop never holds the microphone or recorder clock", async ({ page }) => {
    await page.clock.install();
    const { mic } = await phone(page, { stall: true });
    await mic.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    await mic.tap();
    expect(await page.evaluate(() => {
      const { live, closed, stops } = window.__capture;
      return { live, closed, stops };
    })).toEqual({ live: 0, closed: 1, stops: 1 });
    await page.clock.fastForward(10_000);
    await expect(mic).toHaveAttribute("data-state", "idle");
    await expect(page.getByTestId("mic-error")).toBeVisible();
  });

  test("ten-minute recording pauses on silence, resumes on speech, then releases and transcribes once", async ({ page }) => {
    await page.clock.install();
    const net = await intercept(page);
    const { mic, box } = await phone(page);
    await mic.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    await page.evaluate(() => { window.__capture.sound = false; });
    await page.clock.runFor(2800);
    await expect(page.getByTestId("mic-recording-status")).toContainText("Paused");
    await page.evaluate(() => { window.__capture.sound = true; });
    await page.clock.runFor(100);
    await expect(page.getByTestId("mic-recording-status")).toContainText("Recording");
    await page.clock.fastForward(590_000);
    await expect(mic).toHaveAttribute("data-state", "recording");
    await page.clock.fastForward(10_000);
    await expect(box).toHaveValue("check the deploy logs");
    expect(await page.evaluate(() => {
      const { live, pauses, resumed, stops, closed } = window.__capture;
      return { live, pauses, resumed, stops, closed };
    })).toEqual({ live: 0, pauses: 1, resumed: 1, stops: 1, closed: 1 });
    expect(net.calls.filter(op => op === "voice.transcribe")).toHaveLength(1);
    expect(net.types).toEqual(["audio/webm;codecs=opus"]);
    expect(net.calls).not.toContain("chat.send");
  });

  test("a chunk that passes 20 MiB is discarded before upload", async ({ page }) => {
    const net = await intercept(page);
    const { mic, box } = await phone(page);
    await mic.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    await page.evaluate(() => window.__capture.emit(20 * 1024 * 1024 + 1));
    expect(await page.evaluate(() => window.__capture.live)).toBe(0);
    await expect(page.getByTestId("mic-error")).toContainText("20");
    expect(net.calls).not.toContain("voice.transcribe");
    await expect(box).toHaveValue("");
  });

  for (const action of ["edit", "hide", "switch"] as const) {
    test(`a delayed transcript respects the current selection after ${action}`, async ({ page }) => {
      const net = await intercept(page, "voice.transcribe");
      await mock("mock.voice", { transcript: "배포 --dry-run" });
      const { mic, box } = await phone(page);
      await box.fill("이전");
      await mic.tap();
      await expect(mic).toHaveAttribute("data-state", "recording");
      await mic.tap();
      await net.held();
      if (action === "switch") {
        await page.getByRole("button", { name: "Menu" }).tap();
        await page.getByTestId("bot-friren").tap();
      }
      await box.fill("새 초안 유지");
      await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 4));
      if (action === "hide") await background(page, "hidden");
      await net.resume();
      await expect(box).toHaveValue(action === "edit" ? "새 배포 --dry-run 유지" : "새 초안 유지");
      expect(net.calls).not.toContain("chat.send");
    });
  }

  test("a browser voice choice can be declined, reconsidered, then cancelled without sending", async ({ page }) => {
    const net = await intercept(page);
    await mock("mock.voice", { info: { supported: false } });
    const { mic, box } = await phone(page, { browser: true }, false);
    await mic.tap();
    await expect(page.getByTestId("mic-notice")).toContainText("browser");
    expect(await page.evaluate(() => window.__capture.recognition)).toBe(0);
    await page.getByTestId("mic-notice-cancel").tap();
    await page.reload();
    await mic.tap();
    await page.getByTestId("mic-review").tap();
    await page.getByTestId("mic-notice-continue").tap();
    await page.evaluate(() => window.__capture.result("비공개 초안"));
    await expect(page.getByTestId("mic-interim")).toContainText("비공개 초안");
    await background(page, "hidden");
    await page.evaluate(() => window.__capture.result("취소한 음성"));
    expect(await page.evaluate(() => window.__capture.aborted)).toBe(1);
    await expect(box).toHaveValue("");
    await mic.tap();
    await page.evaluate(() => window.__capture.result("한글 `echo  ok`"));
    await mic.tap();
    await expect(box).toHaveValue("한글 `echo  ok`");
    expect(net.calls).not.toContain("chat.send");
    expect(net.calls).not.toContain("voice.transcribe");
    expect(await page.evaluate(() => JSON.stringify(localStorage).includes("비공개 초안"))).toBe(false);
  });

  test("Android permission denial does not fall back to a second microphone", async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: "Linux; Android 15" }));
    const { mic } = await phone(page, { browser: true, deny: true });
    await mic.tap();
    await expect(page.getByTestId("mic-error")).toContainText("browser");
    expect(await page.evaluate(() => window.__capture.recognition)).toBe(0);
  });

  for (const action of ["stop", "mic", "switch", "pagehide"] as const) {
    test(`late TTS refusal after ${action} cannot restart speech`, async ({ page }) => {
      const net = await intercept(page, "voice.speak");
      await mock("mock.voice", { next: { op: "speak", code: "disconnected", message: "offline" } });
      const { mic, read } = await phone(page);
      await page.evaluate(() => localStorage.setItem("omher.voice.ok", JSON.stringify({
        mic: ["kami"], read: ["kami"], browser: { read: "allow" },
      })));
      await read.tap();
      await net.held();
      if (action === "stop") await read.tap();
      if (action === "mic") await mic.tap();
      if (action === "switch") {
        await page.getByRole("button", { name: "Menu" }).tap();
        await page.getByTestId("bot-friren").tap();
      }
      if (action === "pagehide") await background(page, "pagehide");
      if (action === "stop" || action === "pagehide") await expect(read).toHaveAttribute("data-state", "idle");
      await net.resume();
      expect(await page.evaluate(() => window.__capture.spoken)).toBe(0);
      await expect(page.getByTestId("read-notice")).toHaveCount(0);
      await expect(page.getByTestId("read-status")).toHaveCount(0);
    });
  }

  test("the last chosen answer owns a delayed first-use notice", async ({ page }) => {
    const net = await intercept(page, "voice.info");
    await phone(page, {}, false);
    const buttons = page.getByTestId("read-aloud");
    await buttons.nth(0).tap();
    await net.held();
    await buttons.nth(1).tap();
    await net.resume();
    await expect(page.getByTestId("read-notice")).toHaveCount(1);
    await expect(page.getByTestId("bubble-bot").nth(1).getByTestId("read-notice")).toBeVisible();
  });

  test("a blocked autoplay reports an error and does not retry through browser speech", async ({ page }) => {
    const { read } = await phone(page, { blockedAudio: true });
    await read.tap();
    await expect(page.getByTestId("read-error")).toContainText("play");
    expect(await page.evaluate(() => window.__capture.spoken)).toBe(0);
  });

  test("Korean consent and recording controls have separate 44px targets at 320px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
    const { mic } = await phone(page, {}, false);
    await mic.tap();
    await expect(page.getByTestId("mic-notice")).toContainText("녹음");
    const go = page.getByTestId("mic-notice-continue");
    if (process.env.OMHER_SHOTS) {
      console.log(await page.getByTestId("mic-notice").ariaSnapshot());
      await page.screenshot({ path: process.env.OMHER_SHOTS + "/voice-notice-ko.png" });
    }
    await checkHitArea(page.getByTestId("mic-notice-cancel"));
    await checkHitArea(go);
    expect(await go.evaluate(el => el.getBoundingClientRect().height)).toBe(24);
    await checkHitArea(mic);
    await go.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + "/voice-recording-ko.png" });
    await checkHitArea(page.getByTestId("mic-tidy-toggle"));
    await checkHitArea(page.getByTestId("mic-cancel"));
    await checkHitArea(page.getByTestId("attach"));
    await checkHitArea(mic);
    await page.getByTestId("mic-cancel").tap();
    expect(await page.evaluate(() => window.__capture.live)).toBe(0);
  });

  test("TermKeys handles IME, Enter, Escape, code in a multiline draft and narrow-mode exit", async ({ page }) => {
    const net = await intercept(page);
    await phone(page);
    await page.evaluate(() => localStorage.setItem("omher.voice.ok", JSON.stringify({ mic: ["default"] })));
    const { pty } = await openClaudeTerminal(page);
    const before = await writes(page, pty);
    await page.getByTestId("term-ime-toggle").tap();
    const mic = page.getByTestId("term-ime-mic");
    const input = page.getByTestId("term-ime-input");
    await input.fill("시작 삭제 끝");
    await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(3, 5));
    const code = "```sh\n  echo um, value\n```";
    await mock("mock.voice", { transcript: "어...\n" + code + "\n음... 확인" });
    await mic.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    await input.evaluate(el => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await expect(mic).toHaveAttribute("data-state", "recording");
    await input.press("Enter");
    await expect(page.getByTestId("term-ime-textarea")).toHaveValue("시작 " + code + "\n확인 끝");
    await mic.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    await page.getByTestId("term-ime-textarea").press("Escape");
    await expect(mic).toHaveAttribute("data-state", "idle");
    await mic.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    await page.setViewportSize({ width: 699, height: 844 });
    await expect(mic).toHaveAttribute("data-state", "recording");
    await page.setViewportSize({ width: 700, height: 844 });
    await expect(mic).toHaveCount(0);
    expect(await page.evaluate(() => window.__capture.live)).toBe(0);
    expect(await writes(page, pty)).toEqual(before);
    expect(net.types).toHaveLength(1);
  });

  test("a narrow thread can opt into browser dictation and stop at ten minutes", async ({ page }) => {
    await page.clock.install();
    await mock("mock.threads", { bot: "kami", threads: [{ title: "음성 스레드", ago: 60 }] });
    await mock("mock.voice", { info: { supported: false } });
    const net = await intercept(page);
    await phone(page, { browser: true }, false);
    await page.getByRole("button", { name: "Menu" }).tap();
    await page.locator('[data-testid^="thread-row-"]').filter({ hasText: "음성 스레드" }).first().tap();
    const thread = page.getByTestId("thread-chat");
    await thread.getByTestId("mic").tap();
    await thread.getByTestId("mic-notice-continue").tap();
    await expect(thread.getByTestId("mic-recording")).toHaveAttribute("data-mode", "browser");
    await page.evaluate(() => window.__capture.result("코드 `a  b`"));
    await page.clock.fastForward(601_000);
    await expect(thread.getByTestId("composer")).toHaveValue("코드 `a  b`");
    await expect(thread.getByTestId("mic-done")).toContainText("10:00");
    expect(net.types).toHaveLength(0);
    expect(net.calls).not.toContain("chat.send");
  });

  for (const event of ["offline", "mode", "error", "interruption"] as const) {
    test(`an active recorder is released on ${event} without a transcript`, async ({ page }) => {
      const net = await intercept(page);
      const { mic } = await phone(page);
      await mic.tap();
      await expect(mic).toHaveAttribute("data-state", "recording");
      if (event === "offline") await mock("mock.botStatus", { bot: "kami", status: "offline" });
      if (event === "mode") await page.evaluate(async () => {
        const { noteServerMode } = await import("/src/app/remote.ts" as string);
        noteServerMode({ mode: "remote" });
      });
      if (event === "error") await page.evaluate(() => window.__capture.fail());
      if (event === "interruption") await page.evaluate(() => window.__capture.interrupt());
      await expect.poll(() => page.evaluate(() => [window.__capture.live, window.__capture.closed])).toEqual([0, 1]);
      await expect(page.getByTestId("mic-transcribing")).toHaveCount(0);
      if (event === "error" || event === "interruption") await expect(page.getByTestId("mic-error")).toBeVisible();
      expect(net.types).toHaveLength(0);
    });
  }

  test("active playback stops on relay loss or hiding and browser reading has its own consent", async ({ page }) => {
    const { read } = await phone(page, { holdAudio: true });
    await read.tap();
    await expect(read).toHaveAttribute("data-state", "playing");
    expect(await page.evaluate(() => window.__capture.playing)).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event("omher-relay-down")));
    await expect(read).toHaveAttribute("data-state", "idle");
    expect(await page.evaluate(() => window.__capture.playing)).toBe(0);
    await page.evaluate(() => localStorage.setItem("omher.voice.ok", JSON.stringify({ browser: { mic: "allow" } })));
    await mock("mock.voice", { info: { supported: false } });
    await read.tap();
    await expect(page.getByTestId("read-notice")).toContainText("browser");
    await page.getByTestId("read-notice-cancel").tap();
    await read.tap();
    await page.getByTestId("read-review").tap();
    expect(await page.evaluate(() => window.__capture.spoken)).toBe(0);
    await page.getByTestId("read-notice-continue").tap();
    await expect(read).toHaveAttribute("data-state", "playing");
    const cancelled = () => page.evaluate(() => (window as unknown as W).__voiceMock?.browserCancelled);
    const before = await cancelled();
    await background(page, "hidden");
    await expect(read).toHaveAttribute("data-state", "idle");
    expect(await cancelled()).toBe(before! + 1);
    expect(await page.evaluate(() => window.__capture.spoken)).toBe(1);
  });
  for (const surface of ["thread", "TermChat", "TermKeys"] as const) {
    test(`${surface} observes voice limits, inserts at the caret and offers a browser retry after provider loss`, async ({ page }) => {
      await page.clock.install();
      if (surface === "thread") await mock("mock.threads", { bot: "kami", threads: [{ title: "전사", ago: 60 }] });
      const net = await intercept(page);
      await mock("mock.voice", { transcript: "확인 --dry-run" });
      await phone(page, { browser: true });
      await page.evaluate(() => localStorage.setItem("omher.voice.ok", JSON.stringify({ mic: ["default", "kami"] })));
      let pty: number | undefined;
      if (surface === "thread") {
        await page.getByRole("button", { name: "Menu" }).tap();
        await page.locator('[data-testid^="thread-row-"]').filter({ hasText: "전사" }).first().tap();
        await expect(page.getByTestId("thread-chat")).toBeVisible();
      } else {
        pty = (await openClaudeTerminal(page)).pty;
        if (surface === "TermKeys") await page.getByTestId("term-ime-toggle").tap();
        else {
          await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p, s), [pty, MOBILE_IDLE] as const);
          await page.getByTestId("session-terminal-toggle").tap();
          await expect(page.getByTestId("term-chat")).toBeVisible();
        }
      }
      const baseline = pty === undefined ? [] : await writes(page, pty);
      const mic = page.getByTestId(surface === "TermKeys" ? "term-ime-mic" : "mic");
      const draft = page.getByTestId(surface === "TermKeys" ? "term-ime-input" : "composer");
      await draft.fill("한글 대상 유지");
      await draft.evaluate((el: HTMLInputElement) => el.setSelectionRange(3, 5));
      await mic.tap();
      await expect(mic).toHaveAttribute("data-state", "recording");
      await page.evaluate(() => { window.__capture.sound = false; });
      await page.clock.runFor(2700);
      await expect(page.getByTestId("mic-recording-status")).toContainText("Paused");
      await page.evaluate(() => { window.__capture.sound = true; });
      await page.clock.runFor(130);
      await expect(page.getByTestId("mic-recording-status")).toContainText("Recording");
      await page.clock.fastForward(600_000);
      await expect(draft).toHaveValue("한글 확인 --dry-run 유지");
      await expect(page.getByTestId("mic-done")).toContainText("10:00");
      await mic.tap();
      await expect(mic).toHaveAttribute("data-state", "recording");
      await page.evaluate(() => window.__capture.emit(20 * 1024 * 1024 + 1));
      await expect(page.getByTestId("mic-error")).toContainText("20");
      expect(net.types).toHaveLength(1);
      await mock("mock.voice", { next: { op: "transcribe", code: "voice_no_provider", message: "provider unavailable" } });
      await mic.tap();
      await expect(mic).toHaveAttribute("data-state", "recording");
      await mic.tap();
      await expect(page.getByTestId("mic-error")).toContainText("browser");
      expect(await page.evaluate(() => [window.__capture.live, window.__capture.recognition])).toEqual([0, 0]);
      await mic.tap();
      await page.getByTestId("mic-notice-continue").tap();
      await expect(page.getByTestId("mic-recording")).toHaveAttribute("data-mode", "browser");
      await background(page, "pagehide");
      expect(await page.evaluate(() => window.__capture.aborted)).toBe(1);
      await expect(draft).toHaveValue("한글 확인 --dry-run 유지");
      expect(net.types).toHaveLength(2);
      expect(net.calls).not.toContain("chat.send");
      if (pty !== undefined) expect(await writes(page, pty)).toEqual(baseline);
    });
  }

  for (const [surface, width, height, locale] of [["chat", 568, 320, "ja"], ["TermChat", 320, 568, "zh"]] as const) {
    test(`a long ${locale} notice scrolls and accepts touch in ${surface} at ${width}×${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript(lang => {
        localStorage.setItem("omher.lang", lang);
        localStorage.setItem("omher.theme", "dark");
        localStorage.setItem("omher.look", JSON.stringify({ text: "large", bubbles: "open" }));
      }, locale);
      const provider = "local-" + "speech".repeat(34);
      await mock("mock.voice", { info: { stt: { where: "local", enabled: true, provider } } });
      await phone(page, {}, false);
      if (surface === "TermChat") {
        const { pty } = await openClaudeTerminal(page);
        await page.evaluate(([p, s]) => (window as unknown as W).__omherMockOut(p, s), [pty, MOBILE_IDLE] as const);
        await page.getByTestId("session-terminal-toggle").tap();
        await expect(page.getByTestId("term-chat")).toBeVisible();
        await expect(page.locator(".ss-termchat > .cw")).toHaveCSS("margin-top", "6px");
      }
      await page.getByTestId("mic").tap();
      const notice = page.getByTestId("mic-notice");
      await expect(notice).toContainText(provider);
      await notice.evaluate(el => { el.scrollTop = 0; });
      await expect(notice.locator(".voice-notice-h")).toBeInViewport({ ratio: 1 });
      expect(await notice.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight)).toBe(true);
      await notice.evaluate(el => { el.scrollTop = el.scrollHeight; });
      if (process.env.OMHER_SHOTS) await page.screenshot({ path: process.env.OMHER_SHOTS + "/voice-notice-" + locale + ".png" });
      await checkHitArea(page.getByTestId("mic-notice-continue"));
      const cancel = page.getByTestId("mic-notice-cancel");
      await checkHitArea(cancel);
      await cancel.tap();
      await expect(notice).toHaveCount(0);
      expect(await page.evaluate(() => window.__capture.opened)).toBe(0);
    });
  }

  test("a terminal secret prompt discards an active recording and never transcribes", async ({ page }) => {
    const net = await intercept(page);
    await phone(page);
    await page.evaluate(() => localStorage.setItem("omher.voice.ok", JSON.stringify({ mic: ["default"] })));
    const { pty } = await openClaudeTerminal(page);
    const before = await writes(page, pty);
    await page.getByTestId("term-ime-toggle").tap();
    const mic = page.getByTestId("term-ime-mic");
    await mic.tap();
    await expect(mic).toHaveAttribute("data-state", "recording");
    await feed(page, "\x1b[2J\x1b[H암호: ");
    await expect(page.getByTestId("secret-input-field")).toBeFocused();
    await expect(mic).toHaveCount(0);
    expect(await page.evaluate(() => window.__capture.live)).toBe(0);
    await feed(page, "\x1b[2J\x1b[Hdone > ");
    await expect(page.getByTestId("secret-input-sheet")).toHaveCount(0);
    expect(net.types).toHaveLength(0);
    expect(await writes(page, pty)).toEqual(before);
  });

  test("a previous Hermes grant cannot open a recorder for disabled STT", async ({ page }) => {
    const net = await intercept(page);
    await mock("mock.voice", { info: { stt: { where: "off", enabled: false, provider: "" } } });
    const { mic } = await phone(page, { browser: true });
    await mic.tap();
    await expect(page.getByTestId("mic-notice")).toContainText("browser");
    await page.getByTestId("mic-notice-cancel").tap();
    expect(await page.evaluate(() => [window.__capture.opened, window.__capture.recognition])).toEqual([0, 0]);
    expect(net.types).toHaveLength(0);
  });

  test("unsupported speech without browser recognition gives a reason before opening the microphone", async ({ page }) => {
    const net = await intercept(page);
    await mock("mock.voice", { info: { supported: false } });
    const { mic } = await phone(page);
    await mic.tap();
    await expect(page.getByTestId("mic-error")).toContainText("Hermes");
    await expect(page.getByTestId("mic-error")).toContainText("browser");
    expect(await page.evaluate(() => window.__capture.opened)).toBe(0);
    expect(net.types).toHaveLength(0);
  });

  test("a long consent stays above the keyboard and can be declined on a compact phone", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(() => {
      const vv = Object.assign(new EventTarget(), { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, scale: 1 });
      Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    });
    const { mic, box } = await phone(page, {}, false);
    await box.focus();
    await page.evaluate(() => {
      const vv = window.visualViewport as unknown as EventTarget & { height: number };
      vv.height = 320;
      vv.dispatchEvent(new Event("resize"));
    });
    await expect.poll(() => box.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(320);
    await mic.tap();
    const notice = page.getByTestId("mic-notice");
    await expect(notice).toBeVisible();
    await notice.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const cancel = page.getByTestId("mic-notice-cancel");
    await expect.poll(() => cancel.evaluate(el => el.getBoundingClientRect().bottom + 11)).toBeLessThanOrEqual(320);
    await checkHitArea(cancel);
    await cancel.tap();
    expect(await page.evaluate(() => window.__capture.opened)).toBe(0);
  });

  for (const [width, height] of [[320, 568], [699, 375]]) {
    test(`TermKeys mic and expand edges stay separate at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
      await phone(page, {}, false);
      const { pty } = await openClaudeTerminal(page);
      const before = await writes(page, pty);
      await page.getByTestId("term-ime-toggle").tap();
      const input = page.getByTestId("term-ime-input");
      const mic = page.getByTestId("term-ime-mic");
      const expand = page.getByTestId("term-ime-expand");
      const send = page.getByTestId("term-ime-send");
      await input.fill("한글 초안 유지");
      const edge = (button: Locator) => button.evaluate(el => {
        const { left, top, width, height } = el.getBoundingClientRect();
        const x = left + width / 2 + 20;
        const y = top + height / 2;
        return { x, y, hit: document.elementFromPoint(x, y)?.closest("button")?.dataset.testid };
      });
      const first = await edge(mic);
      expect.soft(first.hit).toBe("term-ime-mic");
      expect.soft((await edge(expand)).hit).toBe("term-ime-expand");
      await page.touchscreen.tap(first.x, first.y);
      await expect(page.getByTestId("mic-notice")).toBeVisible();
      await page.getByTestId("mic-notice-cancel").tap();
      await expect(expand).toHaveAttribute("aria-pressed", "false");
      for (const field of [input, page.getByTestId("term-ime-textarea")]) {
        await expect(field).toHaveValue("한글 초안 유지");
        await expect(field).toBeInViewport({ ratio: 1 });
        expect(await field.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
        await checkHitArea(mic);
        await checkHitArea(expand);
        await checkHitArea(send);
        if (process.env.OMHER_SHOTS) {
          const suffix = field === input ? "line" : "multi";
          await page.screenshot({ path: process.env.OMHER_SHOTS + "/voice-keys-" + width + "-" + suffix + ".png" });
        }
        const next = await edge(expand);
        await page.touchscreen.tap(next.x, next.y);
      }
      await expect(input).toHaveValue("한글 초안 유지");
      expect(await page.evaluate(() => window.__capture.opened)).toBe(0);
      expect(await writes(page, pty)).toEqual(before);
    });
  }
});
