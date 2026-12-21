// Restart, only on the person's press: Hermes' own `hermes gateway restart` of the PROCESS that serves the bot (the
// bridge's `bots.restart`, BOUNDARY rule 29): the host gateway for a bot it serves, the bot's own gateway for a
// standalone one. Every place that offers it (the bot row's menu, the Plugins sheet when only a restart loads a
// plugin, an offline bot's chat, the omh load line) goes through `press` here:
//   idle -> every bot on that gateway reads "restarting" -> each back when the bridge says it is attached again
//   (`bot.restarted`); Hermes refused for live work -> under the pressed row, what it named in plain words with whose
//   it is, Cancel first, then "Restart anyway" (`--yes`); failed -> the last line Hermes printed, once, with "Try again".
// A busy bot is never cut silently: the first press never passes `--yes`. Nothing here restarts by itself.
import { useEffect, useSyncExternalStore } from "react";
import type { BridgeEvent, RestartResult, RestartScope, WorkUnit } from "../lib/protocol";
import { getStore } from "../state/store";
import { t } from "../i18n";

type Named = RestartScope["bots"][number];

export type RestartState =
  | { step: "idle" }
  | { step: "restarting" }
  | { step: "unknown" }
  | { step: "refused"; work: WorkUnit[]; bots: Named[] }
  | { step: "failed"; line: string };

export interface RestartDeps {
  restart(bot: string, interrupt: boolean): Promise<RestartResult>;
  scope(bot: string): Promise<RestartScope>;
  onEvent(fn: (ev: BridgeEvent) => void): () => void;
}

const IDLE: RestartState = { step: "idle" };
const NONE: Named[] = [];

type Scope = { gateway: string; all: Named[]; others: Named[] };

function sameScope(a: Scope, b: Scope) {
  return a.gateway === b.gateway && a.all.length === b.all.length &&
    a.all.every(row => b.all.some(next => next.name === row.name && next.display_name === row.display_name));
}

