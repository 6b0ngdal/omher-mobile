import "./chat.css";
import "./phone.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { botHostKey, mustHold, selectAsks, useStore } from "../state/store";
import { Header } from "./parts/Header";
import { Timeline } from "./parts/Timeline";
import { Composer } from "./parts/Composer";
import { PeerReadNotice } from "./parts/PeerReadNotice";
import { OmhPromptLine } from "../onboarding/OmhPromptLine";
import { ConnectBlock } from "./connect/ConnectBlock";
import { LostTurnBlock } from "./parts/LostTurnBlock";
import { ComputerLine } from "./computer/ComputerLine";
import { latestAnswer } from "./computer/needsScreen";
import { t } from "../i18n";
import { ThreadChat } from "../threads/ThreadChat";
import { useServerMode } from "../app/remote";
import { useNarrow } from "../app/narrow";
import { getDraft, setDraft } from "../app/drafts";
import { TurnFilesSummary } from "../elsewhere/TurnFilesSummary";
import { buildSideAnswer, SideQuestions, type SideQuestionItem } from "./parts/SideQuestions";
import { BotOutbox, sendMobile } from "./offlineOutboxBot";
import "../sidebar/telemetry.css";

/** How long the chat pane stays blank waiting for the first bot list before it says where things stand. */
export const BOTS_GRACE_MS = 1000;

