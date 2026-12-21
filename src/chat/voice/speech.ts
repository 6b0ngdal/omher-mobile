// Read aloud (BOUNDARY rule 54): an answer's parts, spoken by the bot's own Hermes, played in this window one after
// another, one answer at a time. Starting another, Stop, a chat switch or an unmount ends what plays and asks for no
// later part; a part already asked for ahead is still made by Hermes and dropped when it arrives. The audio lives in
// an object URL only while its part plays.
import { useSyncExternalStore } from "react";
import type { VoiceInfo, VoiceSpeech } from "../../lib/protocol";

/** Hermes' own Desktop gives up on audio that neither plays nor fails for this long (voice-playback.ts). */
const STALL_MS = 15_000;

type Playing = { stop(): void };
let current: Playing | null = null;

/** End whatever answer is being read (no-op when none). */
export function stopSpeech(): void {
  const p = current;
  current = null;
  p?.stop();
}

/** Register an external playback session (such as browser speechSynthesis) into the single active slot so starting
 *  another answer or opening the microphone stops it cleanly. Returns an unregister callback. */
export function registerSpeechStopper(stop: () => void, owner?: AbortSignal): () => void {
  if (owner) {
    if (owner.aborted) stop();
    else owner.addEventListener("abort", stop, { once: true });
    return () => owner.removeEventListener("abort", stop);
  }
  stopSpeech();
  const me: Playing = {
    stop() {
      release();
      stop();
    },
  };
  const hidden = () => {
    if (document.visibilityState === "hidden") me.stop();
  };
  const release = () => {
    if (current === me) current = null;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", hidden);
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", me.stop);
      window.removeEventListener("omher-relay-down", me.stop);
    }
  };
  current = me;
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", hidden);
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", me.stop);
    window.addEventListener("omher-relay-down", me.stop);
  }
  return release;
}

/** The part that plays now, for anything in the page that moves with the voice (oh-my-her's mouth): the element, for
 *  its clock, and the bytes it plays; null when the part ends. One listener, in this page only: nothing is sent. */
export type SpeechTap = (playing: { audio: HTMLAudioElement; bytes: Blob } | null) => void;
let tap: SpeechTap | null = null;
export function setSpeechTap(fn: SpeechTap | null): void {
  tap = fn;
}
const tell = (playing: Parameters<SpeechTap>[0]) => {
  try {
    tap?.(playing);
  } catch {
    // a listener's fault never stops the voice
  }
};

function base64Blob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** Play one part to its end; resolves early when `stopped` turns true (the element is paused and let go). */
function playPart(r: VoiceSpeech, live: { stopped: boolean; halt?: () => void }): Promise<void> {
  const bytes = base64Blob(r.data_base64 ?? "", r.mime ?? "audio/mpeg");
  const url = URL.createObjectURL(bytes);
  let audio: HTMLAudioElement;
  try {
    audio = new Audio(url);
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  tell({ audio, bytes });
  return new Promise<void>((resolve, reject) => {
    let stall: ReturnType<typeof setTimeout> | null = null;
    const done = (err?: Error) => {
      if (live.halt !== halt) return;
      if (stall) clearTimeout(stall);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onError);
      audio.removeEventListener("timeupdate", arm);
      live.halt = undefined;
      tell(null);
      audio.pause();
      audio.removeAttribute("src");
      URL.revokeObjectURL(url);
      if (err) reject(err);
      else resolve();
    };
    const arm = () => {
      if (stall) clearTimeout(stall);
      stall = setTimeout(() => done(new Error("playback stalled")), STALL_MS);
    };
    const onEnded = () => done();
    const onError = () => done(new Error("playback failed"));
    const halt = () => done();
    live.halt = halt;
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onError);
    audio.addEventListener("timeupdate", arm);
    arm();
    try {
      audio.play().catch(onError);
    } catch {
      onError();
    }
  });
}

export type SpeechState = { kind: "loading" } | { kind: "playing"; part: number; parts: number; cut: boolean; textMax: number; provider: string };

/** Read `text` aloud through `speak` (the bridge's `voice.speak` for one bot), part after part, fetching the next
 *  while one plays. Any answer already being read stops first. Resolves when the last part ends or it is stopped;
 *  rejects with the bridge's refusal or a playback failure. */
export function readAloud(
  text: string,
  speak: (text: string, part: number) => Promise<VoiceSpeech>,
  onState: (s: SpeechState) => void,
  owner?: AbortSignal,
): { stop(): void; done: Promise<void> } {
  const live: { stopped: boolean; halt?: () => void } = { stopped: false };
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  const stop = () => {
    if (live.stopped) return;
    live.stopped = true;
    live.halt?.();
    finish();
  };
  const release = registerSpeechStopper(stop, owner);
  const ask = (part: number) => {
    const p = speak(text, part);
    p.catch(() => undefined); // a part fetched ahead and then not wanted (Stop) fails quietly
    return p;
  };
  const play = async () => {
    if (live.stopped) return;
    onState({ kind: "loading" });
    let next = ask(0);
    for (let part = 0; ; part += 1) {
      const r = await Promise.race([next, stopped]);
      if (!r || live.stopped) return;
      if (part + 1 < r.parts) next = ask(part + 1);
      if (!r.empty && r.data_base64) {
        onState({ kind: "playing", part, parts: r.parts, cut: r.cut, textMax: r.text_max, provider: r.provider ?? "" });
        await playPart(r, live);
      }
      if (live.stopped || part + 1 >= r.parts) return;
    }
  };
  const done = play().catch((e: unknown) => {
    if (!live.stopped) throw e;
  }).finally(release);
  return { stop, done };
}

let micOwner: (() => void) | null = null;
const micSubs = new Set<() => void>();
export const micBusy = () => micOwner !== null;

export function claimMic(cancel: () => void): () => void {
  micOwner?.();
  stopSpeech();
  micOwner = cancel;
  for (const f of micSubs) f();
  return () => {
    if (micOwner !== cancel) return;
    micOwner = null;
    for (const f of micSubs) f();
  };
}

function subscribeMic(f: () => void) {
  micSubs.add(f);
  return () => { micSubs.delete(f); };
}

export function useMicBusy(): boolean {
  return useSyncExternalStore(subscribeMic, micBusy, micBusy);
}

/** `voice.info` per bot, asked once per window (a failed ask is asked again next time). */
const infos = new Map<string, Promise<VoiceInfo>>();
export function voiceInfoOnce(bot: string, ask: (bot: string) => Promise<VoiceInfo>): Promise<VoiceInfo> {
  let p = infos.get(bot);
  if (!p) {
    p = ask(bot);
    infos.set(bot, p);
    p.catch(() => infos.delete(bot));
  }
  return p;
}
