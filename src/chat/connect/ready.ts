// Whether a bot can answer: Hermes' own readiness probe (`bots.ready` -> the bot's `setup.runtime_check`), asked once
// per bot and kept until a chat error, or (for a bot that could not answer) until the window comes back to the front.
// A bot that can answer shows nothing; one that cannot shows the chat's connect block (ConnectBlock.tsx).
//
// After the person picks a sign-in in the block (a system terminal runs `hermes auth add <id>`), the bot is asked
// again every 3 s for up to 10 min, and at once when the window comes back to the front. `hermes auth add` stores the
// login only: it writes no model, and it does not always make the provider the active one either, so the bot's own
// check can still say no. Then the strict check for that provider (`bots.ready {provider}`) tells whether the
// sign-in itself landed; when it did, the main chat gets that provider and its first model from the bot's own
// `models.options` list that is not an Opus or Fable tier (Hermes' own cost-safe pick), through `chat.set_model`, the
// same path as the model menu. Nothing here writes config.
import { useSyncExternalStore } from "react";
import type { BotReady, ModelOptions } from "../../lib/protocol";
import { getStore } from "../../state/store";

/** The providers whose own sign-in the block opens (src-tauri hermes_auth.rs SIGN_IN). */
export const SIGN_IN = ["openai-codex", "nous"] as const;
export type SignIn = (typeof SIGN_IN)[number];
export const isSignIn = (p: string): p is SignIn => (SIGN_IN as readonly string[]).includes(p);

export const POLL_MS = 3_000;
export const WAIT_MS = 10 * 60_000;

/** checking: asked, no answer yet (nothing shows). ready: the bot can answer. not: it cannot (the block shows). */
export type ReadyStatus = "checking" | "ready" | "not";

export interface BotReadyState {
  status: ReadyStatus;
  /** Hermes' own sentence when it cannot answer. */
  error: string;
  /** The sign-in the person opened, while the block waits for it. */
  waiting: SignIn | null;
  /** Ask again the next time the bot's chat is on screen. */
  stale: boolean;
}

const NONE: BotReadyState = { status: "checking", error: "", waiting: null, stale: true };

/** Hermes' rule for a model chosen without asking: the first one that is not an Anthropic Opus or Fable tier, else
 *  the first (hermes_cli/models.py `pick_silent_default_model`). */
export function pickModel(models: readonly string[]): string {
  const base = (m: string) => m.toLowerCase().split("/").pop() ?? "";
  return models.find((m) => !/^claude-(opus|fable)-/.test(base(m))) ?? models[0] ?? "";
}

export interface ReadyDeps {
  ask(bot: string, provider?: SignIn): Promise<BotReady>;
  /** The bot's models list (the store's copy, read again when `fresh`). */
  models(bot: string, fresh?: boolean): Promise<ModelOptions | undefined>;
  setModel(bot: string, provider: SignIn, model: string): Promise<void>;
  /** The provider the bot's main chat runs on now ("" when not known). */
  chatProvider(bot: string): string;
  now(): number;
  every(fn: () => void, ms: number): () => void;
}

type Attempt =
  | { provider: null }
  | { provider: SignIn; stop: () => void; since: number; busy: boolean };

