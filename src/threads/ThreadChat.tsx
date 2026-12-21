// A thread of a bot in the main column: the bot's own header, timeline and composer, fed by the thread's chat
// (`fold:<bot>:<thread>`). Same Chat parts as the main chat; only where the words go differs. The header's right
// end holds the thread's own model control (chat/model/ModelPicker.slot.tsx with `thread`).
import { useEffect, useState, type CSSProperties } from "react";
import { botHostKey, mustHold, selectAsks, threadArchiving, useStore } from "../state/store";
import type { Bot } from "../lib/protocol";
import { Timeline } from "../chat/parts/Timeline";
import { Composer } from "../chat/parts/Composer";
import { PeerReadNotice } from "../chat/parts/PeerReadNotice";
import { PanelButton } from "../chat/parts/PanelButton";
import { LostTurnBlock } from "../chat/parts/LostTurnBlock";
import { ComputerLine } from "../chat/computer/ComputerLine";
import { latestAnswer } from "../chat/computer/needsScreen";
import { Avatar } from "../ui";
import { slots } from "../features";
import { t } from "../i18n";
import { threadKey } from "./types";
import { rowStatus } from "./ThreadTree";
import { StatusGlyph } from "./StatusGlyph";
import { ThreadPrCard, useThreadPrs } from "./ThreadPrs";
import { namedPrs, withState } from "./prs";
import { useServerMode } from "../app/remote";
import { useNarrow } from "../app/narrow";

/** A phone's thread title opened whole: on as many lines as it takes, 4px above and below in the header it grows */
const WHOLE: CSSProperties = { display: "block", WebkitLineClamp: "unset", lineClamp: "unset", paddingBlock: 4 } as CSSProperties;

