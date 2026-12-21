// Details panel: who the bot is, where it is right now (this chat + read-only sessions elsewhere),
// and its routines from cron. Nothing here writes to another session.
import { useEffect, useRef, useState } from "react";
import type { SlotProps } from "../features";
import type { ReactNode as JSXChild } from "react";
import type { Away, Bot, Routine } from "../lib/protocol";
import { replyChipFor, useStore } from "../state/store";
import { openExternal, threadLink } from "../lib/openExternal";
import { shortTime } from "../app/time";
import { Avatar, CloseIcon, IconButton, SourceIcon } from "../ui";
import logo from "../assets/omher-mark.png";
import { awayTime, cadence, isFailure, nextRun, sourceList, sourceName, statusText } from "./format";
import {
  DiffTab,
  onPanelRowDoubleClick,
  onPanelRowPointerDown,
  PanelMaxButton,
  usePanelRowSweep,
  usePanelTabStrip,
  ScheduleTab,
  TAB_ICON,
  TABS,
  TerminalTab,
  WorktreesTab,
} from "./PanelTabs";
import { useNow } from "./useNow";
import { botWorkspaceKey } from "./trees";
import { useNarrow } from "../app/narrow";
import { RunsTab } from "../runs/RunsTab";
import { FilesTab } from "../files/FilesTab";
import { PullRequestTab } from "./PullRequestTab";
import { RollbackTab } from "./RollbackTab";
import { SubagentsTab } from "./SubagentsTab";
import { BotDesktopCard } from "./BotDesktopCard";
import { SessionToolsBar } from "../chat/parts/SessionToolsBar";
import { NeedsTab, useNeedsCount } from "../needs/NeedsTab";
import { useHerPrefs } from "../her/prefs";
import { markTabPicked } from "../state/panelChoice";
import "./elsewhere.css";
import { t as tr, tx } from "../i18n";

import { HerTab } from "../her/HerDock";

export const slot = "detailsPanel";

const SHOW = 6;

export default function DetailsPanel({ bot, open, onClose }: SlotProps["detailsPanel"]) {
  const s = useStore();
  const narrow = useNarrow();
  const her = useHerPrefs();
  const tab = !narrow && (s.ui.panelTab === "files" || s.ui.panelTab === "pr") ? "details" : s.ui.panelTab;
  const owner = botWorkspaceKey(bot);
  const [picked, setPicked] = useState<{ owner: string; path: string } | null>(null);
  const diffPath = picked?.owner === owner ? picked.path : null;
  const setDiffPath = (path: string) => setPicked({ owner, path });
  // If oh-my-her is hidden from Settings while its tab is open, switch cleanly back to Details
  useEffect(() => {
    if (her.hidden && tab === "her") s.setPanelTab("details");
  }, [her.hidden, tab, s.setPanelTab]);
  const row = useRef<HTMLDivElement>(null);
  usePanelRowSweep(() => row.current, s.ui.panelMax);
  const tabRow = usePanelTabStrip(tab, narrow);
  // Needs you is a tab only while a question waits (or while it is the one open; always visible on narrow phones)
  const needs = useNeedsCount(bot.name);
  const visibleTabs = TABS.filter(
    (t) =>
      (t.id !== "needs" || narrow || needs > 0 || tab === "needs") &&
      (t.id !== "her" || !her.hidden) &&
      (t.id !== "files" || narrow) &&
      (t.id !== "pr" || narrow),
  );
  const head = (
    <>
      {narrow && (
        <div className="pn-bot-head" data-testid="panel-bot-head">
          <Avatar bot={bot.name} size={22} />
          <span className="pn-bot-name pn-name">{bot.display_name}</span>
          <IconButton label={tr("pn.close")} onClick={onClose} data-testid="panel-close-head">
            <CloseIcon />
          </IconButton>
        </div>
      )}
      <div
        ref={row}
        className="details-h pn-tabs"
        onPointerDown={onPanelRowPointerDown}
        onDoubleClick={onPanelRowDoubleClick}
        data-testid="panel-tabs"
      >
        <div className="pn-tab-list" role="tablist" aria-label={tr("pn.panel")} {...tabRow}>
          {visibleTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              title={t.label}
              className={`pn-tab${tab === t.id ? " on" : ""}`}
              onClick={() => {
                markTabPicked();
                s.setPanelTab(t.id);
              }}
              data-testid={`panel-tab-${t.id}`}
            >
              {TAB_ICON[t.id]}
              {(narrow || tab === t.id) && <span>{t.label}</span>}
            </button>
          ))}
        </div>
        <PanelMaxButton />
        {!narrow && (
          <IconButton label={tr("pn.close")} onClick={onClose}>
            <CloseIcon />
          </IconButton>
        )}
      </div>
    </>
  );
  if (tab !== "details") {
    const openDiff = (p: string) => {
      setDiffPath(p);
      s.setPanelTab("diff");
    };
    return (
      <div className="details-in ew-panel pn-wide" data-testid="details-panel" data-tab={tab}>
        {head}
        <div className="pn-scroll">
          {open && tab === "terminal" && <TerminalTab key={owner} bot={bot} />}
          {open && tab === "schedule" && <ScheduleTab key={owner} bot={bot} />}
          {open && tab === "worktrees" && <WorktreesTab key={owner} bot={bot} onOpenDiff={openDiff} />}
          {open && tab === "diff" && <DiffTab bot={bot} path={diffPath} onPick={setDiffPath} />}
          {open && narrow && tab === "pr" && <PullRequestTab bot={bot} path={diffPath} />}
          {open && narrow && tab === "files" && <FilesTab bot={bot} />}
          {open && tab === "runs" && <RunsTab bot={bot} />}
          {open && tab === "needs" && <NeedsTab bot={bot} />}
          {open && tab === "her" && !her.hidden && <HerTab bot={bot} open={open} />}
        </div>
      </div>
    );
  }
  return <DetailsTab bot={bot} open={open} head={head} />;
}