export function createReady(deps: ReadyDeps) {
  let states: Record<string, BotReadyState> = {};
  const attempts = new Map<string, Attempt>();
  const fns = new Set<() => void>();
  const set = (bot: string, p: Partial<BotReadyState>) => {
    states = { ...states, [bot]: { ...(states[bot] ?? NONE), ...p } };
    for (const f of [...fns]) f();
  };

  const clear = (bot: string) => {
    const attempt = attempts.get(bot);
    if (attempt?.provider) attempt.stop();
    attempts.delete(bot);
  };

  const stop = (bot: string) => {
    clear(bot);
    if (states[bot]?.waiting) set(bot, { waiting: null });
  };

  // Even a retry of the same provider supersedes the last attempt. Check after each asynchronous
  // read, before changing either the chat model or the visible state.
  const current = (bot: string, attempt: Attempt) => {
    if (attempts.get(bot) !== attempt) return false;
    if (attempt.provider && deps.now() - attempt.since >= WAIT_MS) {
      stop(bot);
      return false;
    }
    return true;
  };

  /** The main chat on `provider` with a model that provider lists, through the model menu's own path. */
  const ensureModel = async (bot: string, provider: SignIn, attempt: Attempt) => {
    let opts = await deps.models(bot);
    if (!current(bot, attempt)) return;
    if (!opts?.providers.some((p) => p.slug === provider)) opts = await deps.models(bot, true);
    const list = opts?.providers.find((p) => p.slug === provider)?.models ?? [];
    if (opts?.current.provider === provider && list.includes(opts.current.model)) return;
    const model = pickModel(list);
    if (model && current(bot, attempt)) await deps.setModel(bot, provider, model);
  };

  const verdict = async (bot: string, attempt: Attempt) => {
    const want = attempt.provider;
    const r = await deps.ask(bot);
    if (!current(bot, attempt)) return;
    if (r.unknown) return { ok: true, error: "" };
    if (r.ok) {
      if (want && r.provider === want) await ensureModel(bot, want, attempt);
      return { ok: true, error: "" };
    }
    // The bot's own check says no. A finished sign-in (or the chat already on a signed-in provider) still answers
    // when the strict check for that provider passes and the chat runs on it.
    const chat = deps.chatProvider(bot);
    const signed = want ?? (isSignIn(chat) ? chat : null);
    if (!signed) return { ok: false, error: r.error };
    const strict = await deps.ask(bot, signed);
    if (!current(bot, attempt)) return;
    if (!strict.ok || strict.unknown) return { ok: false, error: r.error };
    await ensureModel(bot, signed, attempt);
    return { ok: true, error: "" };
  };

  /** Ask about `bot` when nothing fresh is known (one `bots.ready` per selection; a ready answer is kept). */
  const ensure = async (bot: string) => {
    const cur = states[bot];
    if ((cur && !cur.stale) || attempts.has(bot)) return;
    const attempt = { provider: null };
    attempts.set(bot, attempt);
    set(bot, { stale: false, status: cur?.status === "not" ? "not" : "checking" });
    try {
      const v = await verdict(bot, attempt);
      if (v && current(bot, attempt)) set(bot, { status: v.ok ? "ready" : "not", error: v.error });
    } catch {
      // No verdict. Wait for focus or reconnect before retrying. Setting stale here would
      // immediately re-run ConnectBlock's effect on a bridge that keeps rejecting the probe.
    } finally {
      if (attempts.get(bot) === attempt) attempts.delete(bot);
    }
  };

  const tick = async (bot: string) => {
    const poll = attempts.get(bot);
    if (!poll?.provider || !current(bot, poll) || poll.busy) return;
    poll.busy = true;
    try {
      const v = await verdict(bot, poll);
      if (v?.ok && current(bot, poll)) markReady(bot);
    } catch {
      /* asked again on the next tick */
    } finally {
      poll.busy = false;
    }
  };

  /** The person opened `provider`'s sign-in for `bot`: wait for it. */
  const waitFor = (bot: string, provider: SignIn) => {
    clear(bot);
    const poll = { provider, since: deps.now(), busy: false, stop: deps.every(() => void tick(bot), POLL_MS) };
    attempts.set(bot, poll);
    set(bot, { waiting: provider, status: "not", stale: false });
    return () => {
      if (!current(bot, poll)) return false;
      stop(bot);
      return true;
    };
  };

  const markReady = (bot: string) => {
    clear(bot);
    set(bot, { status: "ready", error: "", waiting: null, stale: false });
  };

  /** A chat error: ask again the next time the chat is on screen. */
  const invalidate = (bot: string) => {
    if (!states[bot] || states[bot].stale || attempts.get(bot)?.provider) return;
    clear(bot);
    set(bot, { stale: true });
  };

  /** The window came back to the front: a waiting sign-in is asked at once; a bot that could not answer is asked
   *  again when its chat shows. A bot that answers is not asked (its answer holds until a chat error). */
  const focused = () => {
    for (const [bot, s] of Object.entries(states)) {
      if (s.waiting) void tick(bot);
      else if (s.status !== "ready" && !attempts.has(bot)) invalidate(bot);
    }
  };

  return {
    get: (bot: string): BotReadyState => states[bot] ?? NONE,
    subscribe(f: () => void) {
      fns.add(f);
      return () => {
        fns.delete(f);
      };
    },
    getStates: () => states,
    ensure,
    waitFor,
    markReady,
    invalidate,
    focused,
    stop,
  };
}

export type Ready = ReturnType<typeof createReady>;

let single: Ready | null = null;
export function getReady(): Ready {
  if (!single) {
    const store = getStore();
    const r = createReady({
      ask: (bot, provider) => store.actions.botReady(bot, provider),
      async models(bot, fresh) {
        if (fresh || !store.getState().models[bot]) await store.actions.loadModels(bot);
        return store.getState().models[bot];
      },
      setModel: (bot, provider, model) => store.actions.setModel({ provider, model }, bot),
      chatProvider: (bot) => store.getState().chats[bot]?.provider ?? "",
      now: () => Date.now(),
      every(fn, ms) {
        const h = setInterval(fn, ms);
        return () => clearInterval(h);
      },
    });
    if (typeof window !== "undefined") window.addEventListener("focus", () => r.focused());
    // a turn that ended in an error may mean the bot lost its account; a completed main-chat answer proves it can answer
    store.actions.onBridgeEvent((ev) => {
      if (ev.event === "turn.end" && !ev.session) {
        if (ev.outcome === "error") r.invalidate(ev.bot);
        else if (ev.outcome === "done") r.markReady(ev.bot);
      }
    });
    single = r;
  }
  return single;
}

export function useBotReady(bot: string): BotReadyState {
  const r = getReady();
  const get = () => r.get(bot);
  return useSyncExternalStore(r.subscribe, get, get);
}