/** The selected bot's one main chat: header, timeline, composer. */
export function Chat() {
  const s = useStore();
  // on a server (rule 47) a file of this computer is never sent: no +, drop or paste, one quiet line instead
  const remote = useServerMode().mode === "remote";
  const narrow = useNarrow();
  const [sideQuestions, setSideQuestions] = useState<SideQuestionItem[]>([]);
  const btwSeqRef = useRef(0);
  // The bot list is late: past this the pane says where things stand again (a bridge that never opens, a hello or a
  // bots.list that failed or never answers), so a launch that goes wrong is never a blank pane.
  const [late, setLate] = useState(false);
  // The initial roster and its restored selection arrive in separate store updates.
  const awaitingSelection = !s.botsRead || (s.bots.length > 0 && !s.selectedBot);
  useEffect(() => {
    if (!awaitingSelection) return;
    const h = setTimeout(() => setLate(true), BOTS_GRACE_MS);
    return () => clearTimeout(h);
  }, [awaitingSelection]);
  const bot = s.bots.find((b) => b.name === s.selectedBot) ?? null;
  const activeChat = bot ? s.chats[bot.name] : undefined;
  useEffect(() => {
    setSideQuestions([]);
  }, [bot?.name, bot?.host?.host]);

  const botTurns = useMemo<{ text: string }[]>(() => {
    const out: { text: string }[] = [];
    for (const m of activeChat?.messages ?? []) {
      if (m.role === "user" || m.role === "assistant") {
        out.push({ text: m.text });
      }
    }
    return out;
  }, [activeChat?.messages]);

  const openBotSideQuestion = useCallback(
    (question: string) => {
      if (!bot) return;
      const latest = botTurns[botTurns.length - 1];
      const answer = buildSideAnswer(question, {
        sessionTitle: bot.display_name,
        turnCount: botTurns.length,
        recentExcerpt: latest?.text.slice(0, 140),
      });
      setSideQuestions((cur) => [
        ...cur.map((it) => ({ ...it, collapsed: true })),
        { id: ++btwSeqRef.current, question, answer, createdAt: Date.now(), collapsed: false },
      ]);
    },
    [bot, botTurns],
  );

  if (!bot) {
    // The bot list is still out (`bots.list`): nothing here for a moment. Every line this pane can show would be
    // wrong for the frames before the list is back: "Hermes has no bot yet" while the bots are on their way,
    // "Connecting to Hermes…" after the bridge is already open. A launch that failed (lastError) or a list later than
    // BOTS_GRACE_MS gets its line back.
    if (awaitingSelection && !s.lastError && !late) return null;
    // no bot at all: one line that says Hermes has none yet and where to connect one (the + menu), no command
    const none = s.conn === "open" && s.bots.length === 0;
    return (
      <div className="chat-empty" data-testid="chat-empty">
        {none ? (
          <span>{t(narrow ? "chat.noBotsHintPhone" : "chat.noBotsHint")}</span>
        ) : s.conn === "open" ? (
          t("chat.pick")
        ) : (
          t("chat.connecting")
        )}
      </div>
    );
  }
  // a thread of this bot (sidebar tree): the same parts, fed by the thread's chat
  if (s.ui.thread) return <ThreadChat bot={bot} thread={s.ui.thread} />;
  const chat = activeChat?.hostChanged ? undefined : activeChat;
  const asking = selectAsks(s).some((a) => a.bot === bot.name);
  // the bridge is away (it reconnects by itself): the composer says so and waits, like a bot that is offline
  const away = s.conn !== "open";
  return (
    <>
      <Header bot={bot} chat={chat} />
      <div className="pane" data-pane={bot.name}>
        {activeChat?.hostChanged ? <PeerReadNotice chatKey={bot.name} /> : (
          <>
            <Timeline
              bot={bot}
              speak={bot}
              speakFallback={narrow}
              // the bot's latest answer said it needed this computer's screen: one quiet line under it (rule 52)
              afterAnswer={(it) => latestAnswer(chat?.items)?.id === it.id && <ComputerLine bot={bot} answer={it} running={!!chat?.turn} />}
              footer={<TurnFilesSummary botName={bot.name} running={!!chat?.turn} turnSignal={chat?.messages.length ?? 0} />}
            />
            {/* Hermes says the bot cannot answer (no AI account): one quiet block above the composer, so a long chat
                that loses its account still shows it without scrolling */}
            <ConnectBlock bot={bot} />
            {/* Hermes lost a turn of this chat when it stopped mid-turn: the chat is paused until the person discards it */}
            <LostTurnBlock bot={bot.name} name={bot.display_name} chat={chat} offline={bot.status === "offline"} />
            <OmhPromptLine bot={bot} />
            {narrow && (
              <SideQuestions
                items={sideQuestions}
                onFollowUp={openBotSideQuestion}
                onToggleCollapse={(id) =>
                  setSideQuestions((cur) => cur.map((it) => (it.id === id ? { ...it, collapsed: !it.collapsed } : it)))
                }
                onDismiss={(id) => setSideQuestions((cur) => cur.filter((it) => it.id !== id))}
                onAddToDraft={(excerpt) => {
                  const cur = getDraft(bot.name);
                  setDraft(bot.name, cur.trim() ? `${cur}\n\n${excerpt}` : excerpt);
                }}
              />
            )}
            {narrow && <BotOutbox key={`outbox:${bot.name}`} bot={bot} state={s} />}
          </>
        )}
        <Composer
          key={bot.name}
          bot={bot}
          transferKey={{ bot: bot.name, host: botHostKey(bot), epoch: s.mainChatEpochs.get(bot.name) ?? 0 }}
          voice={bot}
          voiceFallback={narrow}
          running={!!chat?.turn}
          asking={asking}
          offline={narrow ? bot.status === "offline" && !away : bot.status === "offline" || away}
          offlineText={away ? t("chat.connecting") : undefined}
          skills
          plugins
          onSend={(text) => {
            if (narrow) return sendMobile(bot, text);
            const sent = s.send(text);
            if (mustHold(s, bot.name)) return sent.then(() => null);
          }}
          onSendFiles={remote ? undefined : async (text, files) => {
            if (!narrow) return s.sendWithFiles(text, files);
            const why = await sendMobile(bot, text, files);
            if (why) throw new Error(why);
          }}
          onBtw={narrow ? openBotSideQuestion : undefined}
          foot={
            remote ? (
              <div className="cmp-held" role="note" data-testid="composer-no-files">
                {t("remote.noFiles")}
              </div>
            ) : undefined
          }
          onStop={() => void s.interrupt()}
          reply={s.replyTo[bot.name] ?? null}
          onClearReply={() => s.setReplyTo(null, bot.name)}
          onNewThread={bot.status === "offline" ? undefined : (first) => s.newThreadWith(bot.name, first)}
        />
      </div>
    </>
  );
}
