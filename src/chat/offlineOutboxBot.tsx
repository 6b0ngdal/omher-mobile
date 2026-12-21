import { useEffect, useState } from "react";
import { NARROW_QUERY } from "../app/narrow";
import { t } from "../i18n";
import type { Bot } from "../lib/protocol";
import { botHostKey as hostOf, getStore, mustHold, type AppState, type OutFile } from "../state/store";
import {
  append, botOutboxError, change, copyOutbox, discardBotMarker, editOutbox, forBot, hasKnownBotRow,
  hasUnreadableBotMarker, makeItem, matches, refreshOutbox, removeOutbox, useOfflineOutbox,
  type BotMessage, type OutboxItem,
} from "./offlineOutbox";

const lockName = (bot: string) => "omher.outbox.bot:" + bot;
const localLocks = new Set<string>();

function current(s: AppState, item: BotMessage) {
  const bot = s.bots.find(b => b.name === item.target);
  const c = s.chats[item.target];
  return s.ui.view === "chat" && !s.ui.thread && s.selectedBot === item.target &&
    !!bot && hostOf(bot) === item.host && c?.sessionId === item.session &&
    c.loaded && !c.stale && !c.openError && s.conn === "open" && bot.status === "online";
}

function sameHistory(s: AppState, item: BotMessage) {
  return !!item.historyId && s.chats[item.target]?.guardedSend?.historyId === item.historyId;
}

/** Same guarded conversation as when the send began. A reread of a busy chat rebuilds `guardedSend` but keeps its
 *  `conversation` for the same history; a reset, a new session, a host move or a reconnect does not. */
function sameGuard(was: AppState, now: AppState, item: BotMessage) {
  const a = was.chats[item.target]?.guardedSend;
  const b = now.chats[item.target]?.guardedSend;
  if (a === b) return true;
  return !!a && !!b && !!item.historyId && b.historyId === item.historyId && a.conversation === b.conversation &&
    was.connectionId === now.connectionId && !now.chats[item.target]?.hostChanged;
}

function ready(item: BotMessage) {
  const s = getStore().getState();
  const c = s.chats[item.target];
  return matchMedia(NARROW_QUERY).matches && current(s, item) && sameHistory(s, item) &&
    !mustHold(s, item.target) && !c.lost?.length;
}

// Ordinary text, attachments and reconnects all enter the same target lock. An occupied
// lock never delays typing or hides the draft while another tab waits for a reply.
export async function sendMobile(bot: Bot, text: string, files?: OutFile[]): Promise<string | null> {
  const { getState, actions } = getStore();
  const s = getState();
  const target = bot.name;
  const session = s.chats[target]?.sessionId;
  if (!session) return t("oob.target");
  const reply = s.replyTo[target] ?? null;
  if (reply?.moved) return t("cmp.replyMoved");
  const historyId = s.chats[target]?.guardedSend?.historyId;
  const message: BotMessage = { kind: "bot", target, host: hostOf(bot), session, historyId, text, wire: actions.botWire(target, text), reply };
  const submit = async (canDirect: boolean, started?: (result: null) => void) => {
    let direct = false;
    let queued = false;
    let canFallback = false;
    const allowDirectFallback = (openFailed: boolean) => {
      canFallback = direct || (canDirect && openFailed && !hasKnownBotRow(target));
      return canFallback;
    };
    try {
      queued = await editOutbox(rows => {
        if (canDirect && !rows.some(it => forBot(it, target))) {
          direct = true;
          return false;
        }
        if (!navigator.locks) throw new Error(t("oob.locks"));
        if (files) throw new Error(rows.some(it => forBot(it, target)) ? t("oob.files") : t("oob.sending"));
        append(rows, makeItem(message));
        return true;
      }, allowDirectFallback, target);
    } catch (error) {
      if (!canFallback && !direct) throw error;
    }
    if (queued) {
      if (reply && getState().replyTo[target] === reply) actions.setReplyTo(null, target);
      return null;
    }
    const now = getState();
    if (!sameGuard(s, now, message) || !current(now, message) || (now.replyTo[target] ?? null) !== reply || !matchMedia(NARROW_QUERY).matches)
      return t("oob.target");
    if (files) await actions.sendWithFiles(text, files, historyId);
    else {
      // Direct sends already have a row before the ACK. A busy chat can refuse
      // admission, so let its result reach the composer before clearing anything.
      const sent = actions.send(text, historyId);
      if (!mustHold(now, target)) started?.(null);
      await sent;
    }
    return null;
  };
  if (!current(s, message)) return files ? t("oob.files") : (navigator.locks ? submit(false) : t("oob.locks"));
  if (!navigator.locks) {
    if (localLocks.has(target)) return t("oob.sending");
    localLocks.add(target);
    return new Promise((resolve, reject) => {
      submit(true, resolve).then(resolve, reject).finally(() => { localLocks.delete(target); });
    });
  }
  return new Promise((resolve, reject) => {
    navigator.locks.request(lockName(target), { ifAvailable: true }, lock => submit(!!lock, resolve)).then(resolve, reject);
  });
}

const accepted = new Map<string, { attempt: number; paused: boolean }>();