export function ThreadChat({ bot, thread }: { bot: Bot; thread: string }) {
  const s = useStore();
  // the face at the size a bubble draws its own: a phone's slot is 18px, and a larger face covers the name beside it
  const narrow = useNarrow();
  // on a server (rule 47) a file of this computer is never sent: no +, drop or paste, as in the main chat
  const serverMode = useServerMode().mode === "remote";
  const key = threadKey(bot.name, thread);
  const moved = s.chats[key]?.hostChanged;
  const chat = moved ? undefined : s.chats[key];
  const row = (s.threads[bot.name] ?? []).find((r) => r.thread === thread);
  const status = row ? rowStatus(s, bot.name, row) : null;
  const title = row?.title || t("thread.untitled");
  const away = s.conn !== "open";
  const archiving = threadArchiving(s, bot, thread);
  // a phone draws the header's title on up to two lines, a longer one ending in "…" (threads.css); the title is a
  // button whose tap shows it whole (the desktop's title attribute does that on hover), for this thread only
  const [whole, setWhole] = useState<string | null>(null);
  // the thread's chat stands in for a bot in the timeline and composer (its key, the bot's own picture and model)
  const as: Bot = { ...bot, name: key, model: chat?.model || bot.model, running: !!chat?.turn };
  // the pull requests its bot named (rule 40): read when the thread opens; a card under the answer that last named each
  const prs = useThreadPrs();
  useEffect(() => prs.read(bot.name, thread, "open"), [prs, bot.name, thread]);
  const cards = withState(namedPrs(chat?.items ?? []), prs.get(bot.name, thread)?.prs);
  const remote = !!bot.host;
  const busy = prs.busy(bot.name, thread);
  // the thread's own model control: it starts on the bot's model, and a pick here changes this thread only
  const Picker = slots.modelPicker;
  return (
    <>
      <header className="head th-head" data-testid="thread-header">
        <button type="button" className="who-btn" onClick={() => void s.openThread(bot.name, null)} title={bot.display_name} data-testid="thread-back">
          {narrow ? (
            <svg className="ic" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "none" }}>
              <path d="M10.5 3.5L6 8l4.5 4.5" />
            </svg>
          ) : (
            <Avatar bot={bot.name} size={26} />
          )}
          <span className="head-title th-head-bot">{bot.display_name}</span>
        </button>
        <span className="th-head-sep" aria-hidden="true">
          /
        </span>
        {/* a phone gives the idle mark (nothing to see at rest) no room; a screen reader still reads it */}
        {status &&
          (narrow && status === "idle" ? (
            <span className="vh">
              <StatusGlyph status={status} />
            </span>
          ) : (
            <StatusGlyph status={status} />
          ))}
        {narrow ? (
          <button
            type="button"
            className="head-title th-head-title"
            data-testid="thread-title"
            title={title}
            aria-expanded={whole === key}
            onClick={() => setWhole(whole === key ? null : key)}
            style={whole === key ? WHOLE : undefined}
          >
            {title}
          </button>
        ) : (
          <span className="head-title th-head-title" data-testid="thread-title" title={title}>
            {title}
          </span>
        )}
        <div className="head-right" data-testid="thread-head-right">
          {/* one control per thread: a request still out for another thread never holds or notes on this one */}
          {!narrow && Picker && <Picker key={thread} bot={bot} chat={chat} thread={thread} />}
          {/* the bot's right panel (Details, Plans), as in its main chat: a thread's work runs under the same bot */}
          <PanelButton bot={bot} />
        </div>
      </header>
      <div className="pane" data-pane={key} data-testid="thread-chat" data-thread={thread}>
        {archiving ? (
          <div className="chat-moved" role="status" data-testid="thread-archiving">{t("thread.archiving")}</div>
        ) : moved ? <PeerReadNotice chatKey={key} /> : (
          <>
            <Timeline
              bot={as}
              face={<Avatar bot={bot.name} size={narrow ? 18 : 28} />}
              connectionNotice={false}
              speak={bot}
              speakFallback={narrow}
              afterAnswer={(it) => (
                <>
                  {cards
                    .filter((c) => c.at === it.id)
                    .map((c) => <ThreadPrCard key={c.url} pr={c} remote={remote} busy={busy} onRefresh={() => prs.read(bot.name, thread, "refresh")} />)}
                  {/* the thread's latest answer needed the screen: the same line as the main chat, for the bot itself */}
                  {latestAnswer(chat?.items)?.id === it.id && <ComputerLine bot={bot} answer={it} running={!!chat?.turn} />}
                </>
              )}
              emptyHint={
                !chat?.turn && (
                  <div className="th-empty" data-testid="thread-empty">
                    {t("thread.newHint", { name: bot.display_name })}
                  </div>
                )
              }
            />
            <LostTurnBlock bot={bot.name} session={thread} name={bot.display_name} chat={chat} offline={bot.status === "offline"} />
          </>
        )}
        <Composer
          key={key}
          transferKey={{ bot: bot.name, host: botHostKey(bot), thread }}
          bot={as}
          voice={bot}
          voiceFallback={narrow}
          modelSlot={narrow && Picker ? <Picker key={thread} bot={bot} chat={chat} thread={thread} /> : undefined}
          running={!!chat?.turn}
          asking={selectAsks(s).some((a) => a.bot === key)}
          // `$skill` and `/command` menus, as in the bot's main chat: they are the bot's, listed under its own name
          skills
          skillsOf={bot.name}
          offline={bot.status === "offline" || away || archiving}
          offlineText={archiving ? t("thread.archiving") : away ? t("chat.connecting") : undefined}
          onSend={(text) => {
            const sent = s.threadSend(bot.name, thread, text);
            if (mustHold(s, key)) return sent.then(() => null);
          }}
          onSendFiles={serverMode ? undefined : (text, files) => s.threadSendWithFiles(bot.name, thread, text, files)}
          onStop={() => void s.threadInterrupt(bot.name, thread)}
          // `./thread` here opens a sibling thread under the same bot, as it does in the bot's main chat
          onNewThread={bot.status === "offline" ? undefined : (first) => s.newThreadWith(bot.name, first)}
        />
      </div>
    </>
  );
}
