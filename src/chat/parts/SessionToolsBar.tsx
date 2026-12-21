import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot, OpMap } from "../../lib/protocol";
import { bridgeErrorText } from "../../lib/bridge";
import { composing } from "../../lib/ime";
import { folderKey, getStore, useStore } from "../../state/store";
import { t } from "../../i18n";

type ContextSnap = OpMap["session.context"]["result"];

function formatTtl(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return "cold";
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.round(mins / 60)}h`;
}

/** Session controls: live context/prompt-cache breakdown + /btw (with live answer), /compress, /reload-mcp, and branch. */
export function SessionToolsBar({ bot, session, inline = false }: { bot: Bot; session?: string; inline?: boolean }) {
  const s = useStore();
  const chatKey = session ? folderKey(bot.name, session) : bot.name;
  const chatLoaded = !!s.chats[chatKey]?.loaded;
  const btwAnswer = s.chats[chatKey]?.btw;
  const rootRef = useRef<HTMLDivElement>(null);
  const [ctx, setCtx] = useState<ContextSnap | null>(null);
  const [open, setOpen] = useState(inline);
  const [btwOpen, setBtwOpen] = useState(inline);
  const draft = s.chats[chatKey]?.sideDraft;
  const btwText = draft?.text ?? "";
  const tool = s.chats[chatKey]?.sessionTool;
  const busy = !!tool?.pending;
  const statusLine = tool?.message;
  const contextRead = useRef(0);

  const loadCtx = useCallback(
    async () => {
      const read = ++contextRead.current;
      if (bot.status !== "online" || s.conn !== "open") return;
      try {
        const res = await getStore().actions.sessionContext(bot.name, session);
        if (contextRead.current === read) setCtx(res);
      } catch {
        /* gateway may be older than v0.23.6; keep context breakdown hidden cleanly */
      }
    },
    [bot.name, bot.status, s.conn, session, chatLoaded],
  );

  useEffect(() => {
    setCtx(null);
    return () => { contextRead.current++; };
  }, [loadCtx]);

  useEffect(() => {
    if (!busy) void loadCtx();
  }, [loadCtx, busy]);

  useEffect(() => {
    if (inline || !open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !composing(e)) setOpen(false);
    };
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [inline, open]);

  const runAction = async (fn: () => Promise<string>, sent?: typeof draft) => {
    const store = getStore();
    const chat = () => store.getState().chats[chatKey];
    if (chat()?.sessionTool?.pending || (sent && sent !== chat()?.sideDraft)) return;
    const pending = { pending: true };
    store.dispatch({ type: "session.tool", bot: chatKey, tool: pending });
    let message: string;
    try {
      message = await fn();
    } catch (e) {
      sent = undefined;
      message = bridgeErrorText(e);
    }
    if (chat()?.sessionTool === pending) {
      store.dispatch({ type: "session.tool", bot: chatKey, tool: { pending: false, message }, sent });
    }
  };

  const sendBtw = async () => {
    const text = btwText.trim();
    if (!text || busy) return;
    await runAction(async () => {
      const res = await getStore().actions.chatBtw(bot.name, text, session);
      return t("ctx.btwSent", { id: (res.task_id || "ok").slice(0, 8) });
    }, draft);
  };

  if (bot.status !== "online") return null;

  const effectiveUsed = ctx ? (ctx.context_used > 0 ? ctx.context_used : ctx.estimated_total) : 0;
  const pct = ctx && ctx.context_max > 0
    ? ctx.context_percent > 0
      ? Math.round(ctx.context_percent)
      : effectiveUsed > 0
        ? Math.max(1, Math.round((effectiveUsed / ctx.context_max) * 100))
        : 0
    : null;
  const ctxBadge =
    pct !== null
      ? t("ctx.badge", { pct })
      : effectiveUsed > 0
        ? t("skills.tokens", { n: effectiveUsed.toLocaleString() })
        : null;
  const cacheLabel =
    ctx?.prompt_cache && ctx.prompt_cache.confidence !== "unknown" && !ctx.prompt_cache.warming_off
      ? t("ctx.cacheWarm", {
          tier: ctx.prompt_cache.tier || ctx.prompt_cache.confidence,
          ttl: formatTtl(ctx.prompt_cache.ttl_seconds),
        })
      : null;

  const panelBody = (
    <>
      <div className="sess-pop-head">
        <span>{t("ctx.title")}</span>
        {ctxBadge && <span className="pn-badge">{ctxBadge}</span>}
      </div>
      {((ctx && ctx.context_max > 0) || cacheLabel) && (
        <div className="sess-pop-meta">
          <span>
            {ctx && ctx.context_max > 0
              ? t("ctx.used", { used: effectiveUsed.toLocaleString(), max: ctx.context_max.toLocaleString() })
              : ""}
          </span>
          {cacheLabel && <span className="sess-cache-tag">{cacheLabel}</span>}
        </div>
      )}
      {ctx && ctx.categories.length > 0 && (
        <div className="sess-cats">
          {ctx.categories.slice(0, 5).map((c) => (
            <div key={c.name} className="sess-cat-row">
              <span>{c.name}</span>
              <span>
                {c.tokens.toLocaleString()} ({Math.round(c.percent)}%)
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="sess-pop-actions">
        {!inline && (
          <button type="button" className="pn-btn" onClick={() => setBtwOpen((v) => !v)} data-testid="sess-btw-toggle">
            {t("ctx.btw")}
          </button>
        )}
        <button
          type="button"
          className="pn-btn"
          disabled={busy}
          onClick={() =>
            void runAction(async () => {
              const res = await getStore().actions.chatCompress(bot.name, session);
              return res.output || t("ctx.done");
            })
          }
          data-testid="sess-compress-btn"
        >
          {t("ctx.compress")}
        </button>
        <button
          type="button"
          className="pn-btn"
          disabled={busy}
          onClick={() =>
            void runAction(async () => {
              const res = await getStore().actions.chatBranch(bot.name, { session });
              return t("ctx.branched", { title: res.title || res.session_id });
            })
          }
          data-testid="sess-branch-btn"
        >
          {t("ctx.branch")}
        </button>
      </div>
      {btwOpen && (
        <div className="sess-btw-box" data-testid="sess-btw-drawer">
          <input
            type="text"
            className="pn-input"
            value={btwText}
            onChange={(e) => getStore().dispatch({ type: "side.edit", bot: chatKey, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || composing(e) || e.repeat) return;
              e.preventDefault();
              void sendBtw();
            }}
            placeholder={t("ctx.btwPh")}
            data-testid="sess-btw-input"
          />
          <button
            type="button"
            className="pn-btn"
            disabled={busy || !btwText.trim()}
            onClick={() => void sendBtw()}
            data-testid="sess-btw-send"
          >
            {t("ctx.btwSend")}
          </button>
        </div>
      )}
      {btwAnswer && (btwAnswer.text || btwAnswer.error) && (
        <div className="pn-note" role="status" data-testid="sess-btw-answer">
          {btwAnswer.question && <div className="pn-sub">{btwAnswer.question}</div>}
          <div>{btwAnswer.error || btwAnswer.text}</div>
        </div>
      )}
      {statusLine && (
        <div className="pn-note" role="status" data-testid="sess-tools-status">
          {statusLine}
        </div>
      )}
    </>
  );

  if (inline) {
    return (
      <div className="pn-card" style={{ marginBottom: 10 }} data-testid="session-tools">
        {panelBody}
      </div>
    );
  }

  return (
    <div ref={rootRef} className="sess-tools" data-testid="session-tools">
      <button
        type="button"
        className="sess-ctx-pill"
        onClick={() => {
          setOpen((v) => !v);
          if (!open) void loadCtx();
        }}
        aria-expanded={open}
        title={t("ctx.title")}
        data-testid="session-ctx-btn"
      >
        <span>{pct !== null ? t("ctx.badge", { pct }) : t("ctx.btw")}</span>
        {cacheLabel && <span className="sess-cache-tag">{cacheLabel}</span>}
      </button>

      {open && (
        <div className="sess-popover" role="dialog" aria-label={t("ctx.title")} data-testid="session-tools-popover">
          {panelBody}
        </div>
      )}
    </div>
  );
}