async function advance(seen: OutboxItem, retry = false) {
  if (seen.kind !== "bot" || !navigator.locks) return;
  await navigator.locks.request(lockName(seen.target), async () => {
    if (seen.phase === "paused") {
      if (!ready(seen)) return;
      await getStore().actions.refreshMain(seen.target);
      if (ready(seen)) await editOutbox(rows => change(rows, seen, null));
      return;
    }
    const generation = getStore().getState().chats[seen.target]?.guardedSend;
    const attempt = await editOutbox(rows => {
      const first = rows.find(row => forBot(row, seen.target));
      if (!first || first.kind !== "bot" || !matches(first, seen)) return;
      if (first.phase === "sending") {
        // The lock was released without a durable result (reload, crash or storage failure).
        if (accepted.get(first.id)?.attempt !== first.attempt) change(rows, first, "unknown");
        return;
      }
      if (!ready(first) || !(first.phase === "pending" || (retry && (first.phase === "unknown" || first.phase === "failed")))) return;
      change(rows, first, "sending");
      return { ...first, attempt: first.attempt + 1, phase: "sending" as const };
    });
    if (!attempt) return;
    const same = ready(attempt) && generation === getStore().getState().chats[attempt.target]?.guardedSend;
    const result = same ? await getStore().actions.submitOutbox(attempt) : "pending";
    if (result === "accepted" || result === "paused") accepted.set(attempt.id, { attempt: attempt.attempt, paused: result === "paused" });
    await editOutbox(rows => change(rows, attempt, result === "accepted" ? null : result));
    accepted.delete(attempt.id);
  });
}

export function BotOutbox({ bot, state }: { bot: Bot; state: AppState }) {
  const snapshot = useOfflineOutbox(true);
  const rows = snapshot.rows.filter(it => forBot(it, bot.name));
  const first = rows[0];
  const away = state.conn !== "open";
  const [problem, setProblem] = useState<string | null>(null);
  const showError = (error: unknown) => setProblem(error instanceof Error ? error.message : t("oob.storage"));
  const c = state.chats[bot.name];
  const storageError = botOutboxError(snapshot, bot.name);
  const markerBlocked = !rows.length && hasUnreadableBotMarker(snapshot, bot.name);
  const active = first?.kind === "bot" && ready(first);
  const receipt = first && accepted.get(first.id);
  const cleanup = first && first.phase !== "paused" && receipt?.attempt === first.attempt;
  const action = first && !cleanup && !storageError &&
    (first.phase === "sending" || ((first.phase === "pending" || first.phase === "paused") && active));
  useEffect(() => {
    if (!away) refreshOutbox();
  }, [bot.name, away]);
  useEffect(() => {
    if (action) void advance(first).catch(showError);
  }, [action, first?.id, first?.phase, first?.attempt]);
  const checkAgain = () => {
    setProblem(null);
    if (first?.phase === "paused" && active && !storageError) void advance(first).catch(showError);
    else refreshOutbox();
  };
  const discardMarker = () => {
    try {
      if (discardBotMarker(bot.name, () => window.confirm(`${t("oob.storage")}\n${t("oob.discard")}?`))) setProblem(null);
    } catch (error) {
      showError(error);
    }
  };
  const warning = problem || storageError || (rows.length && !navigator.locks ? t("oob.locks") : null);
  if (!away && !rows.length && !warning) return null;
  const title = storageError ? t("oob.title") : t("oob.queued", { n: rows.length });
  return (
    <section className="oob-bar" aria-label={title} data-testid="bot-offline-outbox">
      {(first || !warning) && (
        <div className="oob-head" role="status">{!cleanup && first?.phase === "sending" ? t("oob.sending") : title}</div>
      )}
      {away && !warning && <div>{t("oob.botHint")}</div>}
      {warning && (
        <div role="alert">
          {warning} {(problem || storageError) && (
            <button type="button" className="oob-btn" onClick={checkAgain}>{t("oob.check")}</button>
          )}
          {markerBlocked && (
            <button type="button" className="oob-btn" data-testid="bot-outbox-discard" onClick={discardMarker}>{t("oob.discard")}</button>
          )}
        </div>
      )}
      <div className="oob-list">
        {rows.map(item => {
          const stale = item.kind === "legacy" || (item.kind === "bot" &&
            (item.host !== hostOf(bot) || item.session !== c?.sessionId || !sameHistory(state, item)));
          const done = item === first && cleanup;
          const uncertain = item.phase === "unknown";
          return (
            <div key={item.id} className="oob-item" data-testid="bot-outbox-item">
              <span className="oob-text">{item.kind === "bot" && item.reply && <strong>{item.reply.place} · </strong>}{item.text}</span>
              {done || (stale && item.phase === "paused") ? <span>{t("oob.accepted")}</span> : stale ? <span>{t("oob.target")}</span> :
                uncertain ? <span>{t("oob.unknown")}</span> : item.phase === "failed" ? <span>{t("oob.failed")}</span> :
                item.phase === "paused" ? <span>{t("oob.paused")}</span> : null}
              <span className="tq-meta">
                {item === first && !done && !stale && (uncertain || item.phase === "failed") && (
                  <button type="button" className="oob-btn" disabled={!active || !navigator.locks} data-testid="bot-outbox-retry" onClick={() => {
                    if (!uncertain || window.confirm(t("oob.retryWarning"))) void advance(item, true).catch(showError);
                  }}>{t("oob.retry")}</button>
                )}
                {(stale || uncertain || !navigator.locks) && <button type="button" className="oob-btn" data-testid="bot-outbox-copy"
                  onClick={() => void copyOutbox(item).catch(showError)}>{t("oob.copy")}</button>}
                {done ? (
                  <button type="button" className="oob-btn" data-testid="bot-outbox-cleanup"
                    onClick={() => void editOutbox(rows => change(rows, item, receipt?.paused ? "paused" : null)).then(() => { accepted.delete(item.id); setProblem(null); }).catch(showError)}>{t("oob.cleanup")}</button>
                ) : (
                  <button type="button" className="oob-btn" aria-label={t(item.phase === "paused" ? "oob.cleanup" : "oob.discard")}
                    disabled={item.phase === "sending" || (item.phase === "paused" && !stale)}
                    onClick={() => void removeOutbox(item).catch(showError)} data-testid="bot-outbox-discard">✕</button>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
