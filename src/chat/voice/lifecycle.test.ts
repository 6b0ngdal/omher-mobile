import { afterEach, describe, expect, it, vi } from "vitest";
import { readAloudBrowser, startBrowserRecognition, type BrowserSpeechRec } from "./browserVoice";
import { readAloud, stopSpeech } from "./speech";
import { allowVoice, browserVoiceChoice, micFailure, osOf, setBrowserVoiceChoice, voiceAllowed } from "./voice";
import { startStreamVad } from "./vad";
import { tidyTranscript } from "./tidy";

afterEach(() => {
  stopSpeech();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

class Recognizer implements BrowserSpeechRec {
  lang = "";
  continuous = false;
  interimResults = false;
  onresult: BrowserSpeechRec["onresult"] = null;
  onerror: BrowserSpeechRec["onerror"] = null;
  onend: BrowserSpeechRec["onend"] = null;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
}

function listen(rec = new Recognizer()) {
  const onDone = vi.fn();
  const onError = vi.fn();
  const onInterim = vi.fn();
  const session = startBrowserRecognition({
    win: { SpeechRecognition: class { constructor() { return rec; } } },
    lang: "ko", onDone, onError, onInterim,
  });
  return { rec, session, onDone, onError, onInterim };
}

describe("browser dictation", () => {
  it("preserves unchanged segments, corrections and spaces in Korean + code", () => {
    const { rec, onDone, onInterim } = listen();
    const prefix = { isFinal: false, 0: { transcript: "한글" } };
    const code = { isFinal: false, 0: { transcript: "`a  b`" } };
    rec.onresult?.({ resultIndex: 0, results: [prefix] });
    rec.onresult?.({ resultIndex: 1, results: [prefix, code] });
    expect(onInterim).toHaveBeenLastCalledWith("한글 `a  b`");
    const fixed = { ...prefix, isFinal: true };
    rec.onresult?.({ resultIndex: 0, results: [fixed, code] });
    rec.onresult?.({ resultIndex: 0, results: [fixed, { ...code, isFinal: true }] });
    rec.onend?.();
    expect(onDone).toHaveBeenCalledExactlyOnceWith("한글 `a  b`");
  });

  it("aborts a stalled stop once and ignores late events", () => {
    vi.useFakeTimers();
    const { rec, session, onDone, onError } = listen();
    const late = rec.onend;
    session?.stop();
    session?.stop();
    vi.advanceTimersByTime(10_000);
    late?.();
    expect(rec.abort).toHaveBeenCalledOnce();
    expect(rec.stop).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(onDone).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles denied constructors and synchronous errors without a live session", () => {
    const onError = vi.fn();
    const result = startBrowserRecognition({
      win: { SpeechRecognition: class { constructor() { throw new DOMException("denied", "NotAllowedError"); } } },
      onDone: vi.fn(), onError, onInterim: vi.fn(),
    });
    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledExactlyOnceWith("not-allowed");
    const rec = new Recognizer();
    rec.start.mockImplementation(() => rec.onerror?.({ error: "not-allowed" }));
    const failed = listen(rec);
    expect(failed.onError).toHaveBeenCalledExactlyOnceWith("not-allowed");
    expect(failed.session).toBeNull();
  });

  it.each(["iPhone; CPU iPhone OS like Mac OS X", "Linux; Android 15"])("gives site permission help for %s", ua => {
    const denied = micFailure({ name: "NotAllowedError" }, osOf(ua));
    expect(denied.hint).toBe("voice.micAllowMobile");
  });

  it("never pauses on a suspended audio clock, and recovers when the analyser stops", () => {
    vi.useFakeTimers();
    const onPause = vi.fn();
    const onResume = vi.fn();
    const close = vi.fn(async () => {});
    let state = "suspended";
    vi.stubGlobal("AudioContext", class {
      get state() { return state; }
      close = close;
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() {
        return { frequencyBinCount: 128, getByteTimeDomainData: (data: Uint8Array) => data.fill(128), getByteFrequencyData() {} };
      }
    });
    const vad = startStreamVad({} as MediaStream, { onPause, onResume, onLevels: vi.fn() });
    vi.advanceTimersByTime(3_000);
    expect(onPause).not.toHaveBeenCalled();
    state = "running";
    vi.advanceTimersByTime(3_000);
    expect(onPause).toHaveBeenCalledOnce();
    state = "suspended";
    vi.advanceTimersByTime(100);
    expect(onResume).toHaveBeenCalledOnce();
    vad.stop();
    vad.stop();
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("read aloud cancellation", () => {
  it("settles on stop without waiting for a delayed voice.speak refusal", async () => {
    let fail = (_: unknown) => {};
    const run = readAloud("답변", () => new Promise((_, reject) => { fail = reject; }), vi.fn());
    const outcome = run.done.then(() => "stopped", () => "failed");
    run.stop();
    const status = await Promise.race([outcome, new Promise(resolve => setTimeout(() => resolve("pending"), 0))]);
    fail({ code: "disconnected" });
    expect([status, await outcome]).toEqual(["stopped", "stopped"]);
  });

  it("does not speak the next sentence after the browser interrupts playback", async () => {
    const speak = vi.fn((u: SpeechSynthesisUtterance) => u.onerror?.call(u, { error: "interrupted" } as SpeechSynthesisErrorEvent));
    const r = readAloudBrowser("시작 " + "x".repeat(417) + ". 끝.", {
      win: { speechSynthesis: { speak, cancel() {} }, SpeechSynthesisUtterance: class {} },
      onState: vi.fn(),
    });
    await r.done;
    expect(speak).toHaveBeenCalledOnce();
  });
});

describe("dictation privacy and code", () => {
  it.each(["```", "~~~"])("keeps a complete %s code block including indentation and filler-like identifiers", fence => {
    const code = [fence + "sh", "  echo um, value", "  echo 가 가", fence].join("\n");
    expect(tidyTranscript("어...\n" + code + "\n음... 확인")).toBe(code + "\n확인");
  });

  it("only accepts explicit browser choices and keeps them separate from existing bot permission", () => {
    let value = JSON.stringify({ mic: ["default"], browser: { read: true, mic: "deny" } });
    const store = { getItem: () => value, setItem: (_: string, next: string) => { value = next; } };
    expect(browserVoiceChoice("read", store)).toBeUndefined();
    expect(browserVoiceChoice("mic", store)).toBe("deny");
    setBrowserVoiceChoice("read", "allow", store);
    expect(browserVoiceChoice("mic", store)).toBe("deny");
    expect(voiceAllowed("read", "default", store)).toBe(false);
    setBrowserVoiceChoice("mic", "allow", store);
    allowVoice("read", "kami", store);
    expect(JSON.parse(value)).toEqual({ mic: ["default"], read: ["kami"], browser: { read: "allow", mic: "allow" } });
    expect(browserVoiceChoice("mic", null)).toBeUndefined();
  });
});