export function createRestarts(deps: RestartDeps) {
  const states = new Map<string, RestartState>();
  const scopes = new Map<string, Scope>();
  const reading = new Map<string, symbol>();
  const active = new Map<string, symbol>();
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  const fns = new Set<() => void>();
  const changed = () => {
    for (const f of [...fns]) f();
  };
  const get = (bot: string): RestartState => states.get(bot) ?? IDLE;
  const put = (bot: string, st: RestartState) => {
    clearTimeout(waiting.get(bot));
    waiting.delete(bot);
    active.delete(bot);
    if (st.step === "idle") states.delete(bot);
    else states.set(bot, st);
  };

  deps.onEvent((ev) => {
    // The bridge posts the accepted reply before its reattachment events. An earlier event might be
    // an unrelated recovery, even when the restart itself is about to be refused.
    if (ev.event !== "bot.restarted" || !waiting.has(ev.bot)) return;
    put(ev.bot, ev.ok ? IDLE : { step: "failed", line: "" });
    changed();
  });

  async function scope(bot: string, pressed: boolean) {
    const ticket = Symbol();
    reading.set(bot, ticket);
    const s = await deps.scope(bot).catch(() => null);
    if (reading.get(bot) !== ticket) return;
    reading.delete(bot);
    if (!s?.gateway) {
      if (pressed) put(bot, { step: "failed", line: t("rs.scopeFailed") });
      changed();
      return;
    }
    const all = s.bots.some(b => b.name === bot) ? s.bots : [{ name: bot, display_name: bot }, ...s.bots];
    const fresh = { gateway: s.gateway, all, others: all.filter(b => b.name !== bot) };
    const prev = scopes.get(bot);
    scopes.set(bot, fresh);
    if (pressed && prev && !sameScope(prev, fresh)) {
      put(bot, { step: "failed", line: t("rs.scopeChanged") });
      changed();
      return;
    }
    if (!pressed) changed();
    return fresh;
  }

  const run = async (bot: string, interrupt: boolean) => {
    const checking: RestartState = { step: "restarting" };
    put(bot, checking);
    changed();
    const sc = await scope(bot, true);
    if (!sc || get(bot) !== checking) return;
    if (sc.all.some(m => active.has(m.name))) {
      put(bot, IDLE);
      changed();
      return;
    }
    const action = Symbol();
    for (const m of sc.all) {
      reading.delete(m.name);
      put(m.name, { step: "restarting" });
      active.set(m.name, action);
    }
    changed();
    let result: RestartResult;
    try {
      result = await deps.restart(bot, interrupt);
    } catch (e) {
      if (active.get(bot) !== action) return;
      const err = e as { sent?: boolean; code?: string; message?: string } | null;
      const uncertain = err?.sent !== false && (err?.code === "disconnected" || err?.code === "timeout");
      for (const m of sc.all) put(m.name, uncertain ? { step: "unknown" } : IDLE);
      if (!uncertain) put(bot, { step: "failed", line: err?.message ?? String(e) });
      changed();
      return;
    }
    if (active.get(bot) !== action) return;
    if (result.outcome === "ok") {
      // The gateway retries attachment for 120s. A missing event cannot establish success or failure.
      const back = result.bots?.length ? new Set(result.bots) : null;
      for (const m of sc.all) {
        if (back && !back.has(m.name)) put(m.name, IDLE);
        else waiting.set(m.name, setTimeout(() => {
          put(m.name, { step: "unknown" });
          changed();
        }, 150_000));
      }
    } else {
      for (const m of sc.all) put(m.name, IDLE);
      if (result.outcome === "refused") put(bot, { step: "refused", work: result.work, bots: sc.all });
      else put(bot, { step: "failed", line: result.line });
    }
    changed();
  };

  return {
    get,
    /** The bots that share `bot`'s gateway (it excluded); [] until the bridge has answered `ensure`. */
    mates: (bot: string): Named[] => scopes.get(bot)?.others ?? NONE,
    ensure(bot: string) {
      if (!reading.has(bot) && get(bot).step === "idle") void scope(bot, false);
    },
    disconnected() {
      reading.clear();
      scopes.clear();
      for (const [bot, state] of states) {
        if (state.step === "refused") put(bot, IDLE);
        if (state.step === "restarting") put(bot, active.has(bot) ? { step: "unknown" } : IDLE);
      }
      changed();
    },
    subscribe(f: () => void) {
      fns.add(f);
      return () => {
        fns.delete(f);
      };
    },
    /** The press: restarts the gateway that serves `bot`, without `--yes`. No confirm: Hermes refuses while any bot
     *  on it is working, and the refusal is the confirm. */
    async press(bot: string) {
      if (get(bot).step === "restarting") return;
      await run(bot, false);
    },
    /** "Restart anyway", offered only after Hermes refused for live work. */
    anyway: (bot: string) => (get(bot).step === "refused" ? run(bot, true) : Promise.resolve()),
    /** Cancel, or Close after a failure: back to normal. */
    dismiss(bot: string) {
      if (get(bot).step === "restarting") return;
      put(bot, IDLE);
      changed();
    },
  };
}

export type Restarts = ReturnType<typeof createRestarts>;

let single: Restarts | null = null;
export function getRestarts(): Restarts {
  if (!single) {
    const store = getStore();
    single = createRestarts({
      restart: (bot, interrupt) => store.actions.restartBot(bot, interrupt),
      scope: (bot) => store.actions.restartScope(bot),
      onEvent: (fn) => store.actions.onBridgeEvent(fn),
    });
    if (typeof window !== "undefined") {
      let previous = store.getState().conn;
      store.subscribe(() => {
        const current = store.getState().conn;
        if (previous === "open" && current !== "open") single?.disconnected();
        previous = current;
      });
    }
  }
  return single;
}

export function useRestart(bot: string): RestartState {
  const r = getRestarts();
  return useSyncExternalStore(r.subscribe, () => r.get(bot), () => r.get(bot));
}

/** The bots that share `bot`'s gateway (it excluded), for the words before the press. */
export function useMates(bot: string): Named[] {
  const r = getRestarts();
  useEffect(() => r.ensure(bot), [r, bot]);
  return useSyncExternalStore(r.subscribe, () => r.mates(bot), () => r.mates(bot));
}
