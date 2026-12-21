// Dictation (BOUNDARY rules 54 and 99). Only an explicit stop or limit can send the local recording to Hermes.
// Browser recognition can send audio while listening and requires separate consent. Both paths insert a draft.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Bot, VoiceInfo } from "../../lib/protocol";
import { useStore } from "../../state/store";
import { useServerMode } from "../../app/remote";
import { lang, t, type Key } from "../../i18n";
import { claimMic, voiceInfoOnce } from "./speech";
import {
  allowVoice,
  blobBase64,
  browserVoiceChoice,
  canRecord,
  clock,
  micFailure,
  osOf,
  pickMime,
  RECORD_MAX_BYTES,
  RECORD_MAX_MS,
  STT_WHERE,
  voiceAllowed,
  voiceFailure,
} from "./voice";
import { startStreamVad, VAD_BAR_COUNT } from "./vad";
import { readVoiceTidy, tidyTranscript, writeVoiceTidy } from "./tidy";
import {
  canBrowserRecognize,
  isVoiceFallbackCode,
  startBrowserRecognition,
  STOP_GRACE_MS,
} from "./browserVoice";
import { SquareIcon } from "./ReadAloud";
import { BrowserVoiceNotice, VoiceNotice } from "./VoiceNotice";
import "./voice.css";

const MicIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
    <path d="M12 17.5V21" />
  </svg>
);

type Phase = { kind: "idle" } | { kind: "opening" } | { kind: "recording"; started: number; mode: "server" | "browser" } | { kind: "transcribing" };
type Limit = "time" | "size" | null;
type Line =
  | { kind: "done"; provider: string; limit: Limit; tidied?: boolean }
  | { kind: "silent"; limit: Limit }
  | { kind: "fail"; head: Key; said?: string; hint?: Key };
type Operation = {
  release(): void;
  dispose?(): void;
  stop?(reason: Limit): void;
};

export interface VoiceMic {
  /** The button for the composer's row, or null when this chat has no microphone. */
  button: ReactNode;
  /** The recording's state, the first-use notice or the last outcome, for above the text. */
  line: ReactNode;
  /** A recording runs: Enter stops it instead of sending. */
  recording: boolean;
  /** Something can be cancelled (opening, recording, transcribing): Escape cancels it. */
  busy: boolean;
  stop(): void;
  cancel(): void;
}

