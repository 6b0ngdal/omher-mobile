// Read aloud (BOUNDARY rules 54 and 99). One answer owns the provider lookup, permission prompt, and playback,
// including any browser fallback. Changing answers or opening a microphone cancels all of them.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Bot, VoiceInfo } from "../../lib/protocol";
import { getStore } from "../../state/store";
import { useServerMode } from "../../app/remote";
import { lang, t, type Key } from "../../i18n";
import { micBusy, readAloud, registerSpeechStopper, useMicBusy, voiceInfoOnce, type SpeechState } from "./speech";
import { allowVoice, browserVoiceChoice, TTS_WHERE, voiceAllowed, voiceFailure } from "./voice";
import { canBrowserSpeak, isVoiceFallbackCode, readAloudBrowser } from "./browserVoice";
import { BrowserVoiceNotice, VoiceNotice } from "./VoiceNotice";
import "./voice.css";

const SpeakIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
    <path d="M15.5 9a4 4 0 0 1 0 6" />
    <path d="M18 6.5a7.5 7.5 0 0 1 0 11" />
  </svg>
);
/** The Stop square of read aloud and of the composer's microphone. */
export const SquareIcon = () => (
  <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor" />
  </svg>
);

type Fail = { head: Key; said: string };

/** The read-aloud control of one answer: its button (for inside the bubble, beside copy) and its line (under it).
 *  Supports local Hermes server TTS and opt-in browser `speechSynthesis` fallback when `allowBrowserFallback` is set. */
export function useReadAloud(
  bot: Bot | undefined,
  text: string,
  opts?: { allowBrowserFallback?: boolean },
): { button: ReactNode; note: ReactNode } {
  // the actions only, read on a press: a bubble does not subscribe to the store (it stays memoized while tokens stream)
  const s = getStore().actions;
  const mode = useServerMode();
  const remote = mode.mode === "remote";
  const allowBrowserFallback = Boolean(opts?.allowBrowserFallback);
  const [play, setPlay] = useState<SpeechState | null>(null);
  const [ask, setAsk] = useState<VoiceInfo | "browser" | null>(null);
  const [fail, setFail] = useState<Fail | null>(null);
  const run = useRef<AbortController | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const recording = useMicBusy();
  useLayoutEffect(() => {
    setFail(null);
    return () => run.current?.abort();
  }, [text, bot?.name, bot?.host?.peer, bot?.host?.host, mode, allowBrowserFallback]);
  const browserOk = allowBrowserFallback && canBrowserSpeak();
  if (!bot && !browserOk) return { button: null, note: null };
  const botOff: Key | null = bot ? (bot.host ? "voice.offPeer" : remote ? "voice.offRemote" : null) : null;
  const off: Key | null = recording ? "voice.offRecording" : browserOk ? null : botOff;
  const back = () => requestAnimationFrame(() => btn.current?.focus());
  const canPlay = (owner: AbortSignal) =>
    !owner.aborted && !micBusy() && document.visibilityState !== "hidden" && btn.current?.isConnected;

  const start = async (owner: AbortSignal, browser: boolean, confirmed = false) => {
    if (!canPlay(owner)) return;
    if (browser && !confirmed && browserVoiceChoice("read") !== "allow") {
      setPlay(null);
      setAsk("browser");
      return;
    }
    setAsk(null);
    let played = false;
    const onState = (state: SpeechState) => {
      if (state.kind === "playing") played = true;
      if (!owner.aborted) setPlay(state);
    };
    try {
      const session = browser || !bot
        ? readAloudBrowser(text, { lang: lang(), onState, owner })
        : readAloud(text, (words, part) => s.voiceSpeak(bot.name, words, part), onState, owner);
      await session.done;
    } catch (e) {
      if (!canPlay(owner)) return;
      const bridge = typeof e === "object" && e !== null && "code" in e;
      if (!browser && !played && browserOk && bridge && isVoiceFallbackCode(String(e.code))) {
        return void start(owner, true);
      }
      setFail(bridge ? voiceFailure(e) : { head: "voice.errPlayback", said: "" });
    }
    if (!owner.aborted) run.current?.abort();
  };

  const press = async () => {
    if (run.current) return run.current.abort();
    if (off) return setFail({ head: off, said: "" });
    if (micBusy() || document.visibilityState === "hidden") return;
    setFail(null);
    const request = new AbortController();
    const owner = request.signal;
    const release = registerSpeechStopper(() => request.abort());
    run.current = request;
    owner.addEventListener("abort", () => {
      release();
      run.current = null;
      setPlay(null);
      setAsk(null);
    }, { once: true });
    if (!bot || botOff) return start(owner, true);
    if (voiceAllowed("read", bot.name)) return start(owner, false);
    setPlay({ kind: "loading" });
    try {
      const info = await voiceInfoOnce(bot.name, s.voiceInfo);
      if (!canPlay(owner)) return;
      setPlay(null);
      if (info.supported) return setAsk(info);
      if (browserOk) return start(owner, true);
      setFail({ head: "voice.errUnsupported", said: info.line });
    } catch (e) {
      if (!canPlay(owner)) return;
      if (browserOk && typeof e === "object" && e && "code" in e && isVoiceFallbackCode(String(e.code))) {
        return start(owner, true);
      }
      setFail(voiceFailure(e));
    }
    request.abort();
  };
  const busy = !!play;
  const label = off ? t(off) : busy ? t("voice.stopReading") : t("voice.readAloud");
  const button = (
    <button
      ref={btn}
      type="button"
      className={`copy-btn msg-speak${busy ? " on" : ""}`}
      aria-label={label}
      title={label}
      aria-pressed={busy}
      aria-disabled={off ? true : undefined}
      onClick={(e) => {
        e.stopPropagation();
        void press();
      }}
      data-testid="read-aloud"
      data-state={play?.kind ?? (off ? "off" : "idle")}
    >
      {busy ? <SquareIcon /> : <SpeakIcon />}
    </button>
  );
  const dismiss = () => {
    run.current?.abort();
    back();
  };
  const confirm = () => {
    const owner = run.current?.signal;
    if (!owner || !canPlay(owner)) return;
    if (ask !== "browser" && bot) allowVoice("read", bot.name);
    void start(owner, ask === "browser", true);
    back();
  };
  const note = ask === "browser" ? (
    <BrowserVoiceNotice use="read" onContinue={confirm} onCancel={dismiss} />
  ) : ask && bot ? (
    <VoiceNotice
      testId="read-notice"
      title={t("voice.readTitle")}
      body={t("voice.readBody", { bot: bot.display_name })}
      where={t(TTS_WHERE[ask.tts.where], { provider: ask.tts.provider })}
      onContinue={confirm}
      onCancel={dismiss}
    />
  ) : fail ? (
    <div className="voice-line err" role="alert" data-testid="read-error">
      <b>{t(fail.head)}</b>
      {fail.said && <span className="voice-said">{fail.said}</span>}
    </div>
  ) : play ? (
    <div className="voice-line" role="status" data-testid="read-status">
      {play.kind === "loading"
        ? t("voice.preparing")
        : play.parts > 1
          ? t("voice.playingPart", { part: play.part + 1, parts: play.parts })
          : t("voice.playing")}
      {play.kind === "playing" && play.provider && (
        <span className="voice-by">
          {play.provider === "browser" ? t("voice.readByBrowser") : t("voice.readBy", { provider: play.provider })}
        </span>
      )}
      {play.kind === "playing" && play.cut && <span className="voice-by">{t("voice.cut", { n: play.textMax.toLocaleString() })}</span>}
    </div>
  ) : null;
  return { button, note };
}