function DetailsTab({ bot, open, head }: { bot: Bot; open: boolean; head: JSXChild }) {
  const s = useStore();
  const away: Away[] = s.elsewhere[bot.name] ?? [];
  // Undefined until `routines.list` has answered for this bot: the panel then says nothing about routines, instead of
  // "No routines" and a count of 0 for the frames before the list is back (it read as a flash on every bot switch).
  const known: Routine[] | undefined = s.routines[bot.name];
  const routines: Routine[] = known ?? [];
  const chat = s.chats[bot.name];
  const now = useNow(open && away.some((a) => a.running));
  const [all, setAll] = useState(false);
  const narrow = useNarrow();
  const [acts, setActs] = useState<string | null>(null);
  const [tool, setTool] = useState<"session" | "rollback" | "subagents" | "desktop" | null>(null);
  useEffect(() => {
    setTool(null);
    setActs(null);
  }, [bot.name, bot.host?.peer, bot.host?.host]);
  // Running sessions first, then most recent; a short list keeps Routines on screen.
  const sorted = [...away].sort((x, y) => Number(y.running) - Number(x.running) || y.last_active - x.last_active);
  const shown = all ? sorted : sorted.slice(0, SHOW);

  // Fresh lists each time the panel opens. While open, the store itself re-reads the elsewhere list on
  // `elsewhere.update` and the routines on `routine.ran`, and this panel re-renders from that state.
  useEffect(() => {
    if (!open) return;
    void s.loadElsewhere(bot.name);
    void s.loadRoutines(bot.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, bot.name, bot.host?.peer, bot.host?.host]);

  const model = chat?.model || bot.model;
  const last = chat?.messages[chat.messages.length - 1];
  const hereTime = chat?.turn ? tr("act.dag.working") : last ? shortTime(last.ts, now) : tr("time.now");
  const sources = sourceList(away.map((a) => a.source));

  return (
    <div className="details-in ew-panel" data-testid="details-panel" data-tab="details">
      {head}
      <div className="details-id">
        <Avatar bot={bot.name} size={40} />
        <div>
          <b>{bot.display_name}</b>
          <span className="details-sub">{tr("pn.profile", { name: bot.name })}</span>
          <span className="details-sub mono" title={model}>
            {model}
          </span>
        </div>
        <button
          type="button"
          className="details-edit"
          onClick={() => s.openSettings(`bot:${bot.name}`)}
          title={tr("pn.editTip")}
          data-testid="details-edit"
        >
          {tr("pn.edit")}
        </button>
      </div>
      <div className="ew-scroll">
        <div className="ew-sec" data-testid="where-sec">
          {/* a phone names the bot once, in the panel's head above it */}
          {narrow ? tr("pn.whereActive") : tx("pn.where", { bot: <span className="pn-name">{bot.display_name}</span> })}
          <span>{away.length + 1}</span>
        </div>
        <ul className="ew-sess" data-testid="where-list">
          <li className="ew-ss here" data-testid="where-row" data-session="main">
            <span className="t1">{tr("pn.thisChat")}</span>
            <span className="st">{hereTime}</span>
            <span className="t2">
              <span className="ew-src">
                <img className="ew-logo" src={logo} alt="" />
                omher
              </span>
            </span>
          </li>
          {shown.map((a) => {
            const src = sourceName(a.source);
            // "Reply there" lives here now that these sessions are not in the chat: it points the next message at
            // that thread (the chip above the composer), and sends nothing by itself
            const chip = replyChipFor(a);
            const link = threadLink(a.url);
            const hostedRoomId =
              a.source === "bot_room"
                ? ([a.id, a.place, a.title, a.label]
                    .map((v) => (v ? /\b(room-[a-z0-9_-]+)/i.exec(v)?.[1] : null))
                    .find((v): v is string => !!v) ?? null)
                : null;
            const name = a.label?.trim() || a.title?.trim() || tr("aw.session", { app: src });
            if (narrow) {
              const replyAct = chip ? () => s.setReplyTo(chip, bot.name, bot) : null;
              const openAct = hostedRoomId
                ? () => s.openRooms(hostedRoomId, { create: false })
                : link
                  ? () => void openExternal(link)
                  : null;
              const both = !!(replyAct && openAct);
              const press = both ? () => setActs(acts === a.id ? null : a.id) : (replyAct ?? openAct);
              const face = (
                <>
                  <span className="t1">{name}</span>
                  <span className={`st${a.running ? " run" : ""}`}>
                    {a.running && <i className="ew-live" aria-hidden />}
                    {awayTime(a, now)}
                  </span>
                  <span className="t2">
                    <span className="ew-src">
                      <SourceIcon source={a.source} size={12} />
                      {a.place ? `${src} ${a.place}` : src}
                    </span>
                    {press && <span className="ew-chev" aria-hidden />}
                  </span>
                </>
              );
              return (
                <li key={a.id} data-testid="where-row" data-session={a.id}>
                  {press ? (
                    <button
                      type="button"
                      className="ew-ss link"
                      aria-expanded={both ? acts === a.id : undefined}
                      title={hostedRoomId && !replyAct ? tr("rooms.title") : tr(replyAct ? "aw.replyTip" : "pn.openIn", { app: src })}
                      onClick={press}
                    >
                      {face}
                    </button>
                  ) : (
                    <div className="ew-ss" title={tr("pn.readOnly", { app: src })}>
                      {face}
                    </div>
                  )}
                  {both && acts === a.id && (
                    <div className="ew-acts">
                      <button type="button" data-testid="where-reply" onClick={replyAct}>
                        {tr("aw.reply")}
                      </button>
                      <button type="button" data-testid="where-open" onClick={openAct}>
                        {hostedRoomId ? tr("rooms.title") : tr("pn.openIn", { app: src })}
                      </button>
                    </div>
                  )}
                </li>
              );
            }
            const reply = chip && (
              <button
                type="button"
                className="ew-reply"
                data-testid="where-reply"
                title={tr("aw.replyTip")}
                onClick={() => s.setReplyTo(chip, bot.name, bot)}
              >
                {tr("aw.reply")}
              </button>
            );
            const row = (
              <>
                <span className="t1" title={name}>
                  {name}
                </span>
                <span className={`st${a.running ? " run" : ""}`}>
                  {a.running && <i className="ew-live" aria-hidden />}
                  {awayTime(a, now)}
                </span>
                {/* the Reply there button's room in the row's own layout (elsewhere.css), so it never covers text */}
                {reply && (
                  <span className="ew-reply-room" aria-hidden>
                    {tr("aw.reply")}
                  </span>
                )}
                <span className="t2">
                  <span className="ew-src">
                    <SourceIcon source={a.source} size={12} />
                    {a.place ? `${src} ${a.place}` : src}
                  </span>
                  {(link || hostedRoomId) && <span className="ew-go">↗</span>}
                </span>
              </>
            );
            return (
              <li key={a.id} className={reply ? "ew-has-reply" : undefined} data-testid="where-row" data-session={a.id}>
                {hostedRoomId ? (
                  <button
                    type="button"
                    className="ew-ss link ew-ss-btn"
                    title={tr("rooms.title")}
                    onClick={() => s.openRooms(hostedRoomId, { create: false })}
                  >
                    {row}
                  </button>
                ) : link ? (
                  <a
                    className="ew-ss link"
                    href={link}
                    title={tr("pn.openIn", { app: src })}
                    onClick={(e) => {
                      e.preventDefault();
                      void openExternal(link);
                    }}
                  >
                    {row}
                  </a>
                ) : (
                  <div className="ew-ss" title={tr("pn.readOnly", { app: src })}>
                    {row}
                  </div>
                )}
                {reply}
              </li>
            );
          })}
          {sorted.length > SHOW && (
            <li>
              <button type="button" className="ew-more" data-testid="where-more" onClick={() => setAll((v) => !v)}>
                {all ? tr("pn.fewer") : tr("pn.all", { n: sorted.length })}
              </button>
            </li>
          )}
        </ul>
        <div className="ew-note" data-testid="where-note">
          {/* nothing elsewhere yet: no thread to reply to and nothing to open, so the note does not talk about them */}
          {away.length
            ? tr(narrow ? "pn.notePhone" : "pn.note", { bot: bot.display_name, places: sources || tr("pn.slackDiscord") })
            : tr("pn.noteHere", { bot: bot.display_name })}
        </div>
        <div className="ew-sec" data-testid="routines-sec">
          {tr("pn.routines")}
          {known && <span>{routines.length}</span>}
        </div>
        {!known ? null : routines.length === 0 ? (
          <div className="ew-empty">{tr("pn.noRoutines")}</div>
        ) : (
          <ul className="ew-sess" data-testid="routine-list">
            {routines.map((r) => (
              <li key={r.id} className={`ew-ss${r.enabled ? "" : " off"}`} data-testid="routine-row" title={r.schedule}>
                <span className="t1">{r.name}</span>
                <span className="st">{nextRun(r, now)}</span>
                <span className="t2">
                  <span className="ew-src">{cadence(r.schedule)}</span>
                  {r.last_status && isFailure(r.last_status) && <span className="st bad">{tr("pn.lastRun", { status: statusText(r.last_status) })}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="ew-sec" data-testid="details-tools-sec">
          {tr("pn.tools")}
        </div>
        <div className="pn-actions" style={{ padding: narrow ? "0 12px 6px" : "0 16px 8px", gap: narrow ? 4 : undefined }} data-testid="details-tools">
          <button
            type="button"
            className={`pn-btn${tool === "session" ? " on" : ""}`}
            aria-expanded={tool === "session"}
            onClick={() => setTool((cur) => (cur === "session" ? null : "session"))}
            data-testid="details-tool-session"
          >
            {tr("ctx.btw")}
          </button>
          <button
            type="button"
            className={`pn-btn${tool === "rollback" ? " on" : ""}`}
            aria-expanded={tool === "rollback"}
            onClick={() => setTool((cur) => (cur === "rollback" ? null : "rollback"))}
            data-testid="details-tool-rollback"
          >
            {tr("pn.rollback")}
          </button>
          <button
            type="button"
            className={`pn-btn${tool === "subagents" ? " on" : ""}`}
            aria-expanded={tool === "subagents"}
            onClick={() => setTool((cur) => (cur === "subagents" ? null : "subagents"))}
            data-testid="details-tool-subagents"
          >
            {tr("pn.subagents")}
          </button>
          <button
            type="button"
            className={`pn-btn${tool === "desktop" ? " on" : ""}`}
            aria-expanded={tool === "desktop"}
            onClick={() => setTool((cur) => (cur === "desktop" ? null : "desktop"))}
            data-testid="details-tool-desktop"
          >
            {tr("desk.title")}
          </button>
        </div>
        {open && tool === "session" && <SessionToolsBar key={JSON.stringify([bot.name, s.ui.thread])} bot={bot} session={s.ui.thread ?? undefined} inline />}
        {open && tool === "rollback" && <RollbackTab bot={bot} />}
        {open && tool === "subagents" && <SubagentsTab bot={bot} />}
        {open && tool === "desktop" && <BotDesktopCard bot={bot} />}
      </div>
    </div>
  );
}