export function useVoiceMic({
  bot,
  target,
  allowBrowserFallback = false,
  promptHint,
  defaultTidy = false,
  compact = false,
  offline,
  insert,
  focusBox,
}: {
  bot?: Bot;
  target: string;
  /** Offer browser dictation with its own permission when Hermes cannot transcribe. */
  allowBrowserFallback?: boolean;
  /** Optional bounded prompt hint (app language, workspace files, slash commands) sent with server STT. */
  promptHint?: string;
  /** Default state of code-preserving filler tidy toggle when user has not explicitly saved one yet. */
  defaultTidy?: boolean;
  /** Compact button styling (used inside TermKeys input bar). */
  compact?: boolean;
  offline: boolean;
  insert: (words: string) => void;
  /** Put the keyboard in the composer's text box (after Continue, so Enter stops and Escape cancels the recording). */
  focusBox: () => void;
}): VoiceMic {
  const s = useStore();
  const mode = useServerMode();
  const remote = mode.mode === "remote";
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [line, setLine] = useState<Line | null>(null);
  const [ask, setAsk] = useState<VoiceInfo | "browser" | null>(null);
  const [now, setNow] = useState(0);
  const [vadPaused, setVadPaused] = useState(false);
  const [bars, setBars] = useState<number[]>(() => Array.from({ length: VAD_BAR_COUNT }, () => 0.16));
  const [interim, setInterim] = useState("");
  const [tidyOn, setTidyOn] = useState(() => readVoiceTidy(defaultTidy));
  const [serverSttUnavailable, setServerSttUnavailable] = useState(false);
  const active = useRef<Operation | null>(null);
  const [supported] = useState(() => canRecord());
  const [browserSupported] = useState(() => canBrowserRecognize());
  const latest = useRef({ insert, tidyOn });
  useLayoutEffect(() => { latest.current = { insert, tidyOn }; });
  const btn = useRef<HTMLButtonElement>(null);

  const end = (outcome: Line | null = null) => {
    const job = active.current;
    active.current = null;
    job?.dispose?.();
    job?.release();
    setAsk(null);
    setLine(outcome);
    setInterim("");
    setVadPaused(false);
    setPhase({ kind: "idle" });
  };
  const cancel = () => end();
  const begin = () => {
    const job: Operation = { release: claimMic(cancel) };
    active.current = job;
    setAsk(null);
    setLine(null);
    setPhase({ kind: "opening" });
    return job;
  };
  const current = (job: Operation) => active.current === job && document.visibilityState !== "hidden" && btn.current?.isConnected;

  const connected = s.conn === "open";
  useLayoutEffect(() => {
    setServerSttUnavailable(false);
    const gone = () => cancel();
    const away = () => {
      if (document.visibilityState === "hidden") gone();
    };
    document.addEventListener("visibilitychange", away);
    window.addEventListener("pagehide", gone);
    window.addEventListener("omher-relay-down", gone);
    return () => {
      document.removeEventListener("visibilitychange", away);
      window.removeEventListener("pagehide", gone);
      window.removeEventListener("omher-relay-down", gone);
      gone();
    };
  }, [target, mode, bot?.name, bot?.host?.peer, bot?.host?.host, allowBrowserFallback, offline, connected]);

  if (!bot && !allowBrowserFallback) {
    return { button: null, line: null, recording: false, busy: false, stop: () => {}, cancel };
  }
  const canUseBrowser = allowBrowserFallback && browserSupported;
  const botOff: Key | null = bot ? (bot.host ? "voice.offPeer" : remote ? "voice.offRemote" : !supported ? "voice.noApi" : !connected ? "voice.errBridge" : null) : null;
  const off: Key | null = canUseBrowser ? null : bot ? botOff : "voice.noApi";
  const useBrowserDirectly = !bot || botOff !== null || serverSttUnavailable;
  const startClock = (job: Operation, mode: "server" | "browser") => {
    const started = Date.now();
    const limit = setTimeout(() => {
      if (!current(job)) return;
      job.stop?.("time");
    }, RECORD_MAX_MS);
    const tick = setInterval(() => setNow(Date.now()), 500);
    setNow(started);
    setPhase({ kind: "recording", started, mode });
    return () => {
      clearTimeout(limit);
      clearInterval(tick);
    };
  };

  const openBrowser = (confirmed = false) => {
    if (!confirmed && browserVoiceChoice("mic") !== "allow") {
      end();
      setAsk("browser");
      return;
    }
    const job = begin();
    let limit: Limit = null;
    const session = startBrowserRecognition({
      lang: lang(),
      onInterim: (text) => {
        if (current(job)) setInterim(text);
      },
      onDone: (finalText) => {
        if (!current(job)) return;
        const { tidyOn, insert } = latest.current;
        const text = tidyOn ? tidyTranscript(finalText) : finalText.trim();
        if (!text) return end({ kind: "silent", limit });
        insert(text);
        end({ kind: "done", provider: "browser", limit, tidied: tidyOn && text !== finalText.trim() });
      },
      onError: (code) => {
        if (!current(job)) return;
        const denied = code === "not-allowed" || code === "service-not-allowed";
        if (denied) return end({ kind: "fail", ...micFailure({ name: "NotAllowedError" }) });
        end({ kind: "fail", head: "voice.stopFailed" });
      },
    });
    if (!current(job)) return session?.cancel();
    if (!session) return end({ kind: "fail", head: "voice.noApi" });
    const closeClock = startClock(job, "browser");
    job.dispose = () => {
      closeClock();
      session.cancel();
    };
    job.stop = reason => {
      limit = reason;
      closeClock();
      job.stop = undefined;
      setPhase({ kind: "transcribing" });
      session.stop();
    };
  };

  const requestBrowser = () => {
    setServerSttUnavailable(true);
    openBrowser();
  };
  const fallback = (e: unknown) =>
    canUseBrowser && typeof e === "object" && e && "code" in e && isVoiceFallbackCode(String(e.code));

  const open = async () => {
    if (!bot) return;
    const job = begin();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      if (current(job)) end({ kind: "fail", ...micFailure(e) });
      return;
    }
    if (!current(job)) return stream.getTracks().forEach((tr) => tr.stop());
    const type = pickMime((x) => MediaRecorder.isTypeSupported(x));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    } catch (e) {
      stream.getTracks().forEach((tr) => tr.stop());
      return end({ kind: "fail", ...micFailure(e) });
    }
    let limit: Limit = null;
    let bytes = 0;
    const chunks: Blob[] = [];
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let closeClock: (() => void) | undefined;
    let released = false;
    const vad = startStreamVad(stream, {
      onPause: () => {
        if (recorder.state !== "recording" || !recorder.pause || !recorder.resume) return;
        try {
          recorder.pause();
          setVadPaused(true);
        } catch {
          // A recorder without pause support continues capturing.
        }
      },
      onResume: () => {
        if (recorder.state !== "paused") return;
        try {
          recorder.resume();
          setVadPaused(false);
        } catch {
          end({ kind: "fail", head: "voice.stopFailed" });
        }
      },
      onLevels: setBars,
    });
    const releaseCapture = () => {
      if (released) return;
      released = true;
      closeClock?.();
      vad.stop();
      stream.getTracks().forEach((tr) => tr.stop());
    };
    const dispose = () => {
      clearTimeout(stopTimer);
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // A recorder can already be stopping after an error.
        }
      }
      releaseCapture();
      chunks.length = 0;
    };
    job.dispose = dispose;
    job.stop = reason => {
      if (!current(job)) return;
      job.stop = undefined;
      limit = reason;
      setPhase({ kind: "transcribing" });
      stopTimer = setTimeout(() => {
        if (current(job)) end({ kind: "fail", head: "voice.stopFailed" });
      }, STOP_GRACE_MS);
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        end({ kind: "fail", head: "voice.stopFailed" });
      } finally {
        releaseCapture();
      }
    };
    recorder.ondataavailable = (ev) => {
      if (!current(job) || !ev.data.size) return;
      bytes += ev.data.size;
      if (bytes > RECORD_MAX_BYTES) return end({ kind: "fail", head: "voice.tooLarge" });
      chunks.push(ev.data);
      if (bytes === RECORD_MAX_BYTES) job.stop?.("size");
    };
    recorder.onstop = async () => {
      if (!current(job)) return;
      if (job.stop) return end({ kind: "fail", head: "voice.stopFailed" });
      const blob = new Blob(chunks, { type: recorder.mimeType || type || "audio/webm" });
      dispose();
      job.dispose = job.stop = undefined;
      if (!blob.size) return end({ kind: "silent", limit });
      setPhase({ kind: "transcribing" });
      try {
        const data = await blobBase64(blob);
        if (!current(job)) return;
        const out = await s.voiceTranscribe(bot.name, data, blob.type, {
          ...(promptHint ? { prompt_hint: promptHint } : {}),
          ...(latest.current.tidyOn ? { tidy: true } : {}),
        });
        if (!current(job)) return;
        if (!out.transcript.trim()) return end({ kind: "silent", limit });
        latest.current.insert(out.transcript);
        end({ kind: "done", provider: out.provider, limit, tidied: Boolean(out.tidied) });
      } catch (e) {
        if (!current(job)) return;
        const retryInBrowser = fallback(e);
        if (retryInBrowser) setServerSttUnavailable(true);
        end({ kind: "fail", ...voiceFailure(e), hint: retryInBrowser ? "voice.browserRetry" : undefined });
      }
    };
    recorder.onerror = ev => {
      if (current(job)) end({ kind: "fail", ...micFailure("error" in ev ? ev.error : undefined) });
    };
    try {
      recorder.start(1000);
    } catch (e) {
      return end({ kind: "fail", ...micFailure(e) });
    }
    if (current(job) && !released) closeClock = startClock(job, "server");
  };

  const stop = () => active.current?.stop?.(null);
  const press = async () => {
    if (active.current) return active.current.stop ? stop() : cancel();
    if (ask) return cancel();
    if (document.visibilityState === "hidden") return;
    if (off) {
      const hint = allowBrowserFallback ? "voice.noBrowserMic" : off === "voice.noApi" && osOf() === "linux" ? "voice.noApiLinux" : undefined;
      return setLine({ kind: "fail", head: off, hint });
    }
    if (offline) return setLine({ kind: "fail", head: "voice.errOffline" });
    setLine(null);
    if (useBrowserDirectly) return openBrowser();
    if (!bot) return;
    const approved = voiceAllowed("mic", bot.name);
    if (approved && !allowBrowserFallback) return void open();
    const job = begin();
    try {
      const info = await voiceInfoOnce(bot.name, s.voiceInfo);
      if (!current(job)) return;
      end();
      if (info.supported && info.stt.enabled) {
        if (approved) return open();
        return setAsk(info);
      }
      if (canUseBrowser) return requestBrowser();
      setLine({
        kind: "fail",
        head: info.supported ? "voice.errDisabled" : "voice.errUnsupported",
        said: info.line,
        hint: allowBrowserFallback ? "voice.noBrowserMic" : undefined,
      });
    } catch (e) {
      if (!current(job)) return;
      end();
      if (fallback(e)) return requestBrowser();
      setLine({ kind: "fail", ...voiceFailure(e) });
    }
  };

  const toggleTidy = () => {
    setTidyOn((cur) => {
      const next = !cur;
      writeVoiceTidy(next);
      return next;
    });
  };

  const recording = phase.kind === "recording";
  const label = off
    ? t(off)
    : recording
      ? t("voice.stopRecording")
      : phase.kind === "transcribing"
        ? t("voice.cancelTranscribing")
        : phase.kind === "opening" || ask
          ? t("voice.cancel")
          : t("voice.record");
  const button = (
    <button
      ref={btn}
      type="button"
      className={`${compact ? "term-ime-mic" : "att-plus"} voice-mic${recording ? " on" : ""}`}
      aria-label={label}
      title={label}
      aria-pressed={recording}
      aria-disabled={phase.kind === "idle" && (off || offline) ? true : undefined}
      onPointerDown={compact ? (e) => e.preventDefault() : undefined}
      onMouseDown={compact ? (e) => e.preventDefault() : undefined}
      onClick={press}
      data-testid={compact ? "term-ime-mic" : "mic"}
      data-state={off ? "off" : phase.kind}
    >
      {recording ? <SquareIcon /> : <MicIcon />}
    </button>
  );
  const cancelBtn = (
    <button type="button" className="voice-link" onClick={cancel} data-testid="mic-cancel">
      {t("voice.cancel")}
    </button>
  );
  const limitNote = (limit: Limit) => limit && (
    <span className="voice-by">{limit === "size" ? t("voice.sizeLimit") : t("voice.limit", { max: clock(RECORD_MAX_MS) })}</span>
  );
  const dismiss = () => {
    cancel();
    requestAnimationFrame(() => btn.current?.focus());
  };
  const confirm = () => {
    if (offline || active.current || document.visibilityState === "hidden") return;
    if (ask === "browser") openBrowser(true);
    else if (bot && !botOff) {
      allowVoice("mic", bot.name);
      void open();
    }
    const job = active.current;
    requestAnimationFrame(() => { if (job && current(job)) focusBox(); });
  };
  const shown: ReactNode = ask === "browser" ? (
    <BrowserVoiceNotice use="mic" onContinue={confirm} onCancel={dismiss} />
  ) : ask && bot ? (
    <VoiceNotice
      testId="mic-notice"
      title={t("voice.micTitle")}
      body={t("voice.micBody", { bot: bot.display_name })}
      where={t(STT_WHERE[ask.stt.where], { provider: ask.stt.provider })}
      onContinue={confirm}
      onCancel={dismiss}
    />
  ) : phase.kind === "opening" ? (
    <div className="voice-line" role="status" data-testid="mic-opening">
      {t("voice.opening")} {cancelBtn}
    </div>
  ) : phase.kind === "recording" ? (
    <div className={`voice-line rec${vadPaused ? " paused" : ""}`} data-testid="mic-recording" data-mode={phase.mode}>
      <span className="voice-dot" aria-hidden="true" />
      <span className="voice-wave" aria-hidden="true" data-testid="mic-waveform">
        {bars.map((v, i) => (
          <span key={i} className="voice-bar" style={{ transform: `scaleY(${v.toFixed(2)})` }} />
        ))}
      </span>
      {/* the live region holds the words only: the clock changes every second and is not read out each time */}
      <span role="status" data-testid="mic-recording-status">
        {vadPaused ? t("voice.pausedSilence") : phase.mode === "browser" ? t("voice.browserListening") : t("voice.recording")}
      </span>
      <span className="voice-time" aria-hidden="true" data-testid="mic-elapsed">
        {clock(Math.max(0, now - phase.started))}
      </span>
      <span className="voice-by" aria-hidden="true">
        / {clock(RECORD_MAX_MS)}
      </span>
      <button
        type="button"
        className={`voice-tidy-chip${tidyOn ? " on" : ""}`}
        aria-pressed={tidyOn}
        onClick={toggleTidy}
        data-testid="mic-tidy-toggle"
      >
        {t("voice.tidyToggle")}
      </button>
      {interim && (
        <span className="voice-interim" data-testid="mic-interim">
          {interim}
        </span>
      )}
      <span className="voice-by">{t("voice.stopHint")}</span>
      {cancelBtn}
    </div>
  ) : phase.kind === "transcribing" ? (
    <div className="voice-line" role="status" data-testid="mic-transcribing">
      {t("voice.transcribing")} {cancelBtn}
    </div>
  ) : line?.kind === "done" ? (
    <div className="voice-line quiet" role="status" data-testid="mic-done">
      {line.provider === "browser"
        ? t("voice.transcribedBrowser")
        : line.provider
          ? t("voice.transcribedBy", { provider: line.provider })
          : t("voice.transcribed")}
      {line.tidied && <span className="voice-by">{t("voice.tidiedBadge")}</span>}
      {limitNote(line.limit)}
    </div>
  ) : line?.kind === "silent" ? (
    <div className="voice-line" role="status" data-testid="mic-silent">
      {t("voice.noSpeech")}
      {limitNote(line.limit)}
    </div>
  ) : line?.kind === "fail" ? (
    <div className="voice-line err" role="alert" data-testid="mic-error">
      <b>{t(line.head)}</b>
      {line.said && <span className="voice-said">{line.said}</span>}
      {line.hint && <span className="voice-said">{t(line.hint)}</span>}
    </div>
  ) : null;
  return { button, line: shown, recording, busy: phase.kind !== "idle", stop, cancel };
}
