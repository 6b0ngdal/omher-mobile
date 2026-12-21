// The whole app view model: one reducer, one store, one React hook. UI nodes only read this and call
// its actions; they never edit this file.
import { tabPicked } from "./panelChoice";
import { SESSIONS_ENTRY } from "../sessions/entry";
import { afterRespond, type Sending } from "../chat/cards/askPhase";
import { useSyncExternalStore } from "react";
import { BridgeClient, replyUnconfirmed, type BridgeStatus } from "../lib/bridge";
import { readStored, saveStored } from "../lib/storage";
import { createNoteGate, noteFor, sessionNote, sessionRings, showNote, watchMissedNote, windowWatched, type SessionNote } from "../lib/notify";
import { notificationSession, onNotificationBot, onNotificationSession, phoneNotice } from "../lib/notifyClick";
import { appSounds, soundFor, type SoundBoard } from "../lib/sounds";
import { promptText } from "../chat/parts/attachFiles";
import { COMPUTER_TOOL, computerLine } from "../chat/activity/computerSteps";
import { browserLine, isBrowserSentence } from "../chat/activity/browserSteps";
import { liveVerb } from "../chat/activity/verbs";
import { liveStepLabel } from "../chat/activity/groups";
import { findTokens, toWire } from "../chat/parts/skillTokens";
import { forBots, parseResume, peerRecoveryBot, RESUME_KEY, type ResumeSnap } from "../app/resume";
import { appendTextToDraft, draftText, getDraft, MAX_HELD_ITEMS, putPlanDraft, saveDraft, type SavedDraft } from "../app/drafts";
import type { HeldOffsets } from "../app/draftEdits";
import { maskSecrets } from "../lib/secrets";
import { randomId } from "../lib/randomId";
import type { BotMessage } from "../chat/offlineOutbox";
import { phonePage, remoteOnly } from "../app/remote";
import { NARROW_QUERY } from "../app/narrow";
import { openModelPicker } from "../lib/modelPickerEvent";
import { moveInSidebar } from "./order";
import { setPagePalette } from "../theme/pagePalette";
import { lang, LANG_KEY, loadLang, readLang, setLang, t as tr, type Key, type Lang } from "../i18n";
import type {
  PlatformsRead,
  Away,
  LinkPlaces,
  ApprovalChoice,
  Bot,
  BotReady,
  BridgeEvent,
  EventOf,
  ChatOpenResult,
  ClarifyAnswers,
  ClarifyQuestion,
  HelloResult,
  FolderOpenResult,
  FolderResumeResult,
  FolderGitState,
  ModelCurrent,
  ModelOptions,
  ReplyRef,
  Routine,
  BotInfo,
  BotPage,
  TerminalRun,
  Worktree,
  UsageResult,
  WorktreeDiff,
  MediaFile,
  SubagentState,
  AskSubagent,
  AttachKind,
  AttachResult,
  AccountCli,
  AccountGroup,
  QuotaWatchConfig,
  TermQueueItem,
  SystemTelemetry,
  Skill,
  SlashCommand,
  Automation,
  CatalogResult,
  InspectResult,
  OpMap,
  PluginRow,
  AppRun,
  ComputerDriverRun,
  ComputerStatus,
  ComputerToggle,
  BackupChain,
  BackupSet,
  VoiceInfo,
  VoiceSpeech,
  FilesTreeResult,
  FilesSearchResult,
  FilesReadResult,
  FilesWriteResult,
  DiffExtMode,
  ExtendedDiffResult,
  GitLogResult,
  PrViewResult,
  PrCheckLogResult,
  PrThreadsResult,
  PrMergeResult,
  DiffFile,
  PlanItem,
  Msg,
  LostTurn,
  BotIncoming,
  ProcessDone,
} from "../lib/protocol";
import type { AgentRunSummary, CliAgent, NodePr, RunDetail } from "../lib/runs";
import type { KanbanBoardRead } from "../lib/kanbanBoard";
import { firstWords, hideSplitBlocks, threadEvent, threadKey, type ThreadOps, type ThreadRow } from "../threads/types";
import { doneOf, sleptFor, type LastDone } from "./workStatus";

export type PanelTabId = "details" | "terminal" | "schedule" | "worktrees" | "diff" | "pr" | "files" | "runs" | "needs" | "her";
export type SessionPanelTabId = "details" | "terminal" | "worktrees" | "diff" | "pr" | "files" | "runs";
const SESSION_PANEL_TABS: readonly SessionPanelTabId[] = ["details", "terminal", "worktrees", "diff", "pr", "files", "runs"];
export function normalizeSessionTab(tab: PanelTabId): SessionPanelTabId {
  return (SESSION_PANEL_TABS as readonly string[]).includes(tab) ? (tab as SessionPanelTabId) : "runs";
}

// ---- view model types -----------------------------------------------------------------------

export interface Step {
  id: string;
  name: string;
  detail: string;
  startedAt: number; // ms
  endedAt?: number; // ms
  reportedMs?: number;
  ok?: boolean;
  /** Still running when the person pressed Stop (`ok` false, `endedAt` the Stop). */
  stopped?: boolean;
  /** A stopped step the agent later said it finished (Codex runs a command on after Stop): how it ended and when. */
  late?: { ok: boolean; endedAt: number; ms: number };
  /** delegate_task: the dag parts this call handed out (one plain line each in the activity details). */
  dag?: { run: string; node: string }[];
  /** computer_use: Hermes' action (click, capture, type…); `detail` is then the app (rule 52). */
  action?: string;
  /** terminal: the `# comment` its command starts with, as the bridge read it (masked, one line): the step's title. */
  label?: string;
  /** A file edit's change, per file (SESSIONS agents), for the step's diff view. */
  diff?: DiffFile[];
  /** Read back from a record with no later timestamp (a child's session): its length is unknown, none is shown. */
  untimed?: boolean;
  /** A failed step's reason (rule 57): the end of its result, masked and clipped by the bridge; in memory only.
   *  `errorCut`: earlier text was left out. */
  error?: string;
  errorCut?: boolean;
  /** The step's `error` was dropped: only the newest ERRORS_KEPT failed steps of a chat keep theirs. */
  errorDropped?: boolean;
}

export interface Turn {
  id: string;
  startedAt: number; // ms
  endedAt?: number; // ms
  outcome?: "done" | "interrupted" | "ended" | "error";
  error?: string;
  /** Latest tool text ("Reading gateway.log") or status text. */
  status: string;
  steps: Step[];
  skills: string[];
  /** Answer text streamed so far (cleared when the final `message` lands). */
  streaming: string;
  /** Where the current answer segment starts in `streaming`, after sealed progress or the latest tool call. */
  cut?: number;
  /** Last progress note since the latest tool started (may be a clarify preface or a previewed final). */
  lastProgress?: string;
  /** The first message the person sent while this turn's answer was already showing: the answer stays above it
   *  (it was read under the answer being written, and is answered next). A message sent before any of the answer
   *  showed is folded into this turn by Hermes (steer), so the answer lands after it as usual. */
  before?: string;
  /** The fan-outs (delegate_task children) this turn started, as Hermes' subagent events tell them. */
  fanouts?: Fanout[];
  /** The agent's own todo list as it last stood in this turn (SESSIONS agents). */
  plan?: PlanItem[];
  /** What the agent thought, when it sends the text (SESSIONS agents); at most THINKING_MAX characters. */
  thinking?: string;
  /** The words written between the last tool call and a `clarify` ask: the question's context, which the cut below
   *  would otherwise drop. Held until the ask arrives, then kept as its own row above the card. */
  askNote?: string;
  /** Ended here because the bridge went away, not by Hermes: the chat's next read says how it really ended. */
  connLost?: boolean;
  replacedByStart?: boolean;
}

/** One subagent of a fan-out, as its latest event left it. */
export interface SubagentRow {
  id: string;
  index: number;
  goal: string;
  /** Which agent reported it (a session's CLI) and its name or type, when the agent gives them. */
  agent?: string;
  name?: string;
  /** Its recent steps, oldest first (at most SUB_STEPS): what the row shows when opened. A file edit carries its
   *  change per file. */
  steps?: { tool?: string; text: string; diff?: DiffFile[] }[];
  model?: string;
  dag?: { run: string; node: string };
  state: SubagentState;
  tool?: string;
  step?: string;
  summary?: string;
  /** Its own run time when it ended (Hermes'), else counted from `startedAt`. */
  seconds?: number;
  startedAt: number; // ms
  endedAt?: number; // ms
  /** When its last event came (ms): a row still out that nothing moved for a while reads as quiet. */
  lastAt?: number;
}

/** One fan-out of a turn: the children of one delegate_task call. */
export interface Fanout {
  /** The delegation id once Hermes names it; until then a local key. */
  key: string;
  delegation?: string;
  count: number;
  startedAt: number; // ms
  /** When its last event came (ms): a fan-out no event moved for a while is not shown as running. */
  updatedAt: number;
  subs: SubagentRow[];
}

/** Timeline items. `ts` is seconds since epoch so chat rows and away lines sort together. */
export type MessageItem = {
  kind: "user" | "assistant";
  id: string;
  ts: number;
  text: string;
  /** assistant rows only: the answer to an automation's delivered result, drawn under a "Watch · <name>" line. */
  watch?: { name: string; ts: number };
  /** Finalized with only interim text; keep the note's passive rendering. */
  previewOnly?: boolean;
  /** assistant rows only: the answer to a `/usage` or `/status` the person ran while a turn ran (`chat.command`),
   *  drawn under that command's line. It is no answer of the turn: the typing bubble, the reply quote and the face of
   *  the answer still being written look past it. */
  command?: string;
  /** user rows only: the send failed (text of the bridge error). */
  error?: string;
  /** user rows only: sent while a turn ran, and the agent has not taken it yet (`queued`), or Stop threw it away
   *  before the agent read it (`dropped`). */
  wait?: "queued" | "dropped";
  /** user rows only (a bot's main chat or thread): Hermes has it in its own queue and has not started it, because a
   *  turn before it was lost when Hermes stopped mid-turn (`Chat.lost`). It runs once that turn is discarded; until
   *  then it reads "Waiting", never "Read". */
  waiting?: boolean;
  /** user rows only (a bot's main chat): typed while a turn ran, so omher holds it and sends it when the turn ends
   *  (steer queue). Not sent to Hermes yet. */
  held?: boolean;
  /** user rows only, with `held`: typed while a turn runs and being steered into it (messenger style: the bot keeps
   *  working and takes it in). It reads as a plain sent message; a refused or unanswered steer drops this and the
   *  row waits, sent after the turn. */
  autoSteer?: boolean;
  /** user rows only: steered into the running turn (Hermes' `session.steer`) instead of sent as a new turn. */
  steered?: boolean;
  /** Queued is only buffered, not proof of consumption: keep it recoverable until the CLI receipt settles. */
  steerPending?: boolean;
  /** Random store prefix and monotonically increasing attempt number. Only for receipt correlation. */
  steerRef?: string;
  /** A receipt returned this row unread; a late queued reply must not undo its held fallback. */
  steerLeftover?: boolean;
  /** user rows only: the input id `chat.send` answered for it (a split task card names its message by this id). */
  inputId?: string;
  /** A mobile submission awaits its own receipt. A turn in a reset chat can start before its refusal arrives. */
  sendHistoryId?: string;
  /** Keep an in-flight message in draft recovery until its own send is acknowledged. */
  recoverUntilAck?: true;
  heldDuplicate?: true;
  /** user rows only: the bot has it (chat.send went through, its turn started, or Hermes queued the steer), at this
   *  time (ms); 0 when the time is not known. Messenger-style "Read" under the person's last message. A send that
   *  failed, a refused or uncertain steer, or one the turn dropped unread never carries it. */
  readAt?: number;
  /** user rows only, with `steered`: the first line the bot wrote after reading it (the note before its next tool
   *  call, or the answer), so the person sees how it took the steer. */
  steerReply?: string;
  /** user rows only (held): a steer whose answer never came back (the bridge dropped, the bot went offline, a
   *  timeout). Hermes may have taken it, so it is never sent again on its own. */
  steerUnknown?: boolean;
  /** user rows only, with `steerUnknown`: steered in, then Stop ended the turn before it read the text
   *  (Hermes drops an unread steer then): not used, and never sent again on its own. */
  steerUnused?: boolean;
  /** user rows only: sent with "Reply there" (where the person pointed the bot). */
  reply?: { source: string; label: string };
  /** user rows only: files sent with it, shown from the local copies (never read back). */
  files?: SentFile[];
  /** user rows only: the prompt text actually sent when it differs from `text` (files add `@file:` refs). */
  sent?: string;
  /** user rows only: the skills its `$name` tokens called, drawn as pills in the bubble. */
  skills?: string[];
};

/** A file the person sent, as their own bubble shows it. `url` is a blob URL for pictures and video. */
export interface SentFile {
  name: string;
  size: number;
  kind: "image" | "video" | "file";
  url: string | null;
}

/** One file to send: the Hermes attach call it takes, its bytes, and how the bubble shows it. */
export interface OutFile extends SentFile {
  attach: AttachKind;
  read: () => Promise<string>;
}
export type ActivityItem = { kind: "activity"; id: string; ts: number; turn: Turn };
/** Why an ask stopped waiting without an answer from omher: the gateway timed it out, withdrew it, or it was
 *  answered somewhere else (another Hermes window, Slack). */
export type AskExpiry = "timeout" | "cancelled" | "resolved" | "uncertain" | "gone";
export type ApprovalItem = {
  kind: "approval";
  id: string;
  ts: number;
  request_id: string;
  title: string;
  command: string;
  choices: ApprovalChoice[];
  denyStopsTurn?: boolean;
  network?: boolean;
  /** The folder the command runs in, when the agent says. */
  cwd?: string;
  /** The plan the agent asks to start on (plan mode), as markdown. */
  plan?: string;
  /** Asked inside a subagent: which one. */
  subagent?: AskSubagent;
  /** Asked while no turn ran in a coding-agent session (a background subagent after the turn's end): no turn's end
   *  closes it. */
  outside?: boolean;
  turnId?: string;
  resolved?: ApprovalChoice;
  revision?: number;
  delivery?: Sending<ApprovalChoice>;
  expired?: AskExpiry;
};
export type ClarifyItem = {
  kind: "clarify";
  id: string;
  ts: number;
  request_id: string;
  question: string;
  choices?: string[];
  /** Several picks allowed (single question). */
  multi?: boolean;
  /** An interview: every question of the ask (2-5), answered in one card. */
  questions?: ClarifyQuestion[];
  subagent?: AskSubagent;
  outside?: boolean;
  turnId?: string;
  answer?: string;
  /** Interview answers per question id (null = skipped). */
  answers?: ClarifyAnswers;
  expired?: AskExpiry;
  revision?: number;
  delivery?: Sending<string>;
  /** An interview's answers so far, the same in the chat card and the Needs-you panel: each question's pick, and the
   *  questions the panel's steps closed (folded to "question → answer"). */
  draft?: ClarifyDraft;
};
/** One question's pick: chosen labels plus an optional typed "Other" (chat/cards/answers.ts reads it back). */
export interface ClarifyPick {
  chosen: string[];
  other: string;
}
export interface ClarifyDraft {
  picks: Record<string, ClarifyPick>;
  done: string[];
}
export type RoutineItem = {
  kind: "routine";
  id: string;
  ts: number;
  routine_id: string;
  name: string;
  status: string;
  /** Failed runs of this routine folded into this one line, back to back with nothing between them (1 = this run). */
  count?: number;
  /** The first of those runs (`ts` is the latest). */
  since?: number;
};
/** A card for an automation the bot made from this chat (`routine.added`): what, when, where it delivers. */
export type RoutineAddedItem = {
  kind: "routineAdded";
  id: string;
  ts: number;
  routine_id: string;
  name: string;
  schedule: string;
  next_run_at: number | string | null;
  deliver: string;
  origin: { platform: string; place: string } | null;
};
/** A card for a plugin the bot installed from this chat (`plugin.added`). */
export type PluginAddedItem = { kind: "pluginAdded"; id: string; ts: number; name: string; title: string; tools: number; hooks: number };
/** omher set up its Slack briefing for this bot: one gray line, once per bot, with Turn off (the job's pause). */
export type BriefNoticeItem = { kind: "briefNotice"; id: string; ts: number; bot: string };
/** One quiet line from omher itself (e.g. "Switched to Claude #2 (limit on #1)"); never sent to the bot. `detail`: a
 *  second line under it; `notice: "fallback"`: Hermes switched the turn to a backup model (rule 71), kept in the page
 *  only, gone after a reload; `text` is then Hermes' own line, and the title is omher's, translated when shown. */
export type SystemItem = { kind: "system"; id: string; ts: number; text: string; detail?: string; notice?: "fallback" };
/** Hermes' public mid-turn commentary, not part of the answer or the saved message history. */
type ProgressItem = { kind: "progress"; id: string; ts: number; text: string; turnId: string; clarifyContext?: boolean };
/** "→ thread: <title>" under a main-chat answer: the bot opened `thread` (or the person sent a message there). */
export type ThreadLinkItem = { kind: "threadLink"; id: string; ts: number; bot: string; thread: string; title: string };
/** "Send this to <title>?" under a main-chat answer whose bot thought the person's message belongs in `thread`.
 *  `text` is that message; nothing is sent until Send there. `done`: what the person chose. `error`: the send was
 *  refused; `openError`: the thread could not be opened first, so nothing was sent (Send there tries again). */
export type ThreadRouteItem = {
  kind: "threadRoute";
  id: string;
  ts: number;
  bot: string;
  thread: string;
  title: string;
  text: string;
  done?: "sent" | "kept";
  error?: string;
  openError?: string;
};
/** A bot's message to a teammate (`message_agent`, BOUNDARY rule 59), as a card under its step: whom to (`target` as
 *  the bot wrote it, `targetBot` the profile when it is one of this computer's bots), what it says and what it expects
 *  back. `ack` is Hermes' status when the call returned (`queued`; `failed` when nothing was sent, with Hermes' short
 *  `reason`; `ambiguous` when it may not have been delivered), `noWake` an ack after which no completion can wake the
 *  sender, `failed` a step that ended in error, `result` the delivery's outcome once its wake came (or the history said
 *  it; status "" when it came back in a shape the bridge does not read). */
export type BotAskItem = {
  kind: "botAsk";
  id: string;
  ts: number;
  target: string;
  targetBot?: string;
  message: string;
  expectsReply: boolean;
  expecting?: string;
  delivery?: string;
  ack?: string;
  reason?: string;
  noWake?: boolean;
  failed?: boolean;
  result?: { status: string; reply?: string; reason?: string };
};
/** Where the wake of a bot's delivery came in (rule 59): one quiet line ("<Target> answered") before the bot's
 *  follow-up answer, never the notification's text. */
export type BotReplyItem = { kind: "botReply"; id: string; ts: number; delivery: string; status: string; target?: string; targetBot?: string };
/** A teammate's message to this bot (rule 59): drawn as a message from that bot, never as the person's. */
export type BotInItem = {
  kind: "botIn";
  id: string;
  ts: number;
  delivery: string;
  fromName: string;
  fromHandle: string;
  fromBot?: string;
  text: string;
  expectsReply: boolean;
  expecting?: string;
};
/** Background processes of the bot finished (rule 59): one quiet line, never a command or an output. `quiet`: the
 *  turn it opened said nothing new (already reported); `times`: that many such lines in a row, folded into this one. */
export type ProcessDoneItem = { kind: "processDone"; id: string; ts: number; times?: number } & ProcessDone;
/** A thread's first row when the bot opened it from its main chat: the task it handed over (the bot's, drawn as its
 *  card on the left, never the person's bubble) and the person's own words there (`asked`). */
/** `askedId` / `askedInput`: the main-chat message `asked` quotes (Hermes' row id, the input id it was sent with);
 *  `parent`: the main chat's stored id. Only from omher's record (bridge `split_task`), never guessed from words. */
export type SplitTaskItem = { kind: "splitTask"; id: string; ts: number; task: string; asked?: string; askedId?: string; askedInput?: string; parent?: string };
const TEAMMATE_KINDS: ReadonlySet<ChatItem["kind"]> = new Set(["botAsk", "botReply", "botIn", "processDone", "splitTask"]);

export type ChatItem =
  | MessageItem
  | ActivityItem
  | ApprovalItem
  | ClarifyItem
  | RoutineItem
  | RoutineAddedItem
  | PluginAddedItem
  | SystemItem
  | ProgressItem
  | BriefNoticeItem
  | ThreadLinkItem
  | ThreadRouteItem
  | BotAskItem
  | BotReplyItem
  | BotInItem
  | ProcessDoneItem
  | SplitTaskItem;
export type TimelineItem = ChatItem;

/** The chat key of the bot a teammate message names (`ref`, a profile as the bridge that read it knows it), when that
 *  bot is in the sidebar's list of bots: a bot on another computer names its own computer's profiles, so they are
 *  read under the same `<peer>:` as the chat (rule 31). null for a bot omher does not have. */
export function teammateKey(bots: Bot[], chatBot: string, ref?: string): string | null {
  if (!ref) return null;
  const peer = bots.find((b) => b.name === chatBot)?.host?.peer;
  const key = peer ? `${peer}:${ref}` : ref;
  return bots.some((b) => b.name === key) ? key : null;
}

/** `uncertain`: it may not have been delivered; `partial`: some of the bots it was to did not get it; `noWake`: sent,
 *  and no reply will come back to wake the sender; `back`: the wake came in a shape the bridge does not read (the bot's
 *  own answer after it says how it went). */
export type BotAskState = "sent" | "working" | "answered" | "failed" | "expired" | "uncertain" | "partial" | "noWake" | "back";
/** Hermes' delivery statuses that mean the teammate had not answered when the wait ended (tools/bot_mode_dm_outcome.py). */
const DELIVERY_NOT_YET = new Set(["queued", "claimed", "pending"]);
/** How near the teammate's turn starts to the moment its chat took the message, for that turn to be the one answering it. */
const ASK_TURN_SLACK_MS = 5_000;

/** How a bot's message to a teammate stands: by its delivery's outcome once that came; failed when nothing was sent
 *  or the call itself failed; uncertain when Hermes cannot say it was delivered; noWake when no reply can come back;
 *  working while the teammate's own main chat (`target`, when omher has that bot) runs the turn that began when this
 *  delivery reached it (never a later turn, such as one the person started there); sent until then. */
export function botAskState(it: BotAskItem, target?: Chat): BotAskState {
  if (it.result) {
    const s = it.result.status;
    return s === "settled" ? "answered" : s === "" ? "back" : s === "ambiguous" ? "uncertain" : DELIVERY_NOT_YET.has(s) ? "expired" : "failed";
  }
  // Hermes' word on the send first: a result that may have been delivered is also a failed step (it holds an `error`)
  if (it.ack === "failed") return "failed";
  if (it.ack === "ambiguous") return "uncertain";
  if (it.ack === "partial") return "partial";
  if (it.failed) return "failed";
  if (it.noWake) return "noWake";
  const reached = it.delivery ? target?.items.find((i): i is BotInItem => i.kind === "botIn" && i.delivery === it.delivery) : undefined;
  if (reached && target?.turn && Math.abs(target.turn.startedAt - reached.ts * 1000) <= ASK_TURN_SLACK_MS) return "working";
  return "sent";
}

/** A history row that is no message (rule 59) as its timeline item, or null when the bridge's row is not one. */
function teammateItem(m: Msg): ChatItem | null {
  if (m.kind === "bot_ask" && m.bot_ask) {
    const a = m.bot_ask;
    return {
      kind: "botAsk",
      id: m.id,
      ts: m.ts,
      target: a.target,
      ...(a.target_bot ? { targetBot: a.target_bot } : {}),
      message: a.message,
      expectsReply: a.expects_reply !== false,
      ...(a.expecting ? { expecting: a.expecting } : {}),
      ...(a.delivery_id ? { delivery: a.delivery_id } : {}),
      ...(a.status && !a.final ? { ack: a.status } : {}),
      ...(a.reason && !a.final ? { reason: a.reason } : {}),
      ...(a.wake === false ? { noWake: true } : {}),
      ...(a.final ? { result: { status: a.status ?? "", ...(a.reply ? { reply: a.reply } : {}), ...(a.reason ? { reason: a.reason } : {}) } } : {}),
    };
  }
  if (m.kind === "bot_reply" && m.bot_reply) {
    const r = m.bot_reply;
    return {
      kind: "botReply",
      id: m.id,
      ts: m.ts,
      delivery: r.delivery_id,
      status: r.status,
      ...(r.target ? { target: r.target } : {}),
      ...(r.target_bot ? { targetBot: r.target_bot } : {}),
    };
  }
  if (m.kind === "bot_in" && m.bot_in) return botInItem(m.id, m.ts, m.bot_in);
  if (m.kind === "process_done" && m.process_done) return processDoneItem(m.id, m.ts, m.process_done);
  if (m.kind === "split_task" && m.split_task?.task) {
    const t = m.split_task;
    return {
      kind: "splitTask",
      id: m.id,
      ts: m.ts,
      task: t.task,
      ...(t.asked ? { asked: t.asked } : {}),
      ...(t.asked_id ? { askedId: t.asked_id } : {}),
      ...(t.asked_input ? { askedInput: t.asked_input } : {}),
      ...(t.parent ? { parent: t.parent } : {}),
    };
  }
  return null;
}

function processDoneItem(id: string, ts: number, d: ProcessDone): ProcessDoneItem {
  return {
    kind: "processDone",
    id,
    ts,
    state: d.state,
    ...(typeof d.exit === "number" ? { exit: d.exit } : {}),
    ...(d.subagent ? { subagent: true } : {}),
    ...(typeof d.count === "number" && d.count > 1 ? { count: d.count, failed: typeof d.failed === "number" ? d.failed : 0 } : {}),
    ...(d.quiet ? { quiet: true } : {}),
  };
}

/** Runs of background completions whose turns said nothing new, folded: each run is its first line, `times` long, with
 *  the newest end state. Anything between two of them (a message, a turn that worked) ends the run. */
export function foldQuietWakes(items: ChatItem[]): ChatItem[] {
  let out: ChatItem[] | null = null;
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    const prev: ChatItem | undefined = out ? out[out.length - 1] : items[k - 1];
    if (it.kind === "processDone" && it.quiet && prev?.kind === "processDone" && prev.quiet) {
      out ??= items.slice(0, k);
      out[out.length - 1] = { ...it, id: prev.id, ts: prev.ts, times: (prev.times ?? 1) + (it.times ?? 1) };
    } else if (out) out.push(it);
  }
  return out ?? items;
}

/** A turn a background completion opened ended saying nothing new (`turn.end` quiet): its line reads already
 *  reported, the turn's activity row goes when it did no work, and a run of such lines folds into one. */
function quietWake(c: Chat, turnId: string, worked: boolean): Chat {
  const at = c.items.findIndex((i) => i.kind === "activity" && i.id === turnId);
  if (at < 0) return c;
  let line = -1;
  for (let k = at - 1; k >= 0; k--) {
    const i = c.items[k];
    if (i.kind === "processDone") {
      line = k;
      break;
    }
    if (i.kind !== "botReply") break;
  }
  if (line < 0) return c;
  const items = c.items
    .map((i, k) => (k === line && i.kind === "processDone" ? { ...i, quiet: true } : i))
    .filter((_, k) => worked || k !== at);
  return withItems(c, foldQuietWakes(items));
}

function botInItem(id: string, ts: number, b: BotIncoming): BotInItem {
  return {
    kind: "botIn",
    id,
    ts,
    delivery: b.delivery_id,
    fromName: b.from_name,
    fromHandle: b.from_handle,
    ...(b.from_bot ? { fromBot: b.from_bot } : {}),
    text: b.text,
    expectsReply: b.expects_reply !== false,
    ...(b.expecting ? { expecting: b.expecting } : {}),
  };
}

/** `item` at the running answer's place (answerSlot), unless the chat already has an item of that id. */
function withItemAtSlot(c: Chat, item: ChatItem): Chat {
  if (c.items.some((i) => i.id === item.id)) return c;
  const slot = answerSlot(c);
  return withItems(c, [...c.items.slice(0, slot), item, ...c.items.slice(slot)]);
}

export interface Chat {
  /** user / assistant / activity / approval / clarify / routine rows in arrival order. */
  items: ChatItem[];
  /** The user/assistant subset of `items`, as plain messages. */
  messages: { id: string; role: "user" | "assistant"; text: string; ts: number }[];
  turn: Turn | null;
  lastTurn: Turn | null;
  model: string;
  provider: string;
  reasoning: string;
  /** What the route sends for `reasoning` when Hermes says so (`reasoning_wire`); "" when it does not. */
  reasoningWire: string;
  /** A thread's chat only: the levels its own route sends (`thread.open`, a `chat.set_model` on it). A thread can
   *  run another model than the bot's main chat, whose levels are `models[bot].reasoning_levels`. */
  reasoningLevels?: string[];
  loaded: boolean;
  sessionId: string | null;
  /** `botHostKey` of the owner when this chat was opened. */
  host?: string;
  /** Set when a same-named bot moved to another host; blocks sends and forces a clean re-open before use. */
  hostChanged?: boolean;
  /** A fresh identity for each successful open on a bridge that checks the target before submitting. */
  guardedSend?: { conversation: object; historyId?: string };
  /** Null after a live turn, undefined on older bridges. */
  clearVersion?: string | null;
  /** Last successful reset observed on this bridge, independent of ordinary revisions. */
  lastClearId?: string;
  /** Only rows from the last versioned snapshot can be retired by the next one.
   * Optimistic messages and subsequent live events are not part of that snapshot. */
  readRowIds?: ReadonlySet<string>;
  /** A confirmed reset or discard supersedes every read already in flight, including direct opens. */
  historyChange?: object;
  turnSeq: number;
  /** Set when chat.open failed (bot offline, gateway refused); the timeline shows it instead of loading forever. */
  openError?: string | null;
  /** A status that came while no turn ran (Hermes says "Resuming interrupted turn…" just before the turn starts):
   *  never shown on its own; a turn that starts within EARLY_STATUS_MS opens with it. */
  early?: { text: string; at: number } | null;
  /** Steer queue (a bot's main chat): the held user rows' ids in the order they go out (head first). */
  queue?: string[];
  /** The id of a held message just sent whose turn has not started yet: nothing else goes out until it does. */
  pendingTurn?: string | null;
  /** The bridge dropped: the chat is re-read (chat.open) before anything held goes out. */
  stale?: boolean;
  /** The held row being steered right now: nothing goes out until Hermes answers. */
  steering?: string | null;
  /** Rows steered into the running turn that it has not read yet (no tool step ended and no message came since):
   *  a Stop before then makes Hermes drop them, so they are marked not used. */
  steeredUnread?: string[];
  /** The last steered row the turn consumed, waiting for the bot's first words after it: they start at `from` in the
   *  turn's `streaming` and end at its next tool call (or are the answer). */
  steerAck?: { id: string; from: number } | null;
  /** Turns Hermes lost when it stopped mid-turn (a crash or a kill): the chat is paused, and nothing sent to it runs,
   *  until the person discards them (LostTurnBlock). */
  lost?: LostTurn[];
  /** The screenshots of this chat's browser and computer steps (BOUNDARY rule 53) by step id, oldest first, `n` their
   *  arrival order across all chats: at most SHOTS_KEPT here and SHOTS_TOTAL in all, in memory only, so a reopened
   *  chat's steps have none. */
  shots?: { id: string; url: string; n: number }[];
  /** Per-chat, memory only. An ACK owns only the exact edit it submitted. */
  sideDraft?: { text: string };
  sessionTool?: { pending: boolean; message?: string };
  /** Latest non-blocking `/btw` side-question answer received for this chat (`btw.answer`, rule 86). */
  btw?: { taskId: string; question: string; text: string; error: string; ts: number };
  /** How the last turn ended, for the done mark (workStatus.ts): unset for a quick reply with no steps. */
  lastDone?: LastDone;
  /** When the running turn last heard any bridge event (ms), for stall detection (workStatus.ts `isStalled`). */
  lastEventAt?: number;
  /** The running turn was found on a read (a reconnect), so which step runs is not known: not quiet until its first
   *  event. */
  stepsUnknown?: boolean;
}

/** The composer's "Reply there" chip: a thread elsewhere the next message points the bot at. */
export interface ReplyChip {
  /** Its bot alias moved. Keep the choice visible until the person removes or replaces it. */
  moved?: true;
  session_id: string;
  source: string;
  /** "#og-dev" (or the source name when the place is unknown). */
  place: string;
  kind: "thread" | "channel";
}

export type Theme = "system" | "dark" | "light";
/** Colour set for bubbles, links and the accent points (send, badges, live dots). The logo never changes.
 *  "hermes" is the one set that also changes the surfaces, the text and the corners (theme/tokens.css). */
export type Palette = "omh" | "graphite" | "ocean" | "forest" | "sunset" | "rose" | "hermes";
/** soft = both sides in tinted bubbles (default); solid = your bubble in the accent colour; open = the bot
 *  writes on the page and only your messages are bubbles. */
export type BubbleStyle = "soft" | "solid" | "open";
export const BUBBLE_STYLES: BubbleStyle[] = ["soft", "solid", "open"];
export type TextSize = "small" | "medium" | "large";
export interface Look {
  palette: Palette;
  bubbles: BubbleStyle;
  text: TextSize;
  /** The Plans panel's blobs in the empty room under a short plan (runs/PanelBlobs.tsx). On unless turned off. */
  blobs: boolean;
}
export const PALETTES: Palette[] = ["omh", "graphite", "ocean", "forest", "sunset", "rose", "hermes"];
export interface Ui {
  panelOpen: boolean;
  panelTab: PanelTabId;
  /** The run the Runs tab shows (a full id, or a dag run name from a chat line); null = the first in its list. */
  runId: string | null;
  /** The side panel is maximised in place: it takes every pixel right of the sidebar and the chat column folds to 0
   *  (still mounted). Closing the panel restores it. */
  panelMax: boolean;
  /** Text put into a bot's composer for the person to edit and send (never sent by omher). */
  draft: { bot: string; text: string; n: number } | null;
  theme: Theme;
  look: Look;
  /** "home" = mobile summary overview; "session" = a terminal session fills the main column. */
  view: "home" | "chat" | "settings" | "session" | "automations" | "plugins" | "apps" | "tasks" | "threads" | "rooms";
  /** Where a page's back arrow (and Settings' ×) returns: the chat, session or home view it was opened from. */
  back: "home" | "chat" | "session";
  /** Automations: the job the detail panel shows (`<bot>:<id>`); Plugins: the bot whose plugins the page shows. */
  automation: string | null;
  /** Automations: the bot the list is filtered to when the page opens (a bot page's "Open in Automations"). */
  automationsBot: string | null;
  pluginsBot: string | null;
  /** Apps: the bot whose apps the page shows. */
  appsBot: string | null;
  /** The UI language (Settings › General › Language), saved as `omher.lang`. */
  lang: Lang;
  settingsPage: string;
  /** Sidebar: bots pinned to the top (in pin order). Saved on this computer. */
  pinned: string[];
  /** The roster: the bots the sidebar lists, in the order they joined (`omher.roster`). null until the first run of
   *  this build has chosen it (seedRoster). Other profiles on this computer join from the sidebar `+`. */
  roster: string[] | null;
  /** The ask card to scroll to and focus (set by the Needs-you strip and ⌘J); `seq` re-triggers the same one. */
  focusAsk: FocusAsk | null;
  session: string | null;
  /** The thread under `selectedBot` the main column shows (`view` "chat"); null = the bot's main chat. */
  thread: string | null;
  /** Hosted Multi-Bot Room selected when `view` is "rooms". */
  roomId: string | null;
  /** Whether the Create Room card is open inside `view` "rooms". */
  roomsCreating: boolean;
}

export interface FocusAsk {
  bot: string;
  id: string;
  seq: number;
}

// Object identity binds the receipt to this attempt. Only the text belongs in a reload draft.
interface ArchiveTicket {
  key: string;
  draft: string;
}

export interface AppState {
  conn: BridgeStatus;
  connectionId: number;
  /** One-time upgrade-attested local phone owner scope for the current open socket only. */
  ownerScope: string | null;
  /** True once the current open socket's one-time owner-scope check has settled (or is not opted-in). */
  ownerScopeSettled: boolean;
  hello: HelloResult | null;
  lastError: string | null;
  bots: Bot[];
  /** The bot list has come back from the bridge at least once (`bots.list`); until then an empty `bots` says nothing. */
  botsRead: boolean;
  selectedBot: string | null;
  chats: Record<string, Chat>;
  /** Local identity for a main chat's composer, retained even if its transcript is forgotten. */
  mainChatEpochs: ReadonlyMap<string, number>;
  unread: Record<string, number>;
  elsewhere: Record<string, Away[]>;
  routines: Record<string, Routine[]>;
  /** Every bot's automations (`automations.list`, read from each profile's cron/jobs.json); null until read. */
  automations: Automation[] | null;
  /** Hosted Multi-Bot Rooms from Hermes `groups.list` (non-disbanded). */
  rooms: OpMap["rooms.list"]["result"]["rooms"];
  /** Served sibling profiles the gateway can seat in a Multi-Bot Room (`groups.capabilities`). */
  roomsSeatable: string[] | null;
  roomsLoaded: boolean;
  /** Monotonic push counter + affected room ids from bridge `rooms.changed` (Hermes `groups.changed`). */
  roomsChangedSeq: number;
  roomsChangedIds: string[];
  /** Every local bot's messaging platforms (`bots.platforms`, OMH's read-only reader); null until read. */
  platforms: PlatformsRead | null;
  models: Record<string, ModelOptions>;
  /** Per bot: the composer's "Reply there" chip, if any. */
  replyTo: Record<string, ReplyChip | null>;
  /** Per bot: its threads (bridge `thread.list`), newest first; absent until read. */
  threads: Record<string, ThreadRow[]>;
  threadArchives: ReadonlyMap<string, ArchiveTicket | "archived">;
  /** Per bot: oh-my-her's dedicated separate KakaoTalk companion session id (`her.open`), absent until opened. */
  herSession: Record<string, string>;
  ui: Ui;
}

// ---- activity text --------------------------------------------------------------------------


/** "<Verb> <detail>" for a tool call, the verb in the current language (verbs.ts, the step list's own table); an
 *  unknown tool reads as its name with underscores spaced. A
 *  computer_use call reads as its action in the app (`action`, rule 52): "Clicking in Safari"; a browser call as its
 *  label or action (rule 53). */
export function activityText(name: string, detail: string, action?: string): string {
  if (name === COMPUTER_TOOL) return computerLine(action, detail, true);
  if (isBrowserSentence(name)) return browserLine(name, action, detail, true);
  const verb = liveVerb(name);
  const d = (detail ?? "").trim();
  return d ? `${verb} ${d}` : verb;
}

/** The running line for a turn whose latest step is the last of `steps`: its human label (a `# comment` label, or
 *  the run it belongs to, groups.ts) or "<verb> <detail>". */
function stepStatus(steps: Step[]): string {
  const last = steps[steps.length - 1];
  return liveStepLabel(steps) ?? activityText(last.name, last.detail, last.action);
}

/** The status of a turn found running on open, before any event: shown as "Working…" in the current language. */
export const WORKING = "Working…";
/** The status a turn gets from `thinking`, before any tool or status text. */
export const THINKING = "Thinking…";
/** A held message sent whose turn has not started after this long (a command Hermes answered with no turn) no
 *  longer holds the steer queue. */
export const PENDING_TURN_MS = 15_000;
/** `pendingTurn` of a thread the bot just opened (`split:<thread>`): its task's turn is on its way. */
const SPLIT_WAIT = "split:";
/** Steer errors that are a clear refusal (the gateway answered no): the row is sent normally after the turn. Any
 *  other error (disconnected, bot_offline, timeout, internal) leaves it unknown: Hermes may have taken it. */
const STEER_REFUSED = new Set(["gateway_error", "bad_request"]);
/** A chat.steer with no reply after this long: unknown (Hermes may have taken it), the person decides. */
export const STEER_REPLY_MS = 8_000;
/** A message held behind a turn that has said nothing for this long: the chat is read again (its turn.end may have
 *  been lost); when Hermes runs nothing there, the turn ends here and the message goes out. Only while one is held;
 *  each read that finds the turn still running doubles the wait (a long quiet tool call), up to TURN_QUIET_MAX_MS. */
export const TURN_QUIET_MS = 3_000;
export const TURN_QUIET_MAX_MS = 60_000;
/** Far-out dead-link safety net for a chat or thread read (`chat.open` / `thread.open`). The bridge owns read
 *  lifetime (#3281): it coalesces overlapping opens per chat and answers every read with a result or a definite
 *  `timeout` / `lost` / `bot_offline` within its phase budget (gateway attach up to 60 s + serial 30 s RPCs, or
 *  peer forward up to 240 s). The store trusts that answer and only falls back to this safety net if the link
 *  goes completely silent without closing; a late reply after expiry is still dropped. */
export const CHAT_READ_MS = 300_000;
/** The line a chat that was never read shows when its read is given up (click it again to retry). */
const READ_LOST = "no answer from Hermes";
/** How much of a turn's thinking text is kept (the start; the rest is dropped, never shown cut mid-word). */
export const THINKING_MAX = 20_000;

/** A plan as the agent sent it: rows with text, an unknown status read as pending. */
export function parsePlan(items: unknown): PlanItem[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const { text, status } = x as { text?: unknown; status?: unknown };
    if (typeof text !== "string" || !text.trim()) return [];
    const st = status === "in_progress" || status === "completed" ? status : "pending";
    return [{ text, status: st }];
  });
}

// Batched events can arrive closer together than the time the tool actually took.
function stepTiming(s: Step, ms: unknown, now: number) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return { endedAt: now, reportedMs: undefined };
  return { endedAt: Math.min(now, s.startedAt + ms), reportedMs: ms };
}

/** The live text split for display: when it is the latest tool's text, `code` holds its command or path; a step's
 *  human label (stepStatus) stays whole. */
export function liveLabel(t: Turn): { verb: string; code?: string } {
  const status = t.status || WORKING;
  const last = t.steps[t.steps.length - 1];
  if (last && last.detail && last.name !== COMPUTER_TOOL && !isBrowserSentence(last.name) && status === activityText(last.name, last.detail)) {
    return { verb: activityText(last.name, ""), code: last.detail };
  }
  return { verb: status };
}

/** How many step screenshots (rule 53) one chat keeps, and how many all chats and threads keep together, the newest
 *  each time. Each is at most 5 MB (the bridge's SHOT_MAX, about 6.7 MB as base64 text), so however long the sessions
 *  run the page holds at most 16 × 5 MB = 80 MB of screenshot bytes (about 107 MB of base64 text), 40 MB of it in
 *  one chat. */
export const SHOTS_KEPT = 8;
export const SHOTS_TOTAL = 16;
/** The image types the bridge sends a step screenshot as. */
const SHOT_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** A chat's screenshots with one more for step `id` (replacing one it had), numbered `n` in arrival order, the
 *  oldest dropped past SHOTS_KEPT. */
export function keptShots(shots: Chat["shots"], id: string, url: string, n = 0): NonNullable<Chat["shots"]> {
  return [...(shots ?? []).filter((s) => s.id !== id), { id, url, n }].slice(-SHOTS_KEPT);
}

/** Every chat with one more screenshot for step `id` in chat `key`, then the oldest across all chats dropped until
 *  SHOTS_TOTAL remain. */
export function withShot(chats: Record<string, Chat>, key: string, id: string, url: string): Record<string, Chat> {
  const all = Object.values(chats).flatMap((c) => c.shots ?? []);
  const n = all.reduce((m, s) => Math.max(m, s.n), 0) + 1;
  const next = { ...chats, [key]: { ...chats[key], shots: keptShots(chats[key].shots, id, url, n) } };
  const kept = Object.values(next).flatMap((c) => c.shots ?? []);
  if (kept.length <= SHOTS_TOTAL) return next;
  const cut = kept.map((s) => s.n).sort((a, b) => a - b)[kept.length - SHOTS_TOTAL];
  for (const [k, c] of Object.entries(next)) if (c.shots?.some((s) => s.n < cut)) next[k] = { ...c, shots: c.shots.filter((s) => s.n >= cut) };
  return next;
}

/** Whether a running turn has something for its activity line to say: a tool or skill ran, or the bot sent a
 *  status of its own. Before that (only thinking) the chat shows the typing bubble instead of the line. */
/** The part of the answer being written that can be shown already: its whole lines, after the latest tool call,
 *  never a line still being typed and never an open code block (it shows once its closing fence came). Shown in
 *  pieces of whole lines, so the answer grows a line or paragraph at a time instead of word by word. */
export function answerSoFar(t: Turn): string {
  const text = hideSplitBlocks(t.streaming.slice(t.cut ?? 0).replace(/^\s+/, ""));
  const end = text.lastIndexOf("\n");
  if (end < 0) return "";
  const lines = text.slice(0, end).split("\n");
  let keep = lines.length;
  let open = -1;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) open = open < 0 ? i : -1;
  });
  if (open >= 0) keep = open;
  return lines.slice(0, keep).join("\n").trimEnd();
}

export function turnHasActivity(t: Turn): boolean {
  return t.steps.length > 0 || t.skills.length > 0 || !!(t.status && t.status !== THINKING && t.status !== WORKING) || !!t.plan?.length || !!t.thinking;
}

// ---- state helpers --------------------------------------------------------------------------

const emptyChat = (): Chat => ({
  items: [],
  messages: [],
  turn: null,
  lastTurn: null,
  model: "",
  provider: "",
  reasoning: "",
  reasoningWire: "",
  loaded: false,
  sessionId: null,
  turnSeq: 0,
});

const DEFAULT_LOOK: Look = { palette: "omh", bubbles: "soft", text: "small", blobs: true };

/** The stored look; the colour set it names is in force from here on (a terminal's theme reads it). */
function readLook(): Look {
  const look = storedLook();
  setPagePalette(look.palette);
  return look;
}

function storedLook(): Look {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem("omher.look") : null;
    const v = raw ? (JSON.parse(raw) as Partial<Look>) : {};
    return {
      palette: PALETTES.includes(v.palette as Palette) ? (v.palette as Palette) : DEFAULT_LOOK.palette,
      bubbles: BUBBLE_STYLES.includes(v.bubbles as BubbleStyle) ? (v.bubbles as BubbleStyle) : "soft",
      text: v.text === "medium" || v.text === "large" ? v.text : "small",
      blobs: v.blobs !== false,
    };
  } catch {
    return { ...DEFAULT_LOOK };
  }
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The saved roster, or null when this computer has none yet (a fresh install, or omher before the roster). */
function readRoster(): string[] | null {
  const raw = readStored(ROSTER_KEY);
  return raw == null ? null : parseList(raw);
}

export const ROSTER_KEY = "omher.roster";

/** The first roster (no `omher.roster` yet): the bot saved for resume, then the pinned bots that still exist; with
 *  neither, the default profile (else the first bot). Bots the person hid from the old sidebar never enter it. */
export function seedRoster(bots: readonly Bot[], resumeBot: string | null, pinned: readonly string[], hidden: readonly string[], firstPhone = false): string[] {
  const ok = (n: string | null): n is string => !!n && !hidden.includes(n) && bots.some((b) => b.name === n);
  const out: string[] = [];
  for (const n of [resumeBot, ...pinned]) if (ok(n) && !out.includes(n)) out.push(n);
  if (out.length) return out;
  if (firstPhone && ok("default") && ok("omh-tui")) return ["default", "omh-tui"];
  const shown = bots.filter((b) => !hidden.includes(b.name));
  const first = shown.find((b) => b.is_default) ?? shown.find((b) => b.name === "default") ?? shown[0] ?? bots[0];
  return first ? [first.name] : [];
}

function phoneBotName(bot: Bot): Bot {
  if (bot.host) return bot;
  if (bot.name === "default" && bot.display_name === "Hermes") return { ...bot, display_name: "Hermes Agent" };
  if (bot.name === "omh-tui" && ["Omh-tui", "OMH TUI", "omh-tui"].includes(bot.display_name)) {
    return { ...bot, display_name: "Oh My Hermes" };
  }
  return bot;
}

function saveList(key: string, v: string[]): void {
  saveStored(key, JSON.stringify(v));
}

export function readTheme(): Theme {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem("omher.theme") : null;
    if (v === "dark" || v === "light" || v === "system") return v;
  } catch {
    /* no storage */
  }
  return "system";
}

export function initialState(): AppState {
  return {
    conn: "closed",
    connectionId: 0,
    ownerScope: null,
    ownerScopeSettled: false,
    hello: null,
    lastError: null,
    bots: [],
    botsRead: false,
    selectedBot: null,
    chats: {},
    mainChatEpochs: new Map(),
    unread: {},
    elsewhere: {},
    routines: {},
    automations: null,
    rooms: [],
    roomsSeatable: null,
    roomsLoaded: false,
    roomsChangedSeq: 0,
    roomsChangedIds: [],
    platforms: null,
    models: {},
    replyTo: {},
    threads: {},
    threadArchives: new Map(),
    herSession: {},
    ui: {
      panelOpen: false,
      panelTab: "details",
      runId: null,
      panelMax: false,
      draft: null,
      theme: readTheme(),
      look: readLook(),
      view: "chat",
      back: "chat",
      settingsPage: "general",
      pinned: parseList(readStored("omher.pinned")),
      roster: readRoster(),
      focusAsk: null,
      session: null,
      thread: null,
      roomId: null,
      roomsCreating: false,
      automation: null,
      automationsBot: null,
      pluginsBot: null,
      appsBot: null,
      lang: readLang(),
    },
  };
}

function withItems(chat: Chat, items: ChatItem[]): Chat {
  const messages = items
    .filter((i): i is MessageItem => i.kind === "user" || i.kind === "assistant")
    .map((i) => ({ id: i.id, role: i.kind, text: i.text, ts: i.ts }));
  return { ...chat, items, messages };
}

/** Hermes' own switch sentence without its leading warning sign and "Model fallback:" or "Provider fallback:" label
 *  (the same status kind); nothing else is cut. */
export const fallbackDetail = (text: string): string =>
  text.trim().replace(/^⚠️?\s*/u, "").replace(/^(Model|Provider) fallback:\s*/i, "");

/** A row a chat keeps where Hermes switched its turn to a backup model (rule 71), one per switch: Hermes' line and
 *  sentence; the title is translated when the row is shown, so a language change reaches it. */
export const fallbackNotice = (text: string, now: number, n: number): SystemItem => ({
  kind: "system",
  id: `fallback-${now}-${n}`,
  ts: now / 1000,
  text: text.trim(),
  detail: fallbackDetail(text),
  notice: "fallback",
});

/** The person answered a card: the running turn's "Waiting for approval / your answer" goes back to what the turn
 *  was doing (its latest step), or to the plain working line, unless another card still waits. */
function doneWaiting(c: Chat): Chat {
  const t = c.turn;
  if (!t || (t.status !== tr("live.waitApproval") && t.status !== tr("live.waitAnswer"))) return c;
  if (c.items.some((i) => (i.kind === "approval" || i.kind === "clarify") && askOpen(c.items, i))) return c;
  const last = t.steps[t.steps.length - 1];
  return patchTurn(c, (x) => ({ ...x, status: last && last.endedAt === undefined ? stepStatus(t.steps) : "" }));
}

/** The agent took back the person's last message: it and everything after it leave the chat. */
function rewind(c: Chat): Chat {
  let at = -1;
  for (let i = c.items.length - 1; i >= 0; i--) {
    if (c.items[i].kind === "user") {
      at = i;
      break;
    }
  }
  if (at < 0) return c;
  return { ...withItems(c, c.items.slice(0, at)), lastTurn: c.turn ? c.lastTurn : null };
}

/** How long a status that came before its turn still opens that turn (Hermes sends it right before). */
const EARLY_STATUS_MS = 5_000;

const turnId = (bot: string, seq: number) => `${bot}-t${seq}`;

function newTurn(chat: Chat, bot: string, now: number, status = ""): [Chat, Turn] {
  const seq = chat.turnSeq + 1;
  const turn: Turn = { id: turnId(bot, seq), startedAt: now, status, steps: [], skills: [], streaming: "" };
  const item: ActivityItem = { kind: "activity", id: turn.id, ts: now / 1000, turn };
  return [{ ...withItems(chat, [...chat.items, item]), turn, turnSeq: seq }, turn];
}

function patchTurn(chat: Chat, fn: (t: Turn) => Turn): Chat {
  if (!chat.turn) return chat;
  const turn = fn(chat.turn);
  const items = chat.items.map((i) => (i.kind === "activity" && i.id === turn.id ? { ...i, turn } : i));
  return { ...withItems(chat, items), turn };
}

/** Applies `fn` to the turn of activity item `id`, wherever it is (the running turn, the last one, or older). */
function patchTurnById(chat: Chat, id: string, fn: (t: Turn) => Turn): Chat {
  let next: Turn | null = null;
  const items = chat.items.map((i) => (i.kind === "activity" && i.id === id ? { ...i, turn: (next = fn(i.turn)) } : i));
  if (!next) return chat;
  return {
    ...withItems(chat, items),
    turn: chat.turn?.id === id ? next : chat.turn,
    lastTurn: chat.lastTurn?.id === id ? next : chat.lastTurn,
  };
}

const SUB_DONE: SubagentState[] = ["done", "failed", "cancelled"];
/** How many of a subagent's own steps its row keeps. */
export const SUB_STEPS = 8;
export const subagentEnded = (s: Pick<SubagentRow, "state">) => SUB_DONE.includes(s.state);

/** A subagent's steps with the step `ev` names: a new one is added (the oldest dropped past SUB_STEPS); the same
 *  step said again (an edit that has run) takes its final change. */
function withStep(steps: NonNullable<SubagentRow["steps"]>, ev: EventOf<"subagent">): NonNullable<SubagentRow["steps"]> {
  const diff = Array.isArray(ev.diff) ? ev.diff.filter((f) => f && typeof f.path === "string" && Array.isArray(f.lines)) : [];
  const last = steps.at(-1);
  if (last && last.text === ev.step) return diff.length ? [...steps.slice(0, -1), { ...last, diff }] : steps;
  return [...steps, { tool: ev.tool, text: ev.step ?? "", ...(diff.length ? { diff } : {}) }].slice(-SUB_STEPS);
}

/** A subagent event into its fan-out. A fan-out is named by its delegation id once Hermes gives one; the turn that
 *  already shows that delegation takes the event. Otherwise the running turn takes it, and with none running, the
 *  latest turn whose fan-out holds that subagent still out, else the latest turn that ran a delegate_task (a
 *  background fan-out outlives its turn). An event no turn can take (the chat opened afterwards) is left to Plans. */
function withSubagent(chat: Chat, ev: EventOf<"subagent">, now: number): Chat {
  const acts = [...chat.items.filter((i): i is ActivityItem => i.kind === "activity")].reverse();
  const byDeleg = (t: Turn) => !!ev.delegation && !!t.fanouts?.some((f) => f.delegation === ev.delegation);
  const outHere = (t: Turn) => !!t.fanouts?.some((f) => f.subs.some((s) => s.id === ev.id && !subagentEnded(s)));
  const target =
    acts.find((i) => byDeleg(i.turn))?.id ??
    chat.turn?.id ??
    acts.find((i) => outHere(i.turn))?.id ??
    acts.find((i) => i.turn.steps.some((s) => s.name === "delegate_task"))?.id;
  if (!target) return chat;
  return patchTurnById(chat, target, (t) => {
    const fanouts = [...(t.fanouts ?? [])];
    // its fan-out by delegation id; a subagent id is matched only inside a fan-out with no other delegation id
    let fi = fanouts.findIndex(
      (f) => (!!ev.delegation && f.delegation === ev.delegation) || (f.subs.some((s) => s.id === ev.id) && (!f.delegation || !ev.delegation)),
    );
    // a first event names no delegation yet: it joins the newest fan-out still filling with that many children
    if (fi < 0) fi = fanouts.findIndex((f) => !f.delegation && f.count === ev.count && f.subs.length < f.count && !f.subs.some((s) => s.index === ev.index));
    if (fi < 0) {
      fanouts.push({ key: ev.delegation ?? `${t.id}-f${fanouts.length}`, count: ev.count, startedAt: now, updatedAt: now, subs: [] });
      fi = fanouts.length - 1;
    }
    const f = fanouts[fi];
    const old = f.subs.find((s) => s.id === ev.id);
    const ended = SUB_DONE.includes(ev.state);
    const row: SubagentRow = {
      ...(old ?? { id: ev.id, startedAt: now }),
      lastAt: now,
      index: ev.index,
      goal: ev.goal || old?.goal || "",
      state: old && subagentEnded(old) && !ended ? old.state : ev.state,
      ...(ev.model ? { model: ev.model } : {}),
      ...(ev.agent ? { agent: ev.agent } : {}),
      ...(ev.name ? { name: ev.name } : {}),
      ...(ev.step ? { steps: withStep(old?.steps ?? [], ev) } : {}),
      ...(ev.dag ? { dag: ev.dag } : {}),
      // the step line is the current tool's; it goes when the child ends (its result line takes its place)
      ...(ev.step !== undefined ? { step: ev.step, tool: ev.tool } : {}),
      ...(ended ? { endedAt: old?.endedAt ?? now, summary: ev.summary, seconds: ev.seconds, step: undefined, tool: undefined } : {}),
    } as SubagentRow;
    const subs = old ? f.subs.map((s) => (s.id === ev.id ? row : s)) : [...f.subs, row].sort((a, b) => a.index - b.index);
    fanouts[fi] = { ...f, subs, updatedAt: now, count: Math.max(f.count, ev.count), ...(ev.delegation ? { delegation: ev.delegation } : {}) };
    return { ...t, fanouts };
  });
}

/** Closes the running turn (if any) and moves it to lastTurn. A step still open when the person stopped the turn
 *  reads as stopped, not as finished. */
function endTurn(chat: Chat, now: number, outcome: NonNullable<Turn["outcome"]>, error?: string, mark = true): Chat {
  if (!chat.turn) return chat;
  // the done mark (workStatus.ts): a quick reply with no steps leaves none, and clears an older one; a turn this app
  // stopped seeing (the bridge dropped) leaves the old mark as it was
  const lastDone = mark ? doneOf(chat.turn, now, outcome) : chat.lastDone;
  const stop = outcome === "interrupted";
  const patched = patchTurn(chat, (t) => ({
    ...t,
    endedAt: now,
    outcome,
    ...(error ? { error } : {}),
    steps: t.steps.map((s) => (s.endedAt ? s : { ...s, endedAt: now, ...(stop ? { ok: false, stopped: true } : {}) })),
  }));
  return { ...patched, clearVersion: chat.clearVersion === undefined ? undefined : null,
    lastTurn: patched.turn, turn: null, lastDone, lastEventAt: undefined, stepsUnknown: undefined };
}

/** The end of a step the person stopped, reported after its turn was over (Codex's command ran on): the stopped
 *  step, in whichever turn holds it, says it kept running and how it ended. Any other step end outside its turn
 *  is dropped. */
function lateStepEnd(chat: Chat, ev: EventOf<"tool.end">, now: number): Chat {
  const held = [...chat.items]
    .reverse()
    .find((i): i is ActivityItem => i.kind === "activity" && i.turn.steps.some((s) => s.id === ev.tool_id && s.stopped && !s.late));
  if (!held) return chat;
  return patchTurnById(chat, held.id, (t) => ({
    ...t,
    steps: t.steps.map((s) => (s.id === ev.tool_id ? { ...s, late: { ok: ev.ok, endedAt: now, ms: ev.ms > 0 ? ev.ms : now - s.startedAt } } : s)),
  }));
}

/** How many failed steps of one chat keep their error text (rule 57), the newest each time. Each is at most 16 KB
 *  (the bridge's STEP_ERROR_BYTES), so one chat holds at most 20 × 16 KB = 320 KB of it however long it runs: enough
 *  for the last few turns that went wrong (a turn that fails rarely fails more than a handful of steps), while an
 *  older step says its text is no longer kept. */
export const ERRORS_KEPT = 20;

/** The chat with `error` dropped from every failed step but the newest ERRORS_KEPT (in item order, then step order);
 *  a step that lost it is marked `errorDropped`. */
export function keptErrors(chat: Chat): Chat {
  const failed: [string, string][] = [];
  for (const i of chat.items) if (i.kind === "activity") for (const s of i.turn.steps) if (s.error !== undefined) failed.push([i.id, s.id]);
  if (failed.length <= ERRORS_KEPT) return chat;
  const drop = new Map<string, Set<string>>();
  for (const [turn, step] of failed.slice(0, failed.length - ERRORS_KEPT)) drop.set(turn, (drop.get(turn) ?? new Set()).add(step));
  let next = chat;
  for (const [turn, ids] of drop)
    next = patchTurnById(next, turn, (t) => ({
      ...t,
      steps: t.steps.map((s) => (ids.has(s.id) ? (({ error: _e, errorCut: _c, ...rest }) => ({ ...rest, errorDropped: true }))(s) : s)),
    }));
  return next;
}

/** A failed step's reason as its end gave it (rule 57): text only, on a failed step only. */
const stepError = (ev: EventOf<"tool.end">): Pick<Step, "error" | "errorCut"> =>
  !ev.ok && typeof ev.error === "string" && ev.error.trim() ? { error: ev.error, ...(ev.error_cut === true ? { errorCut: true } : {}) } : {};

function touchChat(state: AppState, bot: string, fn: (c: Chat) => Chat): AppState {
  const chat = state.chats[bot] ?? emptyChat();
  return { ...state, chats: { ...state.chats, [bot]: fn(chat) } };
}

/** The selected bot's chat the person has open: its open thread's (`fold:<bot>:<thread>`), else its main chat. */
function openChatKey(state: AppState): string | null {
  const bot = state.selectedBot;
  return bot && state.ui.thread ? threadKey(bot, state.ui.thread) : bot;
}

/** The SESSIONS chat on screen (a folder chat's `fold:<bot>:<session>`, an agent's `agent:<id>`), or null. */
const sessionChatShown = (state: AppState) => (state.ui.view === "session" ? (sessionKeyOf?.(state.ui.session) ?? null) : null);

function bumpUnread(state: AppState, bot: string): AppState {
  // the chat on screen counts nothing: with a thread open that is the thread, so its bot's main chat counts again
  if (bot === openChatKey(state) || bot === sessionChatShown(state)) return state;
  return { ...state, unread: { ...state.unread, [bot]: (state.unread[bot] ?? 0) + 1 } };
}

/** Where the running turn's answer goes: right before the message the person sent while that answer was already
 *  showing (`Turn.before`: it reads under the answer, as in a messenger, and is answered next), else at the end. */
export function answerSlot(chat: Chat): number {
  const id = chat.turn?.before;
  const at = id ? chat.items.findIndex((i) => i.kind === "user" && i.id === id) : -1;
  return at < 0 ? chat.items.length : at;
}

/** Merge local rows by time. As with a live answer, an answer completed
 *  offline belongs above the phone's unsent and unconfirmed requests. */
function mergeByTs(base: ChatItem[], extra: ChatItem[]): ChatItem[] {
  const out = [...base];
  const pending: ChatItem[] = [];
  for (const r of extra) {
    if (r.kind === "user" && r.held && r.sendHistoryId) {
      pending.push(r);
      continue;
    }
    let idx = out.length;
    while (idx > 0 && out[idx - 1].ts > r.ts) idx -= 1;
    out.splice(idx, 0, r);
  }
  return pending.length ? out.concat(pending) : out;
}

/** "slack:C1:1794.5" + "#og-dev" -> { source: "slack", label: "#og-dev" }. */
export function replyOf(ref: ReplyRef): { source: string; label: string } {
  return { source: ref.target.split(":")[0] || "elsewhere", label: ref.label };
}

/** The chip for an away session, or null when it has no thread to reply in. */
export function replyChipFor(a: Away): ReplyChip | null {
  if (!a.reply_target) return null;
  const parts = a.reply_target.split(":");
  const source = parts[0] || a.source;
  const name = SOURCE_NAMES[source] ?? source;
  return { session_id: a.id, source, place: a.place?.trim() || name, kind: parts.length >= 3 ? "thread" : "channel" };
}
const SOURCE_NAMES: Record<string, string> = { slack: "Slack", discord: "Discord", telegram: "Telegram" };

/** `since`: when the chat.open request went out. A turn that started or ended after that is newer than the reply's
 *  `running`, which then changes nothing: the live events are the truth for it. */
/** A thread chat's route levels after an answer about its model (`thread.open`, a `chat.set_model` on it): the
 *  answer's own; from a bridge that sends none, the ones the chat had while it stays on the same model and provider,
 *  else none (another route's levels would offer what this one does not send; the picker then falls back). */
function routeLevels(chat: Chat, said: { model: string; provider: string; reasoning_levels?: string[] }): string[] | undefined {
  if (said.reasoning_levels?.length) return said.reasoning_levels;
  return chat.model === said.model && chat.provider === said.provider ? chat.reasoningLevels : undefined;
}

// A reset owns the replaced rows only. A later steer can already be in flight.
function afterReset(chat: Chat, kept: ChatItem[], turn: number): Chat {
  const retained = new Set(kept.map(i => i.id));
  const base = chat.turnSeq === turn ? emptyChat() : chat;
  return {
    ...withItems(base, kept),
    historyChange: {}, sessionId: chat.sessionId, host: chat.host, guardedSend: chat.guardedSend && { conversation: {} },
    clearVersion: null, readRowIds: undefined,
    sideDraft: chat.sideDraft, turnSeq: chat.turnSeq,
    pendingTurn: chat.pendingTurn && retained.has(chat.pendingTurn) ? chat.pendingTurn : null,
    steering: chat.steering && retained.has(chat.steering) ? chat.steering : null,
    queue: chat.queue?.filter(id => retained.has(id)),
  };
}

function applyOpened(chat: Chat, opened: ChatOpenResult, now: number, bot: string, since = Infinity): Chat {
  // rows that are no message (rule 59: a teammate card, its reply line, a teammate's message, a finished process)
  // take their place among the messages and nothing else below reads them
  const res = opened.messages.some((m) => m.kind) ? { ...opened, messages: opened.messages.filter((m) => !m.kind) } : opened;
  const server: MessageItem[] = res.messages.map((m) => ({
    kind: m.role,
    id: m.id,
    ts: m.ts,
    text: m.text,
    ...(m.reply_to ? { reply: replyOf(m.reply_to) } : {}),
    ...(m.watch ? { watch: m.watch } : {}),
    ...(m.steered && m.role === "user" ? { steered: true, ...(m.steer_reply ? { steerReply: m.steer_reply } : {}) } : {}),
    ...(m.queued && m.role === "user" ? { waiting: true } : {}),
  }));
  // a reopened chat: a row of the person's with any bot row after it reached the bot (read at that row's time; a
  // steer at the time of the bot's first words after it); in a turn still running, its last row did too
  server.forEach((m, k) => {
    if (m.kind !== "user" || m.waiting) return;
    const next = server.slice(k + 1).find((x) => x.kind === "assistant");
    const steerAt = res.messages[k]?.steer_read;
    if (next || steerAt) m.readAt = (steerAt ?? next?.ts ?? 0) * 1000;
  });
  const lastUser = [...server].reverse().find((m) => m.kind === "user" && !m.waiting);
  if (res.running && lastUser && lastUser.readAt === undefined) lastUser.readAt = 0;
  const byId = new Map(server.map((m) => [m.id, m]));
  const teammates = new Map<string, ChatItem>();
  for (const m of opened.messages) {
    const it = m.kind ? teammateItem(m) : null;
    if (it) teammates.set(m.id, it);
  }
  let k = 0;
  const serverAll: ChatItem[] = opened.messages.flatMap((m): ChatItem[] => {
    if (!m.kind) return [server[k++]];
    const it = teammates.get(m.id);
    return it ? [it] : [];
  });
  // the transcript's last row: a row still in Hermes' queue (`waiting`) is not part of it and says nothing about
  // which local rows the transcript already holds
  const transcript = server.filter((m) => !(m.kind === "user" && m.waiting));
  const lastServerTs = transcript.length ? transcript[transcript.length - 1].ts : 0;
  const readRowIds = res.clear_version ? new Set(serverAll.map(i => i.id)) : undefined;
  // Match each newly observed server row at most once. Consecutive identical questions are distinct sends.
  const accountedFor = new Set<string>();
  for (const old of chat.items) {
    if (old.kind !== "user") continue;
    const row = byId.get(old.id);
    if (row?.kind === "user" && row.ts === old.ts && row.text === (old.sent ?? old.text)) {
      accountedFor.add(old.id);
    }
  }
  const keep = chat.items.filter((i) => {
    // A reset may be observed only by opening the chat again (another device or a lost
    // acknowledgement). An empty history has no timestamp to supersede the old rows.
    if (readRowIds && chat.readRowIds?.has(i.id) && !readRowIds.has(i.id)) {
      return i.kind === "user" && !!(i.held || i.error || i.steerPending || i.steerUnknown);
    }
    // what the live events drew of a teammate message (rule 59): the history's copy replaces it, and what it covers
    // a thread's task card from Hermes' queue, before its row was saved (`s-<admission>`): this read says it again
    // while still unsaved, else the saved row's card replaced it; kept, it was a second card for the same task
    if (i.kind === "splitTask" && i.id.startsWith("s-")) return false;
    if (TEAMMATE_KINDS.has(i.kind)) return !teammates.has(i.id) && i.ts >= lastServerTs;
    if (i.kind === "progress" && i.clarifyContext) {
      // A clarify preface is the one progress row that the bridge also projects into history.
      const started = chat.items.find((row) => row.id === i.turnId)?.ts ?? i.ts;
      return !server.some((s) => s.kind === "assistant" && s.ts >= started && sameProgressText(s.text, i.text));
    }
    if (i.kind !== "user" && i.kind !== "assistant") return true;
    if (i.kind === "user" && i.held) return true; // never sent: no server row can be its twin
    if (i.kind === "user" && i.sendHistoryId && i.sendHistoryId !== res.history_id && !i.inputId && !i.steered) return true;
    const twin = byId.get(i.id);
    if (twin) {
      // A new transcript can reuse position-based row ids. Never attach local pictures
      // or the original pre-expansion text to a different message with the same id.
      if (i.kind !== twin.kind || i.ts !== twin.ts || (i.sent ?? i.text) !== twin.text) return false;
      if (i.kind === "user" && i.readAt !== undefined && twin.readAt === undefined && !twin.waiting) twin.readAt = i.readAt;
      if (i.kind === "user" && i.inputId) twin.inputId = i.inputId;
      // a row the last read already matched to the person's send keeps what only this app has: its pictures, and the
      // text as typed with its skill tokens. History carries neither, so every later read used to drop them and the
      // picture the person sent vanished from the chat on the next re-read (a background notice, a reconnect)
      if (i.kind === "user" && i.steerPending) Object.assign(twin, { steerPending: true, steerRef: i.steerRef });
      if (i.kind === "user" && (i.files || i.sent || i.skills))
        Object.assign(twin, { text: i.text, ...(i.sent ? { sent: i.sent } : {}), ...(i.files ? { files: i.files } : {}), ...(i.skills ? { skills: i.skills } : {}) });
      return false;
    }
    // the words before a question, kept live above its card: the history now carries that row too (bridge
    // `_ask_notes`), so the local copy goes once the server has it
    if (i.kind === "assistant" && i.id.startsWith("clarify-note-")) {
      const said = i.text.trim();
      return !server.some((s) => s.kind === "assistant" && s.text.trim() === said);
    }
    // a streamed turn's answer the app kept at turn.end (`<turn>-a`, Hermes sent no final message): once the history
    // has the saved row with the same words, that row is the answer and the local copy goes (it was drawn twice)
    if (i.kind === "assistant" && /-t\d+-a$/.test(i.id)) {
      const said = i.text.trim();
      if (server.some((s) => s.kind === "assistant" && s.text.trim() === said)) return false;
    }
    if (i.id.startsWith("local-")) {
      const sent = i.sent ?? i.text;
      const twin = server.find((s) => s.kind === "user" && s.text === sent && s.ts >= i.ts - 120 && !accountedFor.has(s.id));
      if (twin) accountedFor.add(twin.id);
      // what this app already saw (the send went through) stays read until the history says when
      if (twin && i.readAt !== undefined && twin.readAt === undefined && !twin.waiting) twin.readAt = i.readAt;
      // keep the local pictures, and the text as typed with its skill tokens (they go out hoisted)
      if (twin && (i.files || i.sent || i.skills || i.steerPending))
        Object.assign(twin, { text: i.text, sent, ...(i.files ? { files: i.files } : {}), ...(i.skills ? { skills: i.skills } : {}), ...(i.steerPending ? { steerPending: true, steerRef: i.steerRef } : {}) });
      if (twin && i.inputId && twin.kind === "user" && !twin.inputId) twin.inputId = i.inputId;
      return !twin;
    }
    // a row of Hermes' queue as the last read showed it (`q-<admission>`, or still waiting): this read says it again
    // (still waiting, or run and now in the transcript under its own id), so the old copy goes, even when its turn
    // already started and it reads "Read"
    // `s-<admission>`: the person's message of the turn that had just started, before Hermes saved it; the same holds
    if (i.kind === "user" && (i.waiting || i.id.startsWith("q-") || i.id.startsWith("s-"))) return false;
    return i.ts >= lastServerTs;
  });
  let next: Chat = {
    ...withItems(chat, foldQuietWakes(mergeByTs(serverAll, keep))),
    model: res.model,
    provider: res.provider,
    reasoning: res.reasoning,
    reasoningWire: res.reasoning_wire ?? "",
    reasoningLevels: routeLevels(chat, res),
    loaded: true,
    sessionId: res.session_id,
    guardedSend: res.guarded_send === true ? {
      // A new read invalidates pending writes. A receipt can outlast a read of this same conversation.
      historyId: typeof res.history_id === "string" && res.history_id.trim() ? res.history_id : undefined,
      conversation: chat.sessionId === res.session_id && chat.guardedSend && chat.guardedSend.historyId === res.history_id
        ? chat.guardedSend.conversation : {},
    } : undefined,
    clearVersion: res.clear_version,
    lastClearId: res.last_clear_id,
    readRowIds,
    stale: false,
    lost: res.lost ?? [],
  };
  if (res.running && !next.turn && !((next.lastTurn?.endedAt ?? -Infinity) >= since)) {
    // a turn found running on a read (a reconnect, a reopen). Only when the turn the outage cut off had a tool step
    // still running (stopped by the drop) may that tool still run: then it is not quiet until its first event. A silent
    // model turn keeps its quiet clock, from the reopen, so a stuck model still reads as quiet.
    const toolCut = !!next.lastTurn?.connLost && next.lastTurn.steps.some((st) => st.stopped && !st.late);
    next = { ...newTurn(next, bot, now, WORKING)[0], ...(toolCut ? { stepsUnknown: true } : {}) };
  } else if (!res.running && next.turn && next.turn.startedAt < since) {
    next = endTurn(next, now, "done");
  }
  // the running turn's live line sits under the last message steered into it (owner rule: a steered row moves the live
  // block under it). mergeByTs put it back at the turn's start time, above those messages, so every re-read mid-turn
  // (a background notice, a reconnect) made the dots and the activity line jump up and then down again
  if (next.turn) {
    const live = next.items.findIndex((i) => i.kind === "activity" && i.id === next.turn!.id);
    let steer: string | undefined;
    for (let k = live + 1; live >= 0 && k < next.items.length; k++) {
      const i = next.items[k];
      if (i.kind === "user" && (i.steered || i.autoSteer)) steer = i.id;
    }
    if (steer) next = liveBeside(next, steer, 1);
  }
  // the turn the bridge's outage cut off here finished meanwhile: Hermes runs nothing, lost no turn, and the last row
  // is the bot's answer to THIS turn (written after it started, or right after the person's row that started it; an
  // older answer is the previous turn's, when Hermes has not saved this turn's message). It ended as done, not as
  // "Connection to Hermes lost"; the steps it cut off returned, they were not stopped
  const cut = next.lastTurn;
  const said = res.messages.filter((m) => !m.queued);
  const answer = said.at(-1);
  const asked = said.slice(0, -1).reverse().find((m) => m.role === "user");
  const at = cut ? chat.items.findIndex((i) => i.kind === "activity" && i.id === cut.id) : -1;
  const prompt = [...chat.items.slice(0, Math.max(at, 0))].reverse().find((i): i is MessageItem => i.kind === "user");
  const ours =
    !!cut &&
    !!answer &&
    (answer.ts * 1000 >= cut.startedAt || (!!asked && !!prompt && (asked.id === prompt.id || asked.text === (prompt.sent ?? prompt.text))));
  if (!res.running && !res.lost?.length && !next.turn && cut?.connLost && answer?.role === "assistant" && ours) {
    next = patchTurnById(next, cut.id, (x) => ({
      ...x,
      outcome: "done",
      error: undefined,
      connLost: undefined,
      steps: x.steps.map((s) => (s.stopped && s.endedAt === x.endedAt ? { ...s, ok: undefined, stopped: undefined } : s)),
    }));
    // its done mark, as a normal end leaves it: ended when the answer was written (else when the outage cut it)
    const end = answer.ts * 1000 >= cut.startedAt ? answer.ts * 1000 : (cut.endedAt ?? now);
    next = { ...next, lastDone: doneOf(cut, end, "done") };
  }
  return next;
}

// ---- reducer --------------------------------------------------------------------------------

export type Action =
  | { type: "conn"; status: BridgeStatus; now?: number; ownerScope?: string | null; ownerScopeSettled?: boolean }
  | { type: "owner.scope"; scope: string | null; settled: boolean }
  /** The machine woke from sleep: each running turn's quiet clock starts at `now` (silence while asleep is not news). */
  | { type: "woke"; now: number }
  | { type: "chat.failed"; bot: string; message: string; hostChanged?: boolean }
  | { type: "hello"; hello: HelloResult }
  | { type: "error"; message: string | null }
  | { type: "bots"; bots: Bot[]; movedReads?: ReadonlySet<string> }
  | { type: "select"; bot: string; keepView?: boolean }
  | { type: "chat.opened"; bot: string; res: ChatOpenResult; now: number; since?: number; host?: string; before?: Pick<Chat, "items" | "turnSeq"> }
  /** The bot's main chat was cleared in Hermes (chat.clear): drop what the app drew of the old transcript; the read after it draws the fresh one. */
  | { type: "chat.cleared"; bot: string; previous: ReadonlySet<string>; turn: number }
  | { type: "side.edit"; bot: string; text: string }
  | { type: "session.tool"; bot: string; tool: NonNullable<Chat["sessionTool"]>; sent?: Chat["sideDraft"] }
  /** Automation answers that came in while omher was closed (or not attached): `count` more unread. */
  | { type: "watch.missed"; bot: string; count: number }
  | {
      type: "local.user";
      bot: string;
      id: string;
      text: string;
      now: number;
      reply?: { source: string; label: string };
      files?: SentFile[];
      sent?: string;
      sendHistoryId?: string;
      recoverUntilAck?: true;
      heldDuplicate?: true;
      skills?: string[];
      /** The bridge can stream the next turn before it acknowledges a queued submission. */
      beforeTurn?: string;
      /** Typed while a turn ran: held in the steer queue, not sent yet. */
      held?: boolean;
      /** Held, and steered into the running turn at once: it joins that turn, so the answer is not kept above it. */
      steer?: boolean;
      /** Restored from sessionStorage after reload: skip the send chime. */
      silent?: boolean;
    }
  | { type: "reply.set"; bot: string; chip: ReplyChip | null }
  | QueueAction
  | { type: "send.failed"; bot: string; id: string; error: string; keepFiles?: boolean }
  | { type: "send.unconfirmed"; bot: string; id: string }
  | { type: "send.retry"; bot: string; id: string; reopen?: boolean }
  /** chat.send went through: the bot has the message (its "Read" mark). */
  | { type: "send.ok"; bot: string; id: string; now: number; paused?: boolean; inputId?: string }
  /** A chat's lost turns are now these (a folder chat after its Discard, which is not read again). */
  | { type: "chat.lost"; bot: string; lost: LostTurn[]; discarded?: boolean }
  | { type: "event"; ev: BridgeEvent; now: number }
  | { type: "approval.resolved"; bot: string; request_id: string; choice: ApprovalChoice }
  | { type: "clarify.resolved"; bot: string; request_id: string; answer: string; answers?: ClarifyAnswers }
  | { type: "approval.delivery"; bot: string; request_id: string; delivery: Sending<ApprovalChoice> }
  | { type: "clarify.delivery"; bot: string; request_id: string; delivery: Sending<string> }
  | { type: "clarify.draft"; bot: string; request_id: string; draft: ClarifyDraft }
  | { type: "elsewhere"; bot: string; sessions: Away[] }
  | { type: "routines"; bot: string; routines: Routine[] }
  | { type: "automations"; automations: Automation[] }
  | { type: "rooms.loaded"; rooms: OpMap["rooms.list"]["result"]["rooms"]; seatable?: string[] }
  | { type: "platforms"; platforms: PlatformsRead }
  | { type: "ui.automations"; job?: string | null; bot?: string | null }
  | { type: "ui.plugins"; bot?: string | null }
  | { type: "ui.apps"; bot?: string | null }
  | { type: "ui.tasks" }
  | { type: "ui.threads" }
  | { type: "ui.home" }
  | { type: "ui.workspace" }
  | { type: "ui.rooms"; roomId?: string | null; create?: boolean }
  | { type: "ui.lang"; lang: Lang }
  | { type: "models"; bot: string; options: ModelOptions }
  | { type: "model.set"; bot: string; current: ModelCurrent & { reasoning_levels?: string[] } }
  /** A thread's own model changed (`chat.set_model` with its `session`): that thread's chat only. */
  | { type: "thread.model"; bot: string; thread: string; current: ModelCurrent & { reasoning_levels?: string[] } }
  | { type: "ui.panel"; open?: boolean }
  | { type: "ui.panelTab"; tab: PanelTabId }
  | { type: "ui.run"; run: string | null }
  | { type: "ui.panelMax"; open: boolean; tab?: PanelTabId }
  | { type: "ui.draft"; bot: string; text: string }
  | { type: "ui.theme"; theme: Theme }
  | { type: "ui.look"; look: Partial<Look> }
  | { type: "ui.settings"; page?: string }
  | { type: "ui.closeSettings" }
  | { type: "system.note"; bot: string; text: string; now: number }
  | { type: "ui.pin"; bot: string; on: boolean }
  | { type: "ui.roster"; roster: string[] }
  /** A sidebar row moved (drag or ⌥↑/⌥↓): the pin list and roster in their new order. */
  | { type: "ui.order"; pinned: string[]; roster: string[] }
  | { type: "ui.focusAsk"; bot: string; id: string }
  | { type: "ui.session"; id: string | null }
  /** After a restart: the panel, Plans view and open session as they were (resume.ts). */
  | { type: "ui.restore"; ui: Pick<Ui, "panelOpen" | "panelTab" | "runId"> & { runsFull: boolean; session: string | null } }
  /** Drop a chat that is gone for good (a closed SESSIONS chat): its open asks go with it. */
  | { type: "chat.forget"; bot: string; archiving?: { id: string; ticket: ArchiveTicket } }
  | { type: "thread.release"; archive: string }
  /** A SESSIONS chat ended with `error`: its last turn, failed with that same reason, no longer repeats it (the
   *  Ended line above the composer says it once, beside Restart). */
  | { type: "turn.reasonMoved"; bot: string; error: string }
  /** A bot's threads as `thread.list` read them (rows the app already holds keep their live title and time). */
  | { type: "threads"; bot: string; threads: ThreadRow[]; restored?: string[] }
  /** One thread joined (made here, or the bot opened one) or changed (named, active). */
  | { type: "thread.upsert"; bot: string; row: ThreadRow }
  /** A thread was archived: its row, its chat and the asks in it go. */
  | { type: "thread.gone"; bot: string; thread: string; archive?: string }
  /** Show a thread of `bot` in the main column (null: the bot's main chat). */
  | { type: "ui.thread"; bot: string; thread: string | null }
  /** A link line or a route card under the main-chat answer `message` of `bot` (once per id). */
  | { type: "thread.note"; bot: string; message: string; item: ThreadLinkItem | ThreadRouteItem }
  /** A thread the bot opened: its task's turn is on its way (`pendingTurn` = `id`), so a message typed there waits. */
  | { type: "thread.splitWait"; bot: string; id: string }
  /** The person answered a route card. */
  | { type: "thread.routed"; bot: string; id: string; done?: "sent" | "kept"; error?: string; openError?: string }
  | { type: "her.session"; bot: string; session: string };

// ---- chats that are not a bot's main chat ------------------------------------------------------
//
// SESSIONS chats reuse this reducer and the bot chat's timeline, cards and composer under their own key:
// `fold:<bot>:<id>` for a Hermes chat in a folder (bridge `folder.open`, events tagged `session`) and
// `agent:<id>` for a Claude Code / Codex / pi chat run by the desktop shell. A route says where the
// person's answers go.

export interface ChatRoute {
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  approve(requestId: string, choice: ApprovalChoice): Promise<void>;
  /** A text answer, or (Hermes folder chats) an interview's answers per question id. */
  clarify(requestId: string, answer: string | ClarifyAnswers): Promise<void>;
  /** Name for notifications. */
  label: string;
  /** Show this chat (a notification was clicked). */
  open(): void;
}

const chatRoutes = new Map<string, ChatRoute>();
/** Register (or with null, remove) where chat `key`'s answers go. */
export function setChatRoute(key: string, route: ChatRoute | null): void {
  if (route) chatRoutes.set(key, route);
  else chatRoutes.delete(key);
}
export const chatRoute = (key: string): ChatRoute | undefined => chatRoutes.get(key);
/** The key prefix of a terminal agent's ask (sessions/termAsks.ts): `term:<session id>`. */
export const TERM_ASK = "term:";
let termAskOpen: ((session: string) => void) | null = null;
/** Set by SESSIONS: open a TERMINALS row with the keyboard in its terminal (a terminal ask was picked). */
export function setTermAskOpen(fn: ((session: string) => void) | null): void {
  termAskOpen = fn;
}
/** The key prefix of a blocked Kanban task's entry in Needs you (items/blocked.ts): `kanban:<bot>`, the task id as the
 *  ask's id. */
export const KANBAN_ASK = "kanban:";
let kanbanAskOpen: ((bot: string, task: string) => void) | null = null;
/** Set by Tasks › Items: open the bot's item page for a blocked task (Needs you or ⌘J picked it). */
export function setKanbanAskOpen(fn: ((bot: string, task: string) => void) | null): void {
  kanbanAskOpen = fn;
}
/** Key of a folder chat's events. */
export const folderKey = (bot: string, session: string) => `fold:${bot}:${session}`;
/** True for a SESSIONS chat key (not a bot's main chat). */
export const isSessionChat = (key: string) => key.startsWith("fold:") || key.startsWith("agent:");
/** Where a Hermes chat's words go on the bridge: a bot's main chat (`<bot>`) or its folder chat / thread
 *  (`fold:<bot>:<session>`, the bridge's `session=`). The steer queue sends, steers and stops through this.
 *  An SSH bot's name holds a colon (`<peer>:<name>`, bridge `_peer_bots`) and a session id may hold any, so the
 *  bot is the longest of the `known` bot names the key starts with; with none, a local profile name (no colon). */
export function chatTarget(key: string, known: Iterable<string> = []): { bot: string; session?: string } {
  if (!key.startsWith("fold:")) return { bot: key };
  const rest = key.slice(5);
  let bot = rest.slice(0, rest.indexOf(":"));
  for (const n of known) if (n.length > bot.length && rest.startsWith(`${n}:`)) bot = n;
  return { bot, session: rest.slice(bot.length + 1) };
}
/** The bot names a chat key can start with: the listed bots and the bots whose threads or companion sessions are known. */
export const botNames = (s: AppState): string[] => [...s.bots.map((b) => b.name), ...Object.keys(s.threads), ...Object.keys(s.herSession)];

/** The bots whose "will brief you here" line was already shown (`localStorage["omher.briefNoticed"]`). */
export function briefNoticed(): string[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem("omher.briefNoticed") : null;
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function saveBriefNoticed(bots: string[]): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem("omher.briefNoticed", JSON.stringify([...new Set(bots)]));
  } catch {
    /* storage is best effort */
  }
}

// A peer may reuse a gateway id. Never move a draft, pending receipt, or focused button
// to different content. Preserve identical replay state across a broken connection.
function repeatAsk(c: Chat, old: ApprovalItem | ClarifyItem | undefined, same: boolean) {
  if (!old) return c;
  if (same) {
    if (!c.turn || old.expired || (old.kind === "approval" ? !!old.resolved : old.answer !== undefined) || askOpen(c.items, old)) return c;
    const owner = askTurn(c.items, old);
    if (!owner?.connLost && !owner?.replacedByStart) return c;
  }
  const note = "clarify-note-" + old.request_id;
  return withItems(c, c.items.filter((i) => i !== old && !(old.kind === "clarify" && i.kind === "assistant" && i.id === note)));
}

function askId(base: string, old: ApprovalItem | ClarifyItem | undefined, same: boolean) {
  if (!old) return { id: base };
  const revision = (old.revision ?? 0) + Number(!same);
  return revision ? { revision, id: "replacement-" + revision + "-" + base } : { id: base };
}

function questionSet(qs?: ClarifyQuestion[]) {
  return qs?.map(q => [q.qid, q.question, q.choices, !!q.multi_select]);
}

/** Hermes compares delivered interim text without regard to whitespace. */
const sameProgressText = (a: string, b: string) => a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");

function reduceEvent(state: AppState, ev: BridgeEvent, now: number): AppState {
  if (ev.session && ev.event !== "folder.closed") {
    if (ev.event === "bot.status") return state; // a folder chat's turn never moves the bot's own status
    return reduceEvent(state, { ...ev, bot: folderKey(ev.bot, ev.session), session: undefined }, now);
  }
  const bot = ev.bot;
  switch (ev.event) {
    // A turn starts only on turn.start (or a chat found running on open). Every other live event belongs to the
    // running turn and is dropped without one: an agent's own status after its turn ended (OmO's setStatus after
    // agent_end) must not start a turn that nothing ends.
    case "chat.lost":
      return state.chats[bot] ? touchChat(state, bot, (c) => ({ ...c, lost: ev.lost })) : state;
    case "steer.leftover":
      return touchChat(state, bot, (c) => settleSteers(c, ev));
    case "turn.start":
      return touchChat(state, bot, (c) => {
        const early = c.early && now - c.early.at <= EARLY_STATUS_MS ? c.early.text : "";
        // its turn started: the bot has the person's last sent message, or the oldest one Hermes kept waiting
        const got = startWaiting(c, now) ?? markRead(c, lastSent(c)?.id, now);
        const previous = got.turn ? patchTurn(got, t => ({ ...t, replacedByStart: true })) : got;
        return { ...newTurn(endTurn(previous, now, "done"), bot, now, early)[0], early: null, pendingTurn: null, steeredUnread: undefined, steerAck: null };
      });
    case "status": {
      // the agent's own retry of this turn: the line says which try, in the person's language
      const text = ev.retry ? tr("live.retrying", { n: ev.retry.attempt, max: ev.retry.max }) : ev.text;
      return touchChat(state, bot, (c) => {
        const shown = c.turn ? patchTurn(c, (t) => ({ ...t, status: text })) : { ...c, early: { text, at: now } };
        // Hermes switched to a backup model: a lasting row where it happened (each switch down the chain adds its
        // own), besides the passing status line
        return ev.fallback ? withItems(shown, [...shown.items, fallbackNotice(ev.text, now, shown.items.length)]) : shown;
      });
    }
    case "thinking":
      return touchChat(state, bot, (c) => {
        if (!c.turn) return c;
        const text = typeof ev.text === "string" ? ev.text : "";
        const had = c.turn.thinking ?? "";
        const kept = text && had.length < THINKING_MAX ? (had + text).slice(0, THINKING_MAX) : had;
        if (c.turn.status && kept === had) return c;
        return patchTurn(c, (t) => ({ ...t, ...(t.status ? {} : { status: THINKING }), ...(kept ? { thinking: kept } : {}) }));
      });
    case "tool.diff": {
      const files = Array.isArray(ev.files) ? ev.files.filter((f) => f && typeof f.path === "string" && Array.isArray(f.lines)) : [];
      if (!files.length) return state;
      // the step's line says the same counts as its change (`calc.py +4`, `a.ts +3 -1, b.ts +1`)
      const detail = files.map((f) => `${f.path}${f.added ? ` +${f.added}` : ""}${f.removed ? ` -${f.removed}` : ""}`).join(", ");
      return touchChat(state, bot, (c) =>
        patchTurn(c, (t) => ({ ...t, steps: t.steps.map((s) => (s.id === ev.tool_id ? { ...s, diff: files, detail } : s)) })),
      );
    }
    case "plan":
      return touchChat(state, bot, (c) => patchTurn(c, (t) => ({ ...t, plan: parsePlan(ev.items) })));
    case "rewound":
      return touchChat(state, bot, (c) => rewind(c));
    case "tool.start":
      return touchChat(state, bot, (c0) => {
        // the note written before this call is the bot's first word on a steer it read
        const c = c0.steerAck && c0.turn ? ackSteer(c0, c0.turn.streaming.slice(Math.max(c0.steerAck.from, c0.turn.cut ?? 0))) : c0;
        // an ask is a tool call too, and the words just before it are what the person has to read to answer:
        // keep them before the cut takes them (they show right above the card, see clarify.request)
        const ask = ev.name === "clarify";
        // a message to a teammate (rule 59): its card goes under the step, where the turn's answer will land
        const a = ev.bot_ask;
        const card: BotAskItem | null =
          a && typeof a.target === "string" && typeof a.message === "string"
            ? {
                kind: "botAsk",
                id: `botask-${ev.tool_id}`,
                ts: now / 1000,
                target: a.target,
                ...(a.target_bot ? { targetBot: a.target_bot } : {}),
                message: a.message,
                expectsReply: a.expects_reply !== false,
                ...(a.expecting ? { expecting: a.expecting } : {}),
              }
            : null;
        const preface = c.turn && ask && hideSplitBlocks(c.turn.streaming.slice(c.turn.cut ?? 0)).trim();
        const context = ask && !preface && c.turn?.lastProgress;
        const base = context ? withItems(c, c.items.map((i) => i.kind === "progress" && i.id === context ? { ...i, clarifyContext: true } : i)) : c;
        const stepped = patchTurn(base, (t) => {
          const steps: Step[] = [
            ...t.steps,
            {
              id: ev.tool_id,
              name: ev.name,
              detail: ev.detail,
              startedAt: now,
              ...(ev.dag?.length ? { dag: ev.dag } : {}),
              ...(ev.action ? { action: ev.action } : {}),
              ...(typeof ev.label === "string" && ev.label.trim() ? { label: ev.label.trim() } : {}),
            },
          ];
          return {
            ...t,
            status: stepStatus(steps),
            ...(ask ? { askNote: preface || undefined } : {}),
            lastProgress: undefined,
            // what was written before this call was commentary on it, not the answer
            cut: t.streaming.length,
            steps,
          };
        });
        return card && stepped.turn ? withItemAtSlot(stepped, card) : stepped;
      });
    case "tool.end":
      // a tool step ended: Hermes hands what was steered in to the model with its result
      return touchChat(state, bot, (c0) => {
        const c = c0.steeredUnread ? consumeSteers({ ...c0, steeredUnread: undefined }, c0.steeredUnread) : c0;
        // a teammate card's call that ended in error (rule 59)
        const id = `botask-${ev.tool_id}`;
        const marked = (x: Chat) =>
          ev.ok || !x.items.some((i) => i.id === id) ? x : withItems(x, x.items.map((i) => (i.kind === "botAsk" && i.id === id ? { ...i, failed: true } : i)));
        if (!c.turn?.steps.some((s) => s.id === ev.tool_id)) return marked(lateStepEnd(c, ev, now));
        const err = stepError(ev);
        const next = marked(
          patchTurn(c, (t) => ({
            ...t,
            steps: t.steps.map((s) => (s.id === ev.tool_id ? { ...s, ...stepTiming(s, ev.ms, now), ok: ev.ok, ...err } : s)),
          })),
        );
        return err.error ? keptErrors(next) : next;
      });
    case "bot.sent":
      // a teammate card's call returned (rule 59): its delivery's id and Hermes' word on it
      return touchChat(state, bot, (c) => {
        const id = `botask-${ev.tool_id}`;
        if (!c.items.some((i) => i.id === id)) return c;
        return withItems(
          c,
          c.items.map((i) =>
            i.kind === "botAsk" && i.id === id
              ? { ...i, ...(ev.id ? { delivery: ev.id } : {}), ...(ev.status ? { ack: ev.status } : {}), ...(ev.reason ? { reason: ev.reason } : {}), ...(ev.wake === false ? { noWake: true } : {}) }
              : i,
          ),
        );
      });
    case "bot.reply":
      // a bot's message to a teammate came back (rule 59): its card takes the outcome, and where the wake came in a
      // quiet line says so; the turn it wakes starts right after
      return touchChat(state, bot, (c) => {
        const result = { status: ev.status, ...(ev.reply ? { reply: ev.reply } : {}), ...(ev.reason ? { reason: ev.reason } : {}) };
        const card = c.items.find((i): i is BotAskItem => i.kind === "botAsk" && i.delivery === ev.delivery_id);
        // the first word on a delivery stands (the bridge sends one; a replayed frame changes nothing)
        const answered = card && !card.result ? withItems(c, c.items.map((i) => (i === card ? { ...card, result } : i))) : c;
        const line: BotReplyItem = {
          kind: "botReply",
          id: `botreply-${ev.delivery_id}`,
          ts: now / 1000,
          delivery: ev.delivery_id,
          status: ev.status,
          ...(card ? { target: card.target, ...(card.targetBot ? { targetBot: card.targetBot } : {}) } : {}),
        };
        return withItemAtSlot(answered, line);
      });
    case "bot.incoming":
      // a teammate's message reached this bot (rule 59): a message from that bot, before the turn that answers it; sent
      // again with `from_bot` once the sending bot's own ack proves it, which only names the bot on the one drawn
      return touchChat(state, bot, (c) => {
        if (typeof ev.delivery_id !== "string" || typeof ev.text !== "string") return c;
        const id = `botin-${ev.delivery_id}${ev.retry ? "-retry" : ""}`;
        const drawn = c.items.find((i): i is BotInItem => i.kind === "botIn" && i.id === id);
        if (!drawn) return withItemAtSlot(c, botInItem(id, now / 1000, ev));
        return ev.from_bot && !drawn.fromBot ? withItems(c, c.items.map((i) => (i === drawn ? { ...drawn, fromBot: ev.from_bot } : i))) : c;
      });
    case "process.done":
      // another background process of the bot finished (rule 59): one quiet line before the turn it wakes
      return touchChat(state, bot, (c) =>
        withItemAtSlot(c, processDoneItem(typeof ev.id === "string" && ev.id ? ev.id : `procdone-${now}-${c.items.length}`, now / 1000, ev)),
      );
    case "tool.shot": {
      // only a step of the turn running in this chat; the bytes stay in memory (rule 53)
      const c = state.chats[bot];
      if (!c?.turn?.steps.some((s) => s.id === ev.tool_id) || !SHOT_MIMES.has(ev.mime) || typeof ev.data_base64 !== "string" || !ev.data_base64)
        return state;
      return { ...state, chats: withShot(state.chats, bot, ev.tool_id, `data:${ev.mime};base64,${ev.data_base64}`) };
    }
    case "subagent": {
      const c = state.chats[bot];
      const next = c && withSubagent(c, ev, now);
      return next && next !== c ? { ...state, chats: { ...state.chats, [bot]: next } } : state;
    }
    case "skill":
      return touchChat(state, bot, (c) =>
        patchTurn(c, (t) => (t.skills.includes(ev.name) ? t : { ...t, skills: [...t.skills, ev.name] })),
      );
    case "delta":
      return touchChat(state, bot, (c) =>
        ev.segment_id && c.items.some((i) => i.kind === "progress" && i.id === ev.segment_id)
          ? c // replay of a segment already sealed by Hermes
          : patchTurn(c, (t) => ({ ...t, streaming: t.streaming + ev.text })),
      );
    case "progress":
      return touchChat(state, bot, (c) => {
        const t = c.turn;
        if (!t || !ev.text.trim() || c.items.some((i) => i.id === ev.id)) return c;
        const cut = t.cut ?? 0;
        const streamed = t.streaming.slice(cut);
        // Replace the live bubble, not append another copy. Use the public seal text if the viewer missed
        // any deltas, or the buffer doesn't match (e.g. Hermes filtered the public text).
        const text = ev.already_streamed && sameProgressText(streamed, ev.text) ? streamed : ev.text;
        const shown = hideSplitBlocks(text).trim();
        // Keep the first words a steer received before moving the stream cursor past them.
        const acked = c.steerAck && (c.steerAck.from <= cut || c.steerAck.from < t.streaming.length) ? ackSteer(c, shown) : c;
        const next = patchTurn(acked, (turn) => ({ ...turn, cut: turn.streaming.length, lastProgress: shown ? ev.id : undefined }));
        return shown ? withItemAtSlot(next, { kind: "progress", id: ev.id, ts: now / 1000, text: shown, turnId: t.id }) : next;
      });
    case "command.output":
      // a /usage or /status the person ran mid-turn (`chat.command`): Hermes' answer as the bot's message, placed
      // above the running answer (which goes on below it); the turn and what it streams are untouched
      return touchChat(state, bot, (c) => {
        const id = `command-${ev.id}`;
        if (c.items.some((i) => i.kind === "assistant" && i.id === id)) return c;
        const msg: MessageItem = { kind: "assistant", id, ts: now / 1000, text: ev.text, command: ev.command || "/" };
        const slot = answerSlot(c);
        return withItems(c, [...c.items.slice(0, slot), msg, ...c.items.slice(slot)]);
      });
    case "btw.answer":
      return touchChat(state, bot, (c) => ({
        ...c,
        btw: { taskId: ev.task_id, question: ev.question, text: ev.text, error: ev.error, ts: now },
      }));
    case "message": {
      let added = false;
      const next = touchChat(state, bot, (c) => {
        const t = c.turn;
        const hasFinal = !!ev.text.trim();
        const preview = ev.settles_progress && t ? c.items.filter((i): i is ProgressItem =>
          i.kind === "progress" && i.turnId === t.id && (hasFinal ? sameProgressText(i.text, ev.text) :
            i.id === t.lastProgress && !t.streaming.slice(t.cut ?? 0).trim())).at(-1) : undefined;
        const text = hasFinal ? ev.text : preview?.text;
        if (!text) return c;
        // the answer came: a steer Hermes took by now runs in this turn or right after it (never dropped by a Stop)
        const read = c.steeredUnread ? consumeSteers(c, c.steeredUnread) : c;
        // a steer read before this answer, with no note since: the answer is the bot's first word on it
        const acked = read.steerAck ? ackSteer(read, text) : read;
        const withoutPreview = preview ? withItems(acked, acked.items.filter((i) => i !== preview)) : acked;
        const cleared = patchTurn({ ...withoutPreview, steeredUnread: undefined, steerAck: null }, (t) => ({ ...t, streaming: "", cut: undefined, lastProgress: undefined }));
        const msg: MessageItem = { kind: "assistant", id: ev.id, ts: now / 1000, text, ...(!hasFinal ? { previewOnly: true } : {}), ...(ev.watch ? { watch: ev.watch } : {}) };
        const exists = cleared.items.some((i) => i.kind === "assistant" && i.id === ev.id);
        added = !exists;
        const slot = answerSlot(cleared);
        const items = exists
          ? cleared.items.map((i) => (i.kind === "assistant" && i.id === ev.id ? { ...i, text, previewOnly: msg.previewOnly } : i))
          : [...cleared.items.slice(0, slot), msg, ...cleared.items.slice(slot)];
        return withItems(cleared, items);
      });
      return added ? bumpUnread(next, bot) : next;
    }
    case "approval.request":
      return touchChat(state, bot, (c0) => {
        const prior = c0.items.find((i): i is ApprovalItem => i.kind === "approval" && i.request_id === ev.request_id);
        const same = !!prior && prior.title === ev.title && prior.command === ev.command && prior.cwd === ev.cwd &&
          !!prior.denyStopsTurn === !!ev.deny_stops_turn && !!prior.network === !!ev.network &&
          prior.plan === (ev.plan?.trim() ? ev.plan : undefined) && prior.subagent?.id === ev.subagent?.id &&
          JSON.stringify(prior.choices) === JSON.stringify(ev.choices);
        const c = repeatAsk(c0, prior, same);
        // chat.open replays asks that are still waiting; the card is already there.
        if (c.items.some((i) => i.kind === "approval" && i.request_id === ev.request_id)) return c;
        const base = patchTurn(c, (t) => ({ ...t, status: tr("live.waitApproval") }));
        const item: ApprovalItem = {
          kind: "approval",
          ...(same && prior.delivery && { delivery: prior.delivery }),
          ...askId("approval-" + ev.request_id, prior, same),
          ts: now / 1000,
          request_id: ev.request_id,
          title: ev.title,
          command: ev.command,
          choices: ev.choices,
          ...(ev.deny_stops_turn && { denyStopsTurn: true }),
          ...(ev.network && { network: true }),
          ...(ev.cwd ? { cwd: ev.cwd } : {}),
          ...(typeof ev.plan === "string" && ev.plan.trim() ? { plan: ev.plan } : {}),
          ...(ev.subagent?.id ? { subagent: ev.subagent } : {}),
          ...(c.turn ? { turnId: c.turn.id } : bot.startsWith("agent:") ? { outside: true } : {}),
        };
        return withItems(base, [...base.items, item]);
      });
    case "clarify.request":
      return touchChat(state, bot, (c0) => {
        const prior = c0.items.find((i): i is ClarifyItem => i.kind === "clarify" && i.request_id === ev.request_id);
        const qs = (ev.questions ?? []).filter((q) => q && typeof q.question === "string" && q.question.trim());
        const question = ev.question || qs[0]?.question || "";
        const same = !!prior && prior.question === question && !!prior.multi === !!ev.multi_select &&
          prior.subagent?.id === ev.subagent?.id && JSON.stringify(prior.choices) === JSON.stringify(ev.choices) &&
          JSON.stringify(questionSet(prior.questions)) === JSON.stringify(questionSet(qs.length > 1 ? qs : undefined));
        const c = repeatAsk(c0, prior, same);
        if (c.items.some((i) => i.kind === "clarify" && i.request_id === ev.request_id)) return c;
        // The words written right before the question are its context. Hermes asks through a tool call, and the
        // commentary beside a tool call is dropped (`cut`, see tool.start), so the card used to arrive alone with
        // the explanation the person was supposed to read gone. Keep that commentary as a row above the card.
        // A question asked again after an outage keeps the context it had (its old row went with its old card).
        const before = !same || c === c0 ? undefined : c0.items.find((i) => i.kind === "assistant" && i.id === `clarify-note-${ev.request_id}`);
        const note = c.turn?.askNote || (before?.kind === "assistant" ? before.text : "");
        const asked = patchTurn(c, (t) => ({ ...t, status: tr("live.waitAnswer") }));
        const item: ClarifyItem = {
          kind: "clarify",
          ...(same && prior.delivery && { delivery: prior.delivery }),
          ...(same && prior.draft && { draft: prior.draft }),
          ...askId("clarify-" + ev.request_id, prior, same),
          ts: now / 1000,
          request_id: ev.request_id,
          question,
          choices: ev.choices,
          ...(ev.multi_select ? { multi: true } : {}),
          ...(qs.length > 1 ? { questions: qs } : {}),
          ...(ev.subagent?.id ? { subagent: ev.subagent } : {}),
          ...(c.turn ? { turnId: c.turn.id } : bot.startsWith("agent:") ? { outside: true } : {}),
        };
        const noted: MessageItem = { kind: "assistant", id: `clarify-note-${ev.request_id}`, ts: now / 1000, text: note };
        const withNote = note ? withItems(asked, [...asked.items, noted]) : asked;
        const base = withItems(withNote, [...withNote.items, item]);
        // the note now lives in its own row: it is not the answer still being written
        return c.turn?.askNote ? patchTurn(base, (t) => ({ ...t, streaming: "", cut: undefined, askNote: undefined })) : base;
      });
    case "prompt.limit": {
      const text = tr("card.promptLimit");
      const last = state.chats[bot]?.items.at(-1);
      if (last?.kind === "system" && last.text === text) return state;
      return reduce(state, { type: "system.note", bot, text, now });
    }
    case "prompt.expired":
      return touchChat(state, bot, (c) =>
        withItems(
          c,
          c.items.map((i) => {
            if (i.kind === "approval" && i.request_id === ev.request_id && !i.resolved) return { ...i, expired: ev.outcome ?? ev.reason, ...(ev.outcome === "gone" && { delivery: undefined }) };
            if (i.kind === "clarify" && i.request_id === ev.request_id && i.answer === undefined) return { ...i, expired: ev.outcome ?? ev.reason, ...(ev.outcome === "gone" && { delivery: undefined }) };
            return i;
          }),
        ),
      );
    case "turn.end":
      return touchChat(state, bot, (c) => {
        let base = c;
        // rule 59: a turn a background completion opened ended on Hermes' silence token (`quiet`): what it streamed was
        // that token, so nothing is kept, and its line says already reported
        if (ev.quiet && ev.outcome === "done" && c.turn) {
          const turn = c.turn;
          const worked = turnHasActivity(turn) || c.items.some((i) => i.kind === "assistant" && i.ts * 1000 >= turn.startedAt);
          const hushed = quietWake(patchTurn(c, (t) => ({ ...t, streaming: "", cut: undefined })), turn.id, worked);
          return { ...endTurn(hushed, now, "done"), lastTurn: worked ? hushed.turn : c.lastTurn, early: null, pendingTurn: null, steeredUnread: undefined, steerAck: null };
        }
        // A done turn that streamed text but never sent the final message: keep what was said.
        // Only what came after the latest tool call: the text before it was commentary on that call, not the answer.
        const said = c.turn ? hideSplitBlocks(c.turn.streaming.slice(c.turn.cut ?? 0).trim()) : "";
        if (ev.outcome === "done" && c.turn && said) {
          const text = said;
          const slot = answerSlot(c);
          base = withItems(c, [...c.items.slice(0, slot), { kind: "assistant", id: `${c.turn.id}-a`, ts: now / 1000, text }, ...c.items.slice(slot)]);
          base = patchTurn(base, (t) => ({ ...t, streaming: "", cut: undefined }));
        }
        // a steer read with no note before the end: what the turn said last is the bot's word on it
        if (ev.outcome === "done" && c.turn && c.steerAck) base = ackSteer(base, c.turn.streaming.slice(Math.max(c.steerAck.from, c.turn.cut ?? 0)));
        // An outage or failed turn has no receipt proving what the agent consumed. Keep an explicit retry.
        if (ev.outcome === "error") base = settleSteers(base, { unknown: true });
        // stopped before the turn read what was steered in: Hermes dropped it, so it says so and is never sent again on its own
        if (ev.outcome === "interrupted" && c.steeredUnread?.length) base = unsteer(base, c.steeredUnread);
        // the turn ended with a steer still unanswered: there is no answer left for it to join, so it reads as held
        // until the reply, or the steer's deadline, says what became of it
        if (c.steering) base = withItems(base, base.items.map((i) => (i.kind === "user" && i.id === c.steering && i.autoSteer ? (({ autoSteer: _a, ...m }) => m)(i) : i)));
        return { ...endTurn(base, now, ev.outcome, ev.error), early: null, pendingTurn: null, steeredUnread: undefined, steerAck: null };
      });
    case "bot.status":
      return {
        ...state,
        bots: state.bots.map((b) => (b.name === bot ? { ...b, status: ev.status, running: ev.running } : b)),
      };
    case "bot.restarted": {
      if (!ev.ok || !(bot in state.models)) return state;
      const { [bot]: _drop, ...models } = state.models;
      return { ...state, models };
    }
    case "elsewhere.update":
    case "bots.update":
    case "accounts.update":
      return state; // the store refetches; nothing to change here
    case "routine.added": {
      const id = `routine-added-${ev.routine_id}`;
      if (state.chats[bot]?.items.some((i) => i.id === id)) return state;
      const item: RoutineAddedItem = {
        kind: "routineAdded",
        id,
        ts: ev.ts || now / 1000,
        routine_id: ev.routine_id,
        name: ev.name,
        schedule: ev.schedule,
        next_run_at: ev.next_run_at,
        deliver: ev.deliver,
        origin: ev.origin,
      };
      return bumpUnread(touchChat(state, bot, (c) => withItems(c, [...c.items, item])), bot);
    }
    case "brief.ready": {
      // once per bot on this computer: the line never comes back after it was shown
      if (briefNoticed().includes(bot) || state.chats[bot]?.items.some((i) => i.kind === "briefNotice")) return state;
      saveBriefNoticed([...briefNoticed(), bot]);
      const item: BriefNoticeItem = { kind: "briefNotice", id: `brief-notice-${bot}`, ts: now / 1000, bot };
      return touchChat(state, bot, (c) => withItems(c, [...c.items, item]));
    }
    case "rooms.changed":
      return {
        ...state,
        roomsChangedSeq: state.roomsChangedSeq + 1,
        roomsChangedIds: Array.isArray(ev.room_ids) ? ev.room_ids : [],
      };
    case "plugin.added": {
      const id = `plugin-added-${ev.name}-${ev.ts}`;
      if (state.chats[bot]?.items.some((i) => i.id === id)) return state;
      const item: PluginAddedItem = { kind: "pluginAdded", id, ts: ev.ts || now / 1000, name: ev.name, title: ev.title, tools: ev.tools, hooks: ev.hooks };
      return bumpUnread(touchChat(state, bot, (c) => withItems(c, [...c.items, item])), bot);
    }
    case "routine.ran": {
      // a delivered bot-chat run: its answer comes as that chat's message, which is the line and the unread
      if (ev.delivered) return state;
      // a run that went fine says nothing in the chat (a 30-minute job would fill it); Automations shows its last run.
      // Only a failed run draws a line and an unread.
      if (!FAILED_ROUTINE.has(String(ev.status ?? "").trim().toLowerCase())) return state;
      // the same routine failing again with nothing between: one line counts the runs (×12 · 03:56–09:37), no new
      // unread; the first failure drew the unread already
      const tail = state.chats[bot]?.items.at(-1);
      if (tail?.kind === "routine" && tail.routine_id === ev.routine_id) {
        if (ev.ts <= tail.ts) return state;
        return touchChat(state, bot, (c) =>
          withItems(c, [
            ...c.items.slice(0, -1),
            { ...tail, ts: ev.ts, status: ev.status, count: (tail.count ?? 1) + 1, since: tail.since ?? tail.ts },
          ]),
        );
      }
      const next = touchChat(state, bot, (c) =>
        withItems(c, [
          ...c.items,
          {
            kind: "routine",
            id: `routine-${ev.routine_id}-${ev.ts}`,
            ts: ev.ts,
            routine_id: ev.routine_id,
            name: ev.name,
            status: ev.status,
          },
        ]),
      );
      return bumpUnread(next, bot);
    }
    // a message sent while a turn ran (a SESSIONS chat): waiting until the agent takes it, or thrown away by Stop
    case "message.queued":
    case "message.taken":
    case "message.dropped": {
      const id = (ev as { id?: unknown }).id;
      if (typeof id !== "string" || !state.chats[bot]?.items.some((i) => i.kind === "user" && i.id === id)) return state;
      const wait = ev.event === "message.queued" ? ("queued" as const) : ev.event === "message.dropped" ? ("dropped" as const) : undefined;
      return touchChat(state, bot, (c) =>
        withItems(
          c,
          c.items.map((i) => {
            if (i.kind !== "user" || i.id !== id) return i;
            if (i.steerUnknown && wait === "queued") return i;
            const { wait: _old, steerUnknown: _unknown, ...rest } = i;
            return wait ? { ...rest, wait } : rest;
          }),
        ),
      );
    }
    default:
      return state;
  }
}

/** Bridge events that say a running turn is alive (stall detection): anything the turn itself does or asks. */
const LIVE_EVENTS = new Set<string>([
  "turn.start", "status", "thinking", "tool.start", "tool.end", "tool.diff", "tool.shot", "subagent", "skill", "delta",
  "progress", "message", "approval.request", "clarify.request", "prompt.expired", "plan", "command.output", "steer.leftover",
]);

/** The chat on screen has seen its last end: no done mark on its row (opening a chat clears its mark). */
function seeOpen(state: AppState): AppState {
  const key = state.ui.view === "chat" ? openChatKey(state) : sessionChatShown(state);
  const c = key ? state.chats[key] : undefined;
  if (!key || !c?.lastDone || c.lastDone.seen) return state;
  return { ...state, chats: { ...state.chats, [key]: { ...c, lastDone: { ...c.lastDone, seen: true } } } };
}

function advanceMainChatEpochs(state: AppState, bots: string[]) {
  const epochs = new Map(state.mainChatEpochs);
  for (const bot of bots) epochs.set(bot, (epochs.get(bot) ?? 0) + 1);
  return epochs;
}

export function reduce(state: AppState, a: Action): AppState {
  const next = reduceAction(state, a);
  if (next === state) return state;
  if ((a.type === "chat.opened" || a.type === "chat.cleared" || a.type === "chat.forget") && !isSessionChat(a.bot)) {
    const before = state.chats[a.bot];
    const after = next.chats[a.bot];
    // The first read identifies the current draft's destination. Only a later replacement
    // or a reset starts another conversation. A host move already did so in the roster.
    if (a.type !== "chat.opened" || (before?.sessionId && !before.hostChanged &&
        (before.sessionId !== after.sessionId || before.historyChange !== after.historyChange))) {
      return seeOpen({ ...next, mainChatEpochs: advanceMainChatEpochs(state, [a.bot]) });
    }
  }
  // a running turn heard from (or the person answered its ask, so it waited on them until now): its quiet clock
  // starts again
  let key: string | null = null;
  let at = 0;
  if (a.type === "event" && LIVE_EVENTS.has(a.ev.event)) {
    const k = a.ev.session ? folderKey(a.ev.bot, a.ev.session) : a.ev.bot;
    // only news counts: an event the chat ignored (a replayed delta of a sealed segment) says nothing new. Thinking is
    // a live heartbeat (Hermes sends a bare one per thinking/reasoning delta) and always counts, text or not
    const said = a.ev.event === "thinking";
    if (said || next.chats[k] !== state.chats[k]) [key, at] = [k, a.now];
  } else if (a.type === "approval.resolved" || a.type === "clarify.resolved") [key, at] = [a.bot, Date.now()];
  const c = key ? next.chats[key] : undefined;
  const heard = key && c?.turn ? { ...next, chats: { ...next.chats, [key]: { ...c, lastEventAt: at, stepsUnknown: undefined } } } : next;
  return seeOpen(heard);
}

function reduceAction(state: AppState, a: Action): AppState {
  switch (a.type) {
    case "woke": {
      let chats: AppState["chats"] | null = null;
      for (const [k, c] of Object.entries(state.chats)) if (c.turn && (c.lastEventAt ?? 0) < a.now) (chats ??= { ...state.chats })[k] = { ...c, lastEventAt: a.now };
      return chats ? { ...state, chats } : state;
    }
    case "conn": {
      if (a.status === state.conn) return state;
      if (a.status === "open") {
        return {
          ...state,
          conn: a.status,
          connectionId: state.connectionId + 1,
          ownerScope: a.ownerScope ?? null,
          ownerScopeSettled: a.ownerScopeSettled ?? true,
        };
      }
      // The bridge went away: whatever was running is no longer observed. End live turns as interrupted
      // now, so the activity line and Stop do not stay up for the whole outage (a later chat.open with
      // running:false must not turn them into "done").
      const t = a.now ?? Date.now();
      const chats: AppState["chats"] = {};
      // agent:<id> chats run in the desktop shell, not through Hermes: a bridge outage does not touch them
      for (const [b, c] of Object.entries(state.chats)) {
        const observed = b.startsWith("agent:") ? c : settleSteers(c, { unknown: true });
        const ended =
          observed.turn && !b.startsWith("agent:") ? endTurn(patchTurn(observed, (x) => ({ ...x, connLost: true })), t, "interrupted", tr("live.lost"), false) : observed;
        // what Hermes runs is not known until the chat is read again: the steer queue waits for that. A bot's thread
        // is read again too (rereadThreads), after thread.list: what it holds waits for that read like the main chat
        const { bot: owner, session } = chatTarget(b, botNames(state));
        const thread = !!session && !!state.threads[owner]?.some((r) => r.thread === session);
        const her = !!session && state.herSession[owner] === session;
        chats[b] = isSessionChat(b) && !thread && !her ? ended : { ...ended, stale: true, pendingTurn: null, steeredUnread: undefined, steerAck: null };
      }
      return { ...state, conn: a.status, chats, ownerScope: null, ownerScopeSettled: false };
    }
    case "owner.scope":
      if (state.conn !== "open") return state;
      if (state.ownerScope === a.scope && state.ownerScopeSettled === a.settled) return state;
      return { ...state, ownerScope: a.scope, ownerScopeSettled: a.settled };
    case "chat.failed":
      // read again (or tried): the steer queue no longer waits on a re-read that is not coming
      return touchChat(state, a.bot, (c) => {
        const mark = a.hostChanged ? { hostChanged: true } : {};
        if (!c.hostChanged && (!c.loaded || (!isSessionChat(a.bot) && !c.sessionId)) && c.queue?.length) {
          const queued = new Set(c.queue);
          return {
            ...withItems(
              c,
              c.items.map((it) => (it.kind === "user" && queued.has(it.id) ? { ...it, held: false, autoSteer: false, error: a.message } : it)),
            ),
            loaded: true,
            openError: a.message,
            stale: false,
            queue: [],
            ...mark,
          };
        }
        return { ...c, loaded: true, openError: a.message, stale: false, ...mark };
      });
    case "hello":
      return { ...state, hello: a.hello };
    case "error":
      return { ...state, lastError: a.message };
    case "bots": {
      let chats = state.chats;
      if (a.movedReads?.size) {
        chats = { ...chats };
        for (const key of a.movedReads) chats[key] = { ...(chats[key] ?? emptyChat()), hostChanged: true, openError: null };
      }
      const entries = Object.entries(chats);
      const byName = new Map(a.bots.map((b) => [b.name, b]));
      if (entries.length) {
        let known: string[] | undefined;
        for (const [k, c] of entries) {
          if (k.startsWith("agent:")) continue;
          const ownerName = k.startsWith("fold:")
            ? chatTarget(k, (known ??= [...a.bots.map((b) => b.name), ...botNames(state)])).bot
            : k;
          const owner = byName.get(ownerName);
          if (!owner) continue;
          const nextHost = botHostKey(owner);
          if (c.host && c.host !== nextHost) {
            if (!c.hostChanged) {
              if (chats === state.chats) chats = { ...state.chats };
              chats[k] = { ...c, hostChanged: true };
            }
          } else if (c.loaded && !c.host && !c.hostChanged) {
            if (chats === state.chats) chats = { ...state.chats };
            chats[k] = { ...c, host: nextHost };
          }
        }
      }
      const retired = state.bots.filter(old => {
        const owner = byName.get(old.name);
        return !owner || botHostKey(owner) !== botHostKey(old);
      });
      const next = { ...state, bots: a.bots, botsRead: true, chats };
      if (!retired.length) return next;
      next.mainChatEpochs = advanceMainChatEpochs(state, retired.map(b => b.name));
      const changed = retired.filter(b => b.host || byName.has(b.name));
      if (!changed.length) return next;
      // A replacement may reuse thread numbers, reply destinations and model ids.
      // Keep user text, but require a deliberate decision about its destination.
      const replyTo = { ...state.replyTo };
      const threads = { ...state.threads };
      const elsewhere = { ...state.elsewhere };
      const routines = { ...state.routines };
      const models = { ...state.models };
      const unread = { ...state.unread };
      for (const { name } of changed) {
        const chip = replyTo[name];
        if (chip) replyTo[name] = { ...chip, moved: true };
        delete threads[name];
        delete elsewhere[name];
        delete routines[name];
        delete models[name];
        delete unread[name];
        for (const row of state.threads[name] ?? []) delete unread[threadKey(name, row.thread)];
      }
      return { ...next, replyTo, threads, elsewhere, routines, models, unread };
    }
    case "select":
      return { ...state, selectedBot: a.bot, unread: { ...state.unread, [a.bot]: 0 }, ui: { ...state.ui, view: a.keepView ? state.ui.view : "chat", thread: null } };
    case "her.session": {
      const prev = state.herSession[a.bot];
      if (prev === a.session) return state;
      let chats = state.chats;
      let unread = state.unread;
      if (prev) {
        const prevKey = folderKey(a.bot, prev);
        const nextKey = folderKey(a.bot, a.session);
        const prevChat = chats[prevKey];
        if (prevChat) {
          const mismatch = chatHostMismatch(state, prevKey);
          const settled = settleSteers(prevChat, { unknown: true });
          const kept = settled.items
            .filter((i): i is MessageItem => i.kind === "user" && !!(i.held || i.error || i.steerUnknown || i.steerPending))
            .map(({ autoSteer: _a, waiting: _w, ...m }) => m);
          const keptQueue = (settled.queue ?? []).filter((id) => kept.some((m) => m.id === id));
          if (mismatch) {
            chats = { ...chats };
            delete chats[prevKey];
            if (prevKey in unread) {
              const { [prevKey]: _gone, ...restUnread } = unread;
              unread = restUnread;
            }
          } else if (kept.length || settled !== prevChat || prevChat.queue?.length) {
            const movedIds = new Set(kept.map((i) => i.id));
            chats = {
              ...chats,
              [prevKey]: {
                ...withItems(settled, settled.items.filter((i) => !movedIds.has(i.id))),
                queue: [],
              },
            };
          }
          if (kept.length) {
            if (chats === state.chats) chats = { ...chats };
            const cur = chats[nextKey] ?? emptyChat();
            const have = new Set(cur.items.map((i) => i.id));
            const mergedItems = [...kept.filter((i) => !have.has(i.id)), ...cur.items];
            const mergedQueue = [...keptQueue.filter((id) => !(cur.queue ?? []).includes(id)), ...(cur.queue ?? [])];
            chats[nextKey] = { ...withItems(cur, mergedItems), queue: mergedQueue };
          }
        }
      }
      return { ...state, chats, unread, herSession: { ...state.herSession, [a.bot]: a.session } };
    }
    case "ui.thread":
      return {
        ...state,
        selectedBot: a.bot,
        // the chat opened is read: the thread's own key (`fold:<bot>:<thread>`, in the Dock count), or the main chat
        unread: { ...state.unread, [a.thread ? threadKey(a.bot, a.thread) : a.bot]: 0 },
        ui: { ...state.ui, view: "chat", thread: a.thread },
      };
    case "threads": {
      const had = new Map((state.threads[a.bot] ?? []).map((r) => [r.thread, r]));
      const rows = a.threads.map((r) => {
        const old = had.get(r.thread);
        // a re-list keeps what the app already learned: the name, the last activity, and the folder thread.open gave
        return old
          ? { ...r, title: r.title || old.title, cwd: r.cwd || old.cwd, last: Math.max(old.last ?? 0, r.last ?? 0) || undefined, split: r.split || old.split }
          : r;
      });
      let threadArchives = state.threadArchives;
      if (a.restored?.length) {
        const next = new Map(threadArchives);
        for (const id of a.restored) next.delete(id);
        threadArchives = next;
      }
      return { ...state, threadArchives, threads: { ...state.threads, [a.bot]: rows } };
    }
    case "thread.release": {
      const threadArchives = new Map(state.threadArchives);
      threadArchives.delete(a.archive);
      return { ...state, threadArchives };
    }
    case "thread.upsert": {
      const list = state.threads[a.bot] ?? [];
      const i = list.findIndex((r) => r.thread === a.row.thread);
      const rows = i < 0 ? [a.row, ...list] : list.map((r, j) => (j === i ? { ...r, ...a.row, title: a.row.title || r.title } : r));
      return { ...state, threads: { ...state.threads, [a.bot]: rows } };
    }
    case "thread.splitWait":
      return touchChat(state, a.bot, (c) => (c.turn || c.pendingTurn ? c : { ...c, pendingTurn: a.id }));
    case "thread.note":
      return touchChat(state, a.bot, (c) => {
        if (c.items.some((i) => i.id === a.item.id)) return c;
        // right under the answer and the lines already under it; at the end when that answer is not here
        let at = c.items.findIndex((i) => i.id === a.message);
        if (at < 0) at = c.items.length;
        else {
          at += 1;
          while (at < c.items.length && (c.items[at].kind === "threadLink" || c.items[at].kind === "threadRoute")) at += 1;
        }
        return withItems(c, [...c.items.slice(0, at), a.item, ...c.items.slice(at)]);
      });
    case "thread.routed":
      return touchChat(state, a.bot, (c) =>
        withItems(
          c,
          c.items.map((i) => (i.kind === "threadRoute" && i.id === a.id ? { ...i, done: a.done, error: a.error, openError: a.openError } : i)),
        ),
      );
    case "thread.gone": {
      const list = state.threads[a.bot];
      const key = threadKey(a.bot, a.thread);
      if (!a.archive && !list?.some((r) => r.thread === a.thread) && !state.chats[key] && state.ui.thread !== a.thread) return state;
      const chats = { ...state.chats };
      delete chats[key];
      const { [key]: _gone, ...unread } = state.unread;
      const open = state.selectedBot === a.bot && state.ui.thread === a.thread;
      return {
        ...state,
        chats,
        unread,
        threadArchives: a.archive ? new Map(state.threadArchives).set(a.archive, "archived") : state.threadArchives,
        threads: { ...state.threads, [a.bot]: (list ?? []).filter((r) => r.thread !== a.thread) },
        ui: open ? { ...state.ui, thread: null } : state.ui,
      };
    }
    case "watch.missed":
      return a.count > 0 && a.bot !== state.selectedBot
        ? { ...state, unread: { ...state.unread, [a.bot]: (state.unread[a.bot] ?? 0) + a.count } }
        : state;
    case "chat.opened": {
      let resolvedHost = a.host;
      if (resolvedHost === undefined) {
        const ownerName = a.bot.startsWith("fold:") ? chatTarget(a.bot, botNames(state)).bot : a.bot;
        const owner = state.bots.find((b) => b.name === ownerName);
        if (owner) resolvedHost = botHostKey(owner);
      }
      return touchChat(state, a.bot, (c) => {
        const host = resolvedHost ?? c.host;
        const switched = !!(c.hostChanged || (c.host && resolvedHost && c.host !== resolvedHost));
        let base = c;
        if (!switched && c.readRowIds && a.res.last_clear_id && a.res.last_clear_id !== c.lastClearId) {
          // A reset on a different screen (or a lost reply) can reuse every row id.
          // Preserve failed and in-flight inputs, and events newer than this read.
          const before = a.before ?? c;
          const previous = new Set(before.items);
          base = afterReset(c, c.items.filter(i => !previous.has(i) || (i.kind === "user" &&
            (i.held || i.error || i.steerPending || i.steerUnknown || i.wait === "dropped" ||
             (i.id.startsWith("local-") && i.readAt === undefined)))), before.turnSeq);
        }
        if (switched) {
          const settled = settleSteers(c, { unknown: true });
          const keptItems = settled.items
            .filter((i): i is MessageItem => i.kind === "user" && !!(i.held || i.error || i.steerUnknown || i.steerPending))
            .map(({ autoSteer: _a, waiting: _w, ...m }) => m);
          const keptQueue = (settled.queue ?? []).filter((id) => keptItems.some((m) => m.id === id));
          base = {
            ...withItems(emptyChat(), keptItems),
            queue: keptQueue,
            turnSeq: c.turnSeq,
            ...(c.sideDraft ? { sideDraft: c.sideDraft } : {}),
          };
        }
        return {
          ...applyOpened(base, a.res, a.now, a.bot, a.since),
          openError: null,
          ...(host !== undefined ? { host } : {}),
          hostChanged: undefined,
        };
      });
    }
    case "side.edit":
      return touchChat(state, a.bot, (c) => ({ ...c, sideDraft: a.text ? { text: a.text } : undefined }));
    case "session.tool":
      return touchChat(state, a.bot, (c) => ({
        ...c,
        sessionTool: a.tool,
        sideDraft: a.sent === c.sideDraft ? undefined : c.sideDraft,
      }));
    case "chat.cleared":
      return touchChat(state, a.bot, c => afterReset(c, c.items.filter(i => !a.previous.has(i.id)), a.turn));
    case "local.user":
      return touchChat(state, a.bot, (c0) => {
        // the running turn's answer stays above this message (answerSlot) when it is held (it goes out after the
        // turn, so the answer never covers it) or typed once the answer already shows; one steered in joins the
        // turn, so the answer and the live dots come under it, as in a messenger
        const at = a.beforeTurn ? c0.items.findIndex(i => i.kind === "activity" && i.id === a.beforeTurn) : -1;
        const c = at < 0 && c0.turn && !c0.turn.before && !a.steer && (a.held || answerSoFar(c0.turn)) ? patchTurn(c0, (t) => ({ ...t, before: a.id })) : c0;
        const item: MessageItem = {
          kind: "user",
          id: a.id,
          ts: a.now / 1000,
          text: a.text,
          ...(a.reply ? { reply: a.reply } : {}),
          ...(a.files?.length ? { files: a.files } : {}),
          ...(a.sendHistoryId ? { sendHistoryId: a.sendHistoryId } : {}),
          ...(a.recoverUntilAck ? { recoverUntilAck: true } : {}),
          ...(a.heldDuplicate ? { heldDuplicate: true } : {}),
          ...(a.sent !== undefined && a.sent !== a.text ? { sent: a.sent } : {}),
          ...(a.skills?.length ? { skills: a.skills } : {}),
          ...(a.held ? { held: true } : {}),
          ...(a.held && a.steer ? { autoSteer: true } : {}),
        };
        const next = withItems(c, at < 0 ? [...c.items, item] : [...c.items.slice(0, at), item, ...c.items.slice(at)]);
        const queued = a.held ? { ...next, queue: [...(c.queue ?? []), a.id] } : next;
        return a.held && a.steer ? liveBeside(queued, a.id, 1) : queued;
      });
    case "reply.set":
      return { ...state, replyTo: { ...state.replyTo, [a.bot]: a.chip } };
    case "chat.lost":
      return state.chats[a.bot] ? touchChat(state, a.bot, (c) => ({ ...c, lost: a.lost, ...(a.discarded ? { historyChange: {} } : {}) })) : state;
    case "send.ok": {
      const current = state.chats[a.bot];
      const row = current?.items.find(i => i.id === a.id);
      if (row?.kind === "user" && row.sendHistoryId && row.sendHistoryId !== current.guardedSend?.historyId)
        return touchChat(state, a.bot, c => withItems(c, c.items.filter(i => i.id !== a.id)));
      // the input id the bridge sent it with: a split task card that quotes this message names it by that id
      const stamped = row?.kind === "user" && (a.inputId || row.recoverUntilAck)
        ? touchChat(state, a.bot, (c) => withItems(c, c.items.map(i => {
            if (i !== row) return i;
            const { recoverUntilAck: _, ...received } = row;
            return a.inputId ? { ...received, inputId: a.inputId } : received;
          })))
        : state;
      // behind a turn Hermes lost: it waits in Hermes' queue (not read) until that turn is discarded
      if (a.paused && stamped.chats[a.bot])
        return touchChat(stamped, a.bot, (c) => withItems(c, c.items.map((i) => (i.kind === "user" && i.id === a.id ? { ...i, waiting: true } : i))));
      return stamped.chats[a.bot] ? touchChat(stamped, a.bot, (c) => markRead(c, a.id, a.now)) : stamped;
    }
    case "send.retry":
      return touchChat(state, a.bot, (c) => ({
        ...withItems(c, c.items.map((i) => i.kind === "user" && i.id === a.id ?
          (({ error: _e, steerUnknown: _u, steerUnused: _s, steerPending: _p, readAt: _r, ...m }) => ({ ...m, held: true }))(i) : i)),
        queue: [...(c.queue ?? []).filter((id) => id !== a.id), a.id],
        ...(a.reopen ? { loaded: false, openError: null } : {}),
      }));
    case "send.unconfirmed":
      if (!state.chats[a.bot]) return state;
      return touchChat(state, a.bot, (c) => ({
        ...withItems(c, c.items.map((row) => {
          if (row.kind !== "user" || row.id !== a.id || row.error || row.wait === "dropped") return row;
          const { wait: _wait, readAt: _read, ...rest } = row;
          return { ...rest, steerUnknown: true };
        })),
        ...(c.pendingTurn === a.id ? { pendingTurn: null } : {}),
      }));
    case "send.failed":
      return touchChat(state, a.bot, (c) => ({
        ...withItems(
          c,
          c.items.map((i) => (i.kind === "user" && i.id === a.id ? (({ readAt: _r, ...m }) => ({ ...m, error: a.error }))(i) : i)),
        ),
        ...(c.pendingTurn === a.id ? { pendingTurn: null } : {}),
      }));
    case "queue.take":
    case "queue.detach":
    case "queue.front":
    case "queue.steering":
    case "queue.steered":
    case "queue.idle":
      return state.chats[a.bot] ? touchChat(state, a.bot, (c) => reduceQueue(c, a)) : state;
    case "event":
      return reduceEvent(state, a.ev, a.now);
    case "approval.resolved":
      return touchChat(state, a.bot, (c) =>
        doneWaiting(
          withItems(
            c,
            c.items.map((i) =>
              i.kind === "approval" && i.request_id === a.request_id ? { ...i, delivery: undefined, resolved: a.choice } : i,
            ),
          ),
        ),
      );
    case "clarify.resolved":
      return touchChat(state, a.bot, (c) =>
        doneWaiting(
          withItems(
            c,
            c.items.map((i) =>
              i.kind === "clarify" && i.request_id === a.request_id
                ? { ...i, delivery: undefined, answer: a.answer, ...(a.answers ? { answers: a.answers } : {}) }
                : i,
            ),
          ),
        ),
      );
    case "clarify.draft":
      if (!state.chats[a.bot]) return state;
      return touchChat(state, a.bot, (c) =>
        withItems(
          c,
          c.items.map((i) => (i.kind === "clarify" && i.request_id === a.request_id && i.answer === undefined &&
            !i.expired && i.delivery?.kind !== "unconfirmed" && i.delivery?.kind !== "sending" ? { ...i, draft: a.draft } : i)),
        ),
      );
    case "approval.delivery":
    case "clarify.delivery":
      if (!state.chats[a.bot]) return state;
      return touchChat(state, a.bot, (c) =>
        withItems(c, c.items.map((i) => {
          if (a.type === "approval.delivery" && i.kind === "approval" && i.request_id === a.request_id && !i.resolved)
            return { ...i, delivery: a.delivery };
          if (a.type === "clarify.delivery" && i.kind === "clarify" && i.request_id === a.request_id && i.answer === undefined)
            return { ...i, delivery: a.delivery };
          return i;
        })),
      );
    case "elsewhere":
      return {
        ...state,
        elsewhere: { ...state.elsewhere, [a.bot]: [...a.sessions].sort((x, y) => y.last_active - x.last_active) },
      };
    case "routines":
      return { ...state, routines: { ...state.routines, [a.bot]: a.routines } };
    case "automations":
      return { ...state, automations: a.automations };
    case "rooms.loaded": {
      const active = a.rooms.filter((r) => !r.disbanded);
      const keepRoom =
        state.ui.roomId && active.some((r) => r.room_id === state.ui.roomId)
          ? state.ui.roomId
          : active[0]?.room_id ?? null;
      return {
        ...state,
        rooms: active,
        roomsSeatable: Array.isArray(a.seatable) ? a.seatable : state.roomsSeatable,
        roomsLoaded: true,
        ui: {
          ...state.ui,
          roomId: keepRoom,
          roomsCreating: active.length === 0 && state.ui.view === "rooms" ? true : state.ui.roomsCreating,
        },
      };
    }
    case "platforms":
      return { ...state, platforms: a.platforms };
    case "ui.automations":
      return {
        ...state,
        ui: { ...state.ui, view: "automations", back: backOf(state.ui), automationsBot: a.bot ?? null, ...(a.job !== undefined ? { automation: a.job } : {}) },
      };
    case "ui.plugins":
      return { ...state, ui: { ...state.ui, view: "plugins", back: backOf(state.ui), ...(a.bot ? { pluginsBot: a.bot } : {}) } };
    case "ui.apps":
      return { ...state, ui: { ...state.ui, view: "apps", back: backOf(state.ui), ...(a.bot ? { appsBot: a.bot } : {}) } };
    case "ui.tasks":
      return { ...state, ui: { ...state.ui, view: "tasks", back: backOf(state.ui) } };
    case "ui.threads":
      return { ...state, ui: { ...state.ui, view: "threads", back: backOf(state.ui) } };
    case "ui.rooms": {
      const nextRoom =
        a.roomId !== undefined
          ? a.roomId
          : state.ui.roomId && state.rooms.some((r) => r.room_id === state.ui.roomId)
            ? state.ui.roomId
            : state.rooms[0]?.room_id ?? null;
      const creating = a.create !== undefined ? a.create : state.roomsLoaded ? !nextRoom : false;
      return {
        ...state,
        ui: {
          ...state.ui,
          view: "rooms",
          back: backOf(state.ui),
          roomId: nextRoom,
          roomsCreating: creating,
        },
      };
    }
    case "ui.lang":
      return { ...state, ui: { ...state.ui, lang: a.lang } };
    case "models":
      if (state.models[a.bot] && JSON.stringify(state.models[a.bot]) === JSON.stringify(a.options)) return state;
      return { ...state, models: { ...state.models, [a.bot]: a.options } };
    case "model.set": {
      const next = touchChat(state, a.bot, (c) => ({
        ...c,
        model: a.current.model,
        provider: a.current.provider,
        reasoning: a.current.reasoning,
        reasoningWire: a.current.reasoning_wire ?? "",
      }));
      return {
        ...next,
        bots: next.bots.map((b) =>
          b.name === a.bot ? { ...b, model: a.current.model, provider: a.current.provider } : b,
        ),
        // the current pick, and the levels of the route it now runs on when the bridge says (a model switch)
        models: next.models[a.bot]
          ? {
              ...next.models,
              [a.bot]: {
                ...next.models[a.bot],
                current: { model: a.current.model, provider: a.current.provider, reasoning: a.current.reasoning, reasoning_wire: a.current.reasoning_wire },
                ...(a.current.reasoning_levels?.length ? { reasoning_levels: a.current.reasoning_levels } : {}),
              },
            }
          : next.models,
      };
    }
    case "thread.model":
      // the thread's chat alone: the bot's row, its main chat and `models[bot].current` keep the main chat's model
      return touchChat(state, threadKey(a.bot, a.thread), (c) => ({
        ...c,
        model: a.current.model,
        provider: a.current.provider,
        reasoning: a.current.reasoning,
        reasoningWire: a.current.reasoning_wire ?? "",
        reasoningLevels: routeLevels(c, a.current),
      }));
    case "ui.panel": {
      const open = a.open ?? !state.ui.panelOpen;
      // closing the panel also restores it: it opens again at its own width
      return { ...state, ui: { ...state.ui, panelOpen: open, ...(open ? {} : { panelMax: false }) } };
    }
    case "ui.panelTab":
      return { ...state, ui: { ...state.ui, panelOpen: true, panelTab: a.tab } };
    case "ui.run":
      return { ...state, ui: { ...state.ui, panelOpen: true, panelTab: "runs", runId: a.run } };
    case "ui.panelMax":
      return {
        ...state,
        ui: { ...state.ui, panelMax: a.open, ...(a.open ? { panelOpen: true, ...(a.tab ? { panelTab: a.tab } : {}) } : {}) },
      };
    case "ui.draft":
      return { ...state, ui: { ...state.ui, draft: { bot: a.bot, text: a.text, n: (state.ui.draft?.n ?? 0) + 1 } } };
    case "ui.theme":
      return { ...state, ui: { ...state.ui, theme: a.theme } };
    case "ui.look":
      return { ...state, ui: { ...state.ui, look: { ...state.ui.look, ...a.look } } };
    case "ui.workspace":
      return { ...state, ui: { ...state.ui, view: "chat" } };
    case "ui.home":
      return { ...state, ui: { ...state.ui, view: "home", panelOpen: false, panelMax: false } };
    case "ui.settings":
      return { ...state, ui: { ...state.ui, view: "settings", back: backOf(state.ui), settingsPage: a.page ?? state.ui.settingsPage } };
    case "ui.closeSettings":
      // back to the session or home the page was opened from; otherwise the chat
      return {
        ...state,
        ui: {
          ...state.ui,
          view: state.ui.back === "session" && state.ui.session ? "session" : state.ui.back === "home" ? "home" : "chat",
          back: "chat",
        },
      };
    case "system.note":
      return touchChat(state, a.bot, (c) =>
        withItems(c, [...c.items, { kind: "system", id: `system-${a.now}-${c.items.length}`, ts: a.now / 1000, text: a.text }]),
      );
    case "ui.restore": {
      const { session, runsFull, ...rest } = a.ui;
      // the snapshot's `runsFull` carries the maximised panel
      const max = runsFull && rest.panelOpen;
      return { ...state, ui: { ...state.ui, ...rest, panelMax: max, ...(session ? { view: "session" as const, session } : {}) } };
    }
    case "ui.session": {
      // a folder chat opened is read (its `fold:` key counts in the Dock until then)
      const key = a.id ? sessionKeyOf?.(a.id) : null;
      const unread = key && state.unread[key] ? { ...state.unread, [key]: 0 } : state.unread;
      return a.id
        ? { ...state, unread, ui: { ...state.ui, view: "session", session: a.id } }
        : { ...state, ui: { ...state.ui, view: state.ui.view === "session" ? "chat" : state.ui.view, session: null } };
    }
    case "ui.pin": {
      const rest = state.ui.pinned.filter((b) => b !== a.bot);
      return { ...state, ui: { ...state.ui, pinned: a.on ? [...rest, a.bot] : rest } };
    }
    case "ui.roster":
      return { ...state, ui: { ...state.ui, roster: a.roster } };
    case "ui.order":
      return { ...state, ui: { ...state.ui, pinned: a.pinned, roster: a.roster } };
    case "ui.focusAsk":
      return { ...state, ui: { ...state.ui, focusAsk: { bot: a.bot, id: a.id, seq: (state.ui.focusAsk?.seq ?? 0) + 1 } } };
    case "turn.reasonMoved": {
      const c = state.chats[a.bot];
      const last = c?.lastTurn;
      if (!c || !last || last.outcome !== "error" || last.error?.trim() !== a.error.trim()) return state;
      return { ...state, chats: { ...state.chats, [a.bot]: patchTurnById(c, last.id, ({ error: _, ...t }) => t) } };
    }
    case "chat.forget": {
      if (!state.chats[a.bot] && !a.archiving) return state;
      const threadArchives = a.archiving
        ? new Map(state.threadArchives).set(a.archiving.id, a.archiving.ticket)
        : state.threadArchives;
      const chats = { ...state.chats };
      delete chats[a.bot];
      // a removed thread's or replaced folder chat's unread goes with it (the Dock count sums every key)
      const { [a.bot]: _gone, ...unread } = state.unread;
      return { ...state, chats, unread, threadArchives };
    }
    default:
      return state;
  }
}

// ---- steer queue ------------------------------------------------------------------------------
//
// A message typed in a bot's main chat while a turn runs stays in omher (a held, waiting row) instead of going
// to Hermes at once: Hermes keeps no way to take a message back out of its own queue. When
// the turn ends the head goes out with chat.send, one at a time, each after the previous one's turn started.

export type QueueAction =
  /** The head goes out now: no longer held, moved to the end of the timeline, its turn awaited. */
  | { type: "queue.take"; bot: string; id: string; now: number }
  /** A refused steer: this one goes out next. */
  | { type: "queue.front"; bot: string; id: string }
  | { type: "queue.detach"; bot: string; id: string; error: string }
  | { type: "queue.steering"; bot: string; id: string | null; ref?: string }
  /** Hermes' answer to a steer: taken (`ok`), the row joins the running turn; refused, it goes out next instead;
   *  no answer (`unknown`: Hermes may have taken it), it leaves the queue and is never sent again on its own. */
  | { type: "queue.steered"; bot: string; id: string; ref?: string; ok: boolean; now: number; unknown?: boolean; changed?: boolean }
  /** A send whose turn never started (Hermes ran no turn for it): stop waiting on it. */
  | { type: "queue.idle"; bot: string; id: string };

const toEnd = (c: Chat, id: string, patch: (m: MessageItem) => MessageItem): Chat => {
  const row = c.items.find((i): i is MessageItem => i.kind === "user" && i.id === id);
  return row ? withItems(c, [...c.items.filter((i) => i !== row), patch(row)]) : c;
};

/** The running turn's live line (its activity row, where the typing dots and the answer being written sit) moved
 *  right before (`side` 0) or right after (`side` 1) user row `id`: a message steered in reads above the work it
 *  joined, a message left waiting reads under it. */
function liveBeside(c: Chat, id: string, side: 0 | 1): Chat {
  if (!c.turn) return c;
  const live = c.items.find((i) => i.kind === "activity" && i.id === c.turn!.id);
  if (!live) return c;
  const items = c.items.filter((i) => i !== live);
  const at = items.findIndex((i) => i.kind === "user" && i.id === id);
  if (at < 0) return c;
  items.splice(at + side, 0, live);
  return withItems(c, items);
}

/** Rows steered in that the stopped turn never read: no longer Steered, marked not used. Never sent
 *  again on their own: after a Stop the person decides. */
function unsteer(c: Chat, ids: string[]): Chat {
  if (!c.items.some((i) => i.kind === "user" && ids.includes(i.id) && i.steered)) return c;
  return withItems(
    c,
    c.items.map((i) => (i.kind === "user" && ids.includes(i.id) && i.steered ? { ...withoutSteered(i), steerUnknown: true, steerUnused: true } : i)),
  );
}
const withoutSteered = ({ steered: _s, readAt: _r, ...m }: MessageItem): MessageItem => m;

/** Rows steered in that the turn just consumed: the last one waits for the bot's first words after it (several
 *  consumed together get one reply, on the last, the one the bot answers last). */
function settleSteers(c: Chat, ev: { text?: string; unknown?: boolean; steer_refs?: string[] }): Chat {
  const refs = Array.isArray(ev.steer_refs) && ev.steer_refs.length ? ev.steer_refs : undefined;
  const included = refs && new Set(refs);
  const pending = c.items.filter((i): i is MessageItem => i.kind === "user" &&
    (i.steerPending || i.id === c.steering) && (!included || (!!i.steerRef && included.has(i.steerRef))));
  if (!pending.length) return c; // old turn, another viewer, or an already settled receipt
  const text = ev.text?.trim() ?? "";
  const matches = refs && refs.length === pending.length && pending.every((i, n) => i.steerRef === refs[n]);
  // The gateway joins unread steers with newlines. A suffix is safe only with the full ordered list of attempts.
  // Empty, known consumption never triggers a resend, including when a legacy viewer owns the next turn.
  let start = pending.length;
  if (text) {
    let length = 0;
    while (start && length < text.length) {
      const row = pending[--start];
      length += (row.sent ?? row.text).trim().length + (start < pending.length - 1 ? 1 : 0);
    }
    if (!matches || length !== text.length || pending.slice(start).map(i => (i.sent ?? i.text).trim()).join("\n") !== text)
      start = -1;
  }
  const unknown = ev.unknown || start < 0 || (!!refs && !matches);
  // An empty receipt before the ACK cannot tell an in-flight refusal from consumption.
  const unconfirmed = !text && pending.find(i => i.id === c.steering && !i.steerPending);
  const left = unknown ? pending : unconfirmed ? [unconfirmed] : pending.slice(start);
  const manual = !!unknown || !!unconfirmed;
  const ids = new Set(left.map((i) => i.id));
  const all = new Set(pending.map((i) => i.id));
  const items = c.items.map((i) => {
    if (i.kind !== "user" || !all.has(i.id)) return i;
    const { steerPending: _p, steerRef: _ref, ...settled } = i;
    if (!ids.has(i.id)) return settled;
    const { steered: _s, autoSteer: _a, readAt: _r, steerReply: _reply, ...row } = settled;
    return { ...row, held: true, ...(manual ? { steerUnknown: true } : { steerLeftover: true }) };
  });
  const rest = (c.queue ?? []).filter((id) => !ids.has(id));
  const next = { ...withItems(c, items), queue: manual ? rest : [...ids, ...rest], steerAck: null,
    steeredUnread: c.steeredUnread?.filter((id) => !ids.has(id)), steering: c.steering && ids.has(c.steering) ? null : c.steering };
  return !manual && left.length ? patchTurn(next, (t) => ({ ...t, before: left[0].id })) : next;
}

function consumeSteers(c: Chat, ids: string[]): Chat {
  const read = c.items.filter((i): i is MessageItem => i.kind === "user" && ids.includes(i.id) && !!i.steered);
  if (!read.length) return c;
  return { ...c, steerAck: { id: read[read.length - 1].id, from: c.turn?.streaming.length ?? 0 } };
}

/** The person's last row that went out (not held, not failed, not a steer whose answer never came). */
function lastSent(c: Chat): MessageItem | undefined {
  for (let k = c.items.length - 1; k >= 0; k--) {
    const i = c.items[k];
    if (i.kind === "user" && !i.held && !i.error && !i.steerUnknown)
      return i.sendHistoryId && !i.inputId ? undefined : i;
  }
  return undefined;
}

/** A turn started while rows waited in Hermes' queue (`waiting`): it is the oldest of them, which now reads "Read".
 *  Undefined when none waits. */
function startWaiting(c: Chat, now: number): Chat | undefined {
  const first = c.items.find((i) => i.kind === "user" && i.waiting);
  if (!first) return undefined;
  return withItems(c, c.items.map((i) => (i === first && i.kind === "user" ? (({ waiting: _w, ...m }) => ({ ...m, readAt: now }))(i) : i)));
}

/** Row `id` reached the bot at `now`: it reads "Read" (an earlier mark keeps its time). */
function markRead(c: Chat, id: string | undefined, now: number): Chat {
  if (!id || !c.items.some((i) => i.kind === "user" && i.id === id && i.readAt === undefined && !i.held && !i.error)) return c;
  return withItems(c, c.items.map((i) => (i.kind === "user" && i.id === id ? { ...i, readAt: now } : i)));
}

/** How long a steer's reply line may be: one glance under the bubble. */
const STEER_REPLY_MAX = 140;

/** The bot's first words after it read a steer: their first line goes under that message. No words yet (a tool call
 *  with nothing written before it), it keeps waiting for the next ones. The rest stays hidden as commentary. */
function ackSteer(c: Chat, said: string): Chat {
  const id = c.steerAck?.id;
  const line = hideSplitBlocks(said).split("\n").map((l) => l.trim()).find(Boolean);
  if (!id || !line) return c;
  const reply = line.length <= STEER_REPLY_MAX ? line : `${line.slice(0, STEER_REPLY_MAX - 1).trimEnd()}…`;
  const items = c.items.map((i) => (i.kind === "user" && i.id === id ? { ...i, steerReply: reply } : i));
  return { ...withItems(c, items), steerAck: null };
}

export function reduceQueue(c: Chat, a: QueueAction): Chat {
  const queue = c.queue ?? [];
  const without = queue.filter((x) => x !== a.id);
  switch (a.type) {
    case "queue.detach": {
      if (!queue.includes(a.id)) return c;
      const next = withItems(c, c.items.map(it => it.kind === "user" && it.id === a.id
        ? { ...it, held: false, autoSteer: false, error: a.error } : it));
      return { ...(next.turn?.before === a.id ? patchTurn(next, t => ({ ...t, before: without[0] })) : next), queue: without };
    }
    case "queue.take": {
      if (!queue.includes(a.id)) return c;
      const moved = toEnd(c, a.id, ({ held: _h, autoSteer: _a, steerLeftover: _l, ...m }) => ({ ...m, recoverUntilAck: true, ts: a.now / 1000 }));
      return { ...moved, queue: without, pendingTurn: a.id };
    }
    case "queue.front":
      return queue.includes(a.id) ? { ...c, queue: [a.id, ...without] } : c;
    case "queue.steering": {
      const marked = a.ref ? withItems(c, c.items.map(i => i.kind === "user" && i.id === a.id ? { ...i, steerRef: a.ref } : i)) : c;
      return { ...marked, steering: a.id };
    }
    case "queue.steered": {
      if (a.ref && (a.id !== c.steering || !c.items.some(i => i.kind === "user" && i.id === a.id && i.steerRef === a.ref))) return c;
      if (!queue.includes(a.id)) return { ...c, steering: null };
      const row = c.items.find((i) => i.id === a.id && i.kind === "user");
      // A receipt already returned this row unread: its held fallback stands, whatever the late reply says.
      const leftover = row?.kind === "user" && !!row.steerLeftover;
      if (!a.ok || leftover) {
        // refused or unanswered: this row and every one behind it stop steering on their own and wait, so
        // none goes ahead of it; the running answer stays above them, as for any held message
        const waiting = withItems(c, c.items.map((i) => (i.kind === "user" && queue.includes(i.id) && i.autoSteer ? (({ autoSteer: _a, ...m }) => m)(i) : i)));
        if (a.changed) return reduceQueue({ ...waiting, steering: null }, { type: "queue.detach", bot: a.bot, id: a.id, error: tr("sq.changed") });
        if (a.unknown && !leftover) {
          const marked = withItems(waiting, waiting.items.map((i) => (i.kind === "user" && i.id === a.id ? { ...i, steerUnknown: true } : i)));
          return { ...marked, queue: without, steering: null };
        }
        const kept = waiting.turn && !waiting.turn.before ? patchTurn(liveBeside(waiting, a.id, 0), (t) => ({ ...t, before: a.id })) : waiting;
        return { ...kept, queue: [a.id, ...without], steering: null };
      }
      // Hermes queued it: the bot has it
      const moved = toEnd(c, a.id, ({ held: _h, autoSteer: _a, ...m }) => ({ ...m, steered: true, steerPending: true, ts: a.now / 1000, readAt: a.now }));
      // it joined the running turn: it sits before the messages still waiting (they go out after this turn), and
      // the turn's answer lands after it, still above those waiting ones
      const items = [...moved.items];
      const next = without.length ? items.findIndex((i) => i.kind === "user" && i.id === without[0]) : -1;
      if (next >= 0) items.splice(next, 0, items.pop()!);
      // the running turn's live line (dots, activity) stays under the message it now works on, as in a messenger
      const placed = liveBeside(withItems(moved, items), a.id, 1);
      const joined = placed.turn?.before === a.id ? patchTurn(placed, (t) => ({ ...t, before: without[0] })) : placed;
      return { ...joined, queue: without, steering: null, steeredUnread: [...(c.steeredUnread ?? []), a.id] };
    }
    case "queue.idle":
      return c.pendingTurn === a.id ? { ...c, pendingTurn: null } : c;
  }
}

/** The held row that goes out now, or null: the bridge is up, the chat was read, no turn runs, no send is waiting
 *  for its turn to start, and no steer is waiting for Hermes' answer. */
function chatHostMismatch(state: AppState, key: string): boolean {
  if (key.startsWith("agent:")) return false;
  const c = state.chats[key];
  if (c?.hostChanged) return true;
  const ownerName = key.startsWith("fold:") ? chatTarget(key, botNames(state)).bot : key;
  if (!c?.host) return ownerName !== key && chatHostMismatch(state, ownerName);
  const owner = state.bots.find((b) => b.name === ownerName);
  return !!owner && botHostKey(owner) !== c.host;
}

export function queueReady(state: AppState, bot: string): string | null {
  const c = state.chats[bot];
  if (!c?.queue?.length || state.conn !== "open" || !c.loaded || c.turn || c.pendingTurn || c.stale || c.steering) return null;
  if (!isSessionChat(bot) && !c.sessionId) return null;
  if (chatHostMismatch(state, bot)) return null;
  return c.queue[0];
}

function unsentRows(chat: Chat): MessageItem[] {
  const users = chat.items.filter((item): item is MessageItem => item.kind === "user");
  const byId = new Map(users.map(item => [item.id, item]));
  const ids = new Set(chat.queue);
  for (const item of users) if (item.steerUnknown || item.steerPending || item.recoverUntilAck || item.error) ids.add(item.id);
  return [...ids].map(id => byId.get(id)).filter((row): row is MessageItem => !!row);
}

function recoveryText(rows: { text: string; draftId?: string }[], positions?: Record<string, number>): string {
  const parts: string[] = [];
  let at = 0;
  for (const row of rows) {
    const text = row.text.trim();
    if (!text || maskSecrets(text) !== text) continue;
    if (positions && row.draftId) positions[row.draftId] = at;
    parts.push(text);
    at += text.length + 1;
  }
  return parts.join("\n");
}

/** The drafts to save before a reload or quit, with every chat's held messages (and unknown steers) put back in
 *  its box in queue order, above what was typed there: nothing typed is lost (files are not kept, only the text). */
export function heldDrafts(state: AppState, drafts: Record<string, string>, recovery?: {
  pending: Map<string, SavedHeldItem[]>;
  draftId: (id: string) => string | undefined;
  offsets?: HeldOffsets;
}): Record<string, string> {
  const out = { ...drafts };
  recovery?.offsets?.clear();
  const prepend = (key: string, text: string, positions: Record<string, number> = {}) => {
    if (!text) return;
    const offsets = recovery?.offsets;
    if (offsets) {
      for (const [id, at] of Object.entries(offsets.get(key) ?? {})) positions[id] = at + text.length + 1;
      if (Object.keys(positions).length) offsets.set(key, positions);
    }
    out[key] = out[key] ? text + "\n" + out[key] : text;
  };
  for (const [key, c] of Object.entries(state.chats)) {
    const rows = unsentRows(c).map(row => ({ text: row.text, draftId: row.held && recovery ? recovery.draftId(row.id) : undefined }));
    const positions = {};
    prepend(key, recoveryText(rows, positions), positions);
  }
  // The chat has already closed, but the server may never receive the archive request.
  for (const ticket of state.threadArchives.values()) {
    if (ticket !== "archived") prepend(ticket.key, ticket.draft);
  }
  // Until chat.open restores these rows, keep their place in the full restart copy.
  for (const [key, items] of recovery?.pending ?? []) {
    const positions = {};
    const rows = items.filter(item => maskSecrets(item.text) === item.text && maskSecrets(item.wire) === item.wire);
    prepend(key, recoveryText(rows, positions), positions);
  }
  return out;
}

/** Same-window reload survival for text-only held queue items (survives Ctrl+R / F5, clears on full app close). */
export const HELD_QUEUE_KEY = "omher.heldQueue";
const HELD_QUEUE_MAX_CHATS = 40;

// A display name can move to another machine, and its main chat can be reset independently.
export const botHostKey = (bot: Bot) => bot.host ? JSON.stringify([bot.host.peer, bot.host.host]) : "local";
const threadArchiveKey = (host: string, bot: string, thread: string) => JSON.stringify([host, bot, thread]);
export const threadArchiving = (state: AppState, bot: Bot, thread: string) =>
  state.threadArchives.has(threadArchiveKey(botHostKey(bot), bot.name, thread));
function heldTarget(state: AppState, key: string): string | undefined {
  const { bot, session } = chatTarget(key, botNames(state));
  const owner = state.bots.find(b => b.name === bot);
  const id = session || state.chats[key]?.sessionId;
  const history = !session && state.chats[key]?.guardedSend?.historyId;
  return owner && id ? JSON.stringify([bot, botHostKey(owner), session ? "thread" : "main", id, ...(history ? [history] : [])]) : undefined;
}

export interface SavedHeldItem {
  /** Links this row to its place in a recovery draft. Never used for sending. */
  draftId?: string;
  target?: string;
  /** A mobile target includes its history ID. An ambiguous match stays manual across reloads. */
  guard?: "history" | "review";
  text: string;
  wire: string;
  tsMs: number;
  afterId?: string;
  reply_to?: string;
  reply?: { source: string; label: string };
  skills?: string[];
}

export function readSavedHeldQueues(): Record<string, SavedHeldItem[]> {
  try {
    const raw = readStored(HELD_QUEUE_KEY, "sessionStorage");
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, SavedHeldItem[]> = {};
    let chatCount = 0;
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (chatCount >= HELD_QUEUE_MAX_CHATS) break;
      if (!key || key.length > 256 || !Array.isArray(val)) continue;
      const items: SavedHeldItem[] = [];
      for (const entry of val) {
        if (items.length >= MAX_HELD_ITEMS) break;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const e = entry as Record<string, unknown>;
        if (typeof e.text !== "string" || typeof e.wire !== "string" || typeof e.tsMs !== "number" || !Number.isFinite(e.tsMs)) continue;
        const { text, wire } = e;
        if (!text.trim() || !wire.trim()) continue;
        const item: SavedHeldItem = { text, wire, tsMs: e.tsMs };
        if (typeof e.draftId === "string" && /^[a-f0-9]{32}$/.test(e.draftId)) item.draftId = e.draftId;
        if (typeof e.target === "string" && e.target.length <= 4096) item.target = e.target;
        if (e.guard === "history" || e.guard === "review") item.guard = e.guard;
        if (typeof e.afterId === "string" && e.afterId && e.afterId.length <= 256) item.afterId = e.afterId;
        if (typeof e.reply_to === "string" && e.reply_to && e.reply_to.length <= 256) item.reply_to = e.reply_to;
        if (e.reply && typeof e.reply === "object" && !Array.isArray(e.reply)) {
          const r = e.reply as Record<string, unknown>;
          if (typeof r.source === "string" && typeof r.label === "string" && r.source.length <= 256 && r.label.length <= 256) {
            item.reply = { source: r.source, label: r.label };
          }
        }
        if (Array.isArray(e.skills)) {
          const skills = e.skills.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 128).slice(0, 20);
          if (skills.length) item.skills = skills;
        }
        items.push(item);
      }
      if (items.length) {
        out[key] = items;
        chatCount += 1;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveHeldQueues(next: Record<string, SavedHeldItem[]>): boolean {
  return saveStored(HELD_QUEUE_KEY, Object.keys(next).length ? JSON.stringify(next) : null, "sessionStorage");
}

export const sessionHeldQueueStorage = {
  read: readSavedHeldQueues,
  save: saveHeldQueues,
};

/** Remove saved held-queue texts from resume drafts when sessionStorage is restoring those items to the timeline
 *  queue (handles mixed queues where a file/autoSteer item precedes text-only items, and prevents duplicate display). */
export function stripSavedHeldFromDrafts(
  drafts: Record<string, SavedDraft>,
  saved: Record<string, SavedHeldItem[]>,
  offsets?: HeldOffsets,
): Record<string, SavedDraft> {
  const out = { ...drafts };
  for (const [key, items] of Object.entries(saved)) {
    if (!Object.hasOwn(out, key) || !items.length) continue;
    let cur = draftText(out[key]);
    const matches = new Map<number, string>();
    let cursor = 0;
    for (const item of items) {
      const needle = item.text.trim();
      if (!needle) continue;
      let at = item.draftId ? offsets?.get(key)?.[item.draftId] : undefined;
      if (!item.draftId) {
        // Legacy copies put waiting rows first. After a gap (a file, for
        // example), leave ambiguous matches available for manual recovery.
        const padded = "\n" + cur + "\n";
        const block = "\n" + needle + "\n";
        at = padded.indexOf(block, cursor);
        if (at < 0 || (at !== cursor && padded.indexOf(block, at + 1) >= 0)) continue;
      }
      if (at === undefined || !cur.startsWith(needle, at) || (at && cur[at - 1] !== "\n")) continue;
      const end = at + needle.length;
      if (end !== cur.length && cur[end] !== "\n") continue;
      matches.set(at, needle);
      cursor = end + 1;
    }
    // Positions refer to the unmodified snapshot, including rows since removed.
    for (const [at, text] of [...matches].sort(([a], [b]) => b - a)) {
      const end = at + text.length;
      if (!cur.startsWith(text, at)) continue;
      cur = end === cur.length ? cur.slice(0, Math.max(0, at - 1)) : cur.slice(0, at) + cur.slice(end + 1);
    }
    if (cur) out[key] = saveDraft(cur);
    else delete out[key];
  }
  return out;
}

/** Whether a message typed now in `bot`'s main chat is held instead of sent: a turn runs, others wait before it,
 *  a send's turn has not started, or the chat is being read again after the bridge came back. */
/** The view a page returns to: the one it was opened from, or (page to page) where the first page returns. */
function backOf(ui: Ui): Ui["back"] {
  return ui.view === "chat" || ui.view === "session" || ui.view === "home" ? ui.view : ui.back;
}

/** Hermes' run states that mean a routine failed (the bridge's FAILED_RUN). */
const FAILED_ROUTINE = new Set(["error", "failed", "failure", "delivery_failed", "blocked_config"]);

export function mustHold(state: AppState, bot: string): boolean {
  const c = state.chats[bot];
  return !!c && (!!c.turn || !!c.queue?.length || !!c.pendingTurn || !!c.stale || !!c.steering);
}

// ---- selectors ------------------------------------------------------------------------------

/**
 * The bot's timeline: its chat rows in order. The bot's sessions elsewhere (Slack, Discord, cron) are not placed in
 * it: the header's "N other places" and the side panel show them (answers from other channels in this chat,
 * with nothing saying where they came from, made the chat hard to follow).
 */
export function selectTimeline(state: AppState, bot: string): TimelineItem[] {
  return state.chats[bot]?.items ?? EMPTY_ITEMS;
}
const EMPTY_ITEMS: ChatItem[] = [];

/** One approval or question still waiting on the person, in any bot's chat. */
export interface Ask {
  bot: string;
  item: ApprovalItem | ClarifyItem;
  /** seconds since epoch */
  ts: number;
}

function askTurn(items: ChatItem[], ask: ApprovalItem | ClarifyItem): Turn | undefined {
  let latest: Turn | undefined;
  for (const item of items) {
    if (item.kind !== "activity") continue;
    if (ask.turnId) {
      if (item.id === ask.turnId) return item.turn;
    } else if (item.turn.startedAt <= ask.ts * 1000 + 1) latest = item.turn;
  }
  return latest;
}

/** False once the ask is answered, expired, or what raised it is gone: the turn it was asked in is over (it went
 *  unanswered), or the subagent that asked has ended. An ask of a subagent follows that subagent, not the turn: a
 *  background one runs on after the turn and still waits for the answer (Claude Code asks after its `result`, and
 *  keeps waiting on an ask its turn left open). An ask raised while no turn ran stays open until answered, expired
 *  (the agent withdrew it, or its session ended) or its subagent ends. */
export function askOpen(items: ChatItem[], it: ApprovalItem | ClarifyItem): boolean {
  if (it.expired) return false;
  if (it.kind === "approval" ? !!it.resolved : it.answer !== undefined) return false;
  if (it.subagent?.id) {
    let sub: SubagentRow | undefined;
    for (const i of items) if (i.kind === "activity") {
      for (const f of i.turn.fanouts ?? []) sub = f.subs.find(s => s.id === it.subagent!.id) ?? sub;
    }
    if (sub) return !subagentEnded(sub);
  }
  if (it.outside) return true;
  const owner = askTurn(items, it);
  return owner ? owner.endedAt === undefined : !it.turnId;
}

const waitingByItems = new WeakMap<ChatItem[], Ask["item"][]>();
let asksCache: { chats: AppState["chats"]; out: Ask[] } | null = null;

/** Every open ask across bots, oldest first. Memoised on `state.chats`, so safe to call from render. */
export function selectAsks(state: AppState): Ask[] {
  if (asksCache && asksCache.chats === state.chats) return asksCache.out;
  const out: Ask[] = [];
  for (const [bot, chat] of Object.entries(state.chats)) {
    if (chat.hostChanged) continue;
    let waiting = waitingByItems.get(chat.items);
    if (!waiting) {
      waiting = chat.items.filter((it): it is Ask["item"] =>
        (it.kind === "approval" || it.kind === "clarify") && askOpen(chat.items, it));
      waitingByItems.set(chat.items, waiting);
    }
    for (const item of waiting) out.push({ bot, item, ts: item.ts });
  }
  out.sort((a, b) => a.ts - b.ts);
  asksCache = { chats: state.chats, out };
  return out;
}

/** Who an ask comes from, as the Needs-you list names it: the bot's name, or for a SESSIONS chat its route's
 *  label (the session's folder and agent, "web-app · Claude Code"). */
export function askFrom(state: AppState, key: string): string {
  return chatRoute(key)?.label ?? state.bots.find((b) => b.name === key)?.display_name ?? key;
}

/** One plain line for an ask: "Allow `rm -rf build/`?" or the (first) question. */
/** An approval's title in the person's language. Hermes words it in English (its pattern's description, or the
 *  bridge's "Allow this command?"): a title it is known to send reads in the UI's language, and any other stays as
 *  Hermes wrote it in English and reads "Approval needed" in the others (its words stay in the card's tooltip). */
export function approvalTitle(title: string | undefined): string {
  const known: Record<string, Key> = { "Allow this command?": "ask.allowThis" };
  if (!title) return tr("card.approvalNeeded");
  if (title === "Run this command?" && lang() !== "en") return tr("ask.allowThis");
  if (Object.hasOwn(known, title)) return tr(known[title]);
  return lang() === "en" ? title : tr("card.approvalNeeded");
}

export function askText(it: ApprovalItem | ClarifyItem): string {
  if (it.kind === "approval" && it.network) return tr("card.allowHost") + " " + it.command;
  if (it.kind === "approval") return it.command ? tr("ask.allowCmd", { cmd: `\`${it.command}\`` }) : it.title ? approvalTitle(it.title) : tr("ask.allowThis");
  const n = it.questions?.length ?? 0;
  return n > 1 ? tr("ask.questions", { n, first: it.questions![0].question }) : it.question;
}

let sideCache: { bots: Bot[]; pinned: string[]; roster: string[] | null; out: Bot[] } | null = null;

/** Canonical local host bot for hosted Multi-Bot Rooms so Sidebar, RoomsPage, and store never split across profiles. */
export function pickRoomHost(bots: readonly Bot[]): Bot | null {
  const locals = bots.filter((b) => !b.host);
  return (
    locals.find((b) => b.name === "default" && b.status === "online") ??
    locals.find((b) => b.status === "online") ??
    locals.find((b) => b.name === "default") ??
    locals[0] ??
    null
  );
}

/** The sidebar's bots: the roster's bots that Hermes still lists, pinned ones first (in pin order), then the rest
 *  in the order they joined. ⌘1…⌘9 follow this order too. Memoised. */
export function selectSidebarBots(state: AppState): Bot[] {
  const { bots } = state;
  const { pinned, roster } = state.ui;
  if (sideCache && sideCache.bots === bots && sideCache.pinned === pinned && sideCache.roster === roster) return sideCache.out;
  const listed = (roster ?? []).map((n) => bots.find((b) => b.name === n)).filter((b): b is Bot => !!b);
  const pins = pinned.map((n) => listed.find((b) => b.name === n)).filter((b): b is Bot => !!b);
  const out = [...pins, ...listed.filter((b) => !pinned.includes(b.name))];
  sideCache = { bots, pinned, roster, out };
  return out;
}

/** Profiles on this computer that are not in the roster: what the sidebar `+` offers, as Hermes lists them. */
export function selectUnlisted(state: AppState): Bot[] {
  const roster = state.ui.roster ?? [];
  return state.bots.filter((b) => !roster.includes(b.name));
}

export function selectUnreadTotal(state: AppState): number {
  return Object.values(state.unread).reduce((a, b) => a + b, 0);
}

/** The commands a bot chat runs at once while its turn runs (`runNow`), as Claude Code runs them mid-turn: name, then
 *  what follows it. Measured on Claude Code 2.1.332: `/cost`, `/status` and `/model` act at once; `/context`, `/help`,
 *  `/compact`, `/export` and a skill wait for the turn. */
const RUN_NOW = /^\/(usage|status|model)(?=\s|$)(.*)$/is;

// ---- store ----------------------------------------------------------------------------------

type Submission = "accepted" | "paused" | "failed" | "unknown";

export interface Actions {
  init(): Promise<void>;
  selectBot(bot: string): Promise<void>;
  /** Sends to the main chat; a "Reply there" chip goes along as `reply_to` and is then cleared. Skill tokens
   *  (`$name`) go out hoisted to the front as `/name`; the bubble keeps the text as typed. */
  send(text: string, historyId?: string): Promise<void>;
  refreshMain(bot: string): Promise<void>;
  botWire(bot: string, text: string): string;
  submitOutbox(item: BotMessage): Promise<Submission>;
  sendWatch(bot: string, session: string | null, text: string): Promise<Submission>;
  canRetryFiles(key: string, id: string): boolean;
  /** Retry in the original conversation, with all original attachments or none. */
  retryMessage(key: string, id: string): Promise<void>;
  /** Put (or clear, with null) the composer's "Reply there" chip for a bot. Sends nothing. */
  setReplyTo(chip: ReplyChip | null, bot?: string, owner?: Bot): void;
  /** Attach each file in order (`chat.attach`), then send. Rejects, sending nothing, if any attach fails. */
  sendWithFiles(text: string, files: OutFile[], historyId?: string): Promise<void>;
  interrupt(): Promise<void>;
  /** Discard the turns Hermes lost in a restart in `bot`'s main chat, or with `session` in its thread or folder chat
   *  (`chat.discard`): Hermes never runs them again and the messages waiting behind them run. The main chat or thread
   *  is read again after it; a folder chat drops its note (its turn's events follow). Rejects with Hermes' refusal,
   *  leaving the chat paused. */
  discardLost(bot: string, session?: string | null, shown?: readonly LostTurn[]): Promise<void>;
  /** Steer queue, on a held row of `bot`'s main chat (the selected bot's by default): steer it into the running turn (`chat.steer`); when Hermes refuses or no turn runs, it goes out next instead. */
  queueSteer(id: string, bot?: string): Promise<void>;
  heldMismatch(bot: string, id: string): boolean;
  unqueueChanged(bot: string, id: string): void;
  /** Resolves with what the answer failed with, or undefined once it went through (the card is then answered). */
  respondApproval(requestId: string, choice: ApprovalChoice, bot?: string): Promise<unknown>;
  /** A text answer for one question, or every answer of an interview at once (one `clarify.respond`); resolves as
   *  respondApproval does. */
  respondClarify(requestId: string, answer: string | ClarifyAnswers, bot?: string): Promise<unknown>;
  /** An interview's picks so far (shared by the chat card and the Needs-you panel). */
  draftClarify(requestId: string, draft: ClarifyDraft, bot: string): void;
  loadElsewhere(bot?: string): Promise<void>;
  loadRoutines(bot?: string): Promise<void>;
  /** Re-read every bot's automations (files only; no gateway). */
  loadAutomations(): Promise<void>;
  /** Re-read every bot's messaging platforms (OMH's read-only reader; `fresh`: the bot page's Read again). */
  loadPlatforms(fresh?: boolean): Promise<void>;
  /** Open the Automations page, on one job (`<bot>:<id>`) when given, its list filtered to `bot` when given. */
  openAutomations(job?: string | null, bot?: string | null): void;
  /** Open the Plugins page, scoped to `bot` when given (else the last one, else the selected bot). */
  openPlugins(bot?: string | null): void;
  /** Open the Apps page, scoped to `bot` when given (else the last one, else the selected bot). */
  openApps(bot?: string | null): void;
  /** Open the Home summary screen (mobile drawer brand tap). */
  showHome(): void;
  /** Open the workspace without selecting another bot or marking a chat read. */
  showWorkspace(): void;
  /** Open the Tasks page (src/tasks: issues and pull requests, read-only). */
  openTasks(): void;
  /** Open the at-a-glance overview of all bots' threads (read-only over store state). */
  openThreads(): void;
  /** Open Multi-Bot Rooms on `roomId` (or open the create card when `opts.create` is true). */
  openRooms(roomId?: string | null, opts?: { create?: boolean }): void;
  /** Refresh hosted Multi-Bot Rooms into the shared store (used by Sidebar and RoomsPage). */
  loadRooms(bot?: string, opts?: { quiet?: boolean }): Promise<void>;
  /** Tasks › Linear: whether `bot`'s config names a Linear MCP server (bridge `tasks.linear`, config only). */
  tasksLinear(bot: string): Promise<{ configured: boolean; server: string }>;
  /** Tasks › Start in thread: a new thread under `bot` titled `title`, opened, whose first message is `text`. */
  startTaskThread(bot: string, title: string, text: string): Promise<string | null>;
  /** True when the named chat accepted the text for sending, including its local queue. */
  sendTo(bot: string, text: string): Promise<boolean>;
  /** The bot's own `cron.manage` through the bridge: pause, resume or remove one job, or add one. Rejects with
   *  the bridge's error (Hermes' own text when it refused). */
  automationDo(bot: string, job: string, action: "pause" | "resume" | "remove"): Promise<void>;
  addAutomation(p: OpMap["automations.add"]["params"]): Promise<{ job: string; name: string }>;
  /** Plugins: reads and the bot's own `plugins.manage` (the page keeps its own copy). */
  pluginsList(bot: string): Promise<PluginRow[]>;
  pluginsCatalog(bot: string, query?: string, category?: string): Promise<CatalogResult>;
  pluginsInspect(bot: string, catalogName: string): Promise<InspectResult>;
  pluginsInstall(bot: string, catalogName: string, sha: string): Promise<OpMap["plugins.install"]["result"]>;
  pluginsToggle(bot: string, key: string, enable: boolean): Promise<OpMap["plugins.toggle"]["result"]>;
  pluginsUpdate(bot: string, name: string): Promise<OpMap["plugins.update"]["result"]>;
  pluginsRemove(bot: string, name: string): Promise<void>;
  /** Apps (BOUNDARY rule 41): Hermes' MCP catalog and the bot's integration skills, read from files; a press runs one
   *  of `hermes -p <bot> mcp install|login|remove <name>`. */
  appsList(bot: string): Promise<OpMap["apps.list"]["result"]>;
  appsRun(verb: "install" | "login" | "remove", bot: string, name: string): Promise<AppRun>;
  /** Computer use (BOUNDARY rule 52): "This computer" through Hermes' own read-only status command, and each bot's
   *  switch from its gateway; a press runs one of Hermes' fixed computer-use commands. Only a bot name and on/off go out. */
  computerStatus(): Promise<ComputerStatus>;
  computerBot(bot: string): Promise<OpMap["computer.bot"]["result"]>;
  computerToggle(bot: string, on: boolean): Promise<ComputerToggle>;
  computerDriver(verb: "install" | "grant"): Promise<ComputerDriverRun>;
  /** Voice (BOUNDARY rule 54 & rule 99): what the bot's config names for speech, a recording's transcript and one spoken
   *  part of an answer, all through the bot's own Hermes. Only the bot, bytes/type/optional prompt_hint & tidy, or text/part go out. */
  voiceInfo(bot?: string): Promise<VoiceInfo>;
  voiceTranscribe(
    bot: string,
    data_base64: string,
    mime: string,
    opts?: { prompt_hint?: string; tidy?: boolean },
  ): Promise<{ transcript: string; provider: string; tidied?: boolean }>;
  voiceSpeak(bot: string, text: string, part: number): Promise<VoiceSpeech>;
  /** A bot's backup models (BOUNDARY rule 71): read from its config, set through Hermes' own `config set` with the
   *  whole new list. Only the bot and provider/model pairs go out. */
  fallbackGet(bot: string): Promise<BackupChain>;
  /** `base`: the list read before (the bridge refuses with `changed` when the config now holds another one). */
  fallbackSet(bot: string, chain: { provider: string; model: string }[], base: { provider: string; model: string }[]): Promise<BackupSet>;
  /** Settings › General › Language: saved on this computer, applied at once (no restart). */
  setLanguage(lang: Lang): Promise<void>;
  loadModels(bot?: string): Promise<"loaded" | "failed" | "superseded">;
  /** Change the main chat's model (the selected bot's, or `bot`'s). */
  setModel(change: { model?: string; provider?: string; reasoning?: string }, bot?: string): Promise<void>;
  /** Change the model or reasoning level of one thread of `bot` (`chat.set_model` with its `session`): that thread
   *  only. The bot's main chat, its other threads and the model a new thread starts on stay as they were. A refusal
   *  is reported through `lastError`, as `setModel`'s. */
  threadSetModel(bot: string, thread: string, change: { model?: string; provider?: string; reasoning?: string }): Promise<void>;
  /** Hermes' own readiness probe for a bot (`bots.ready`); never cached in the store (chat/connect/ready.ts keeps it). */
  botReady(bot: string, provider?: string): Promise<BotReady>;
  togglePanel(open?: boolean): void;
  /** Open the side panel on one tab (Details, Terminal, Schedule, Worktrees, Diff). */
  setPanelTab(tab: PanelTabId): void;
  /** Open the Runs tab on one run (null: the first in the list). */
  openRun(run: string | null): void;
  /** Maximise the side panel in place (every pixel right of the sidebar) or restore it to its own width; `tab`
   *  also picks the tab it opens on. */
  setPanelMax(open: boolean, tab?: PanelTabId): void;
  /** Put text in the selected bot's composer and focus it. Never sends. */
  prefill(text: string, plan?: { bot: string; run: string }): boolean;
  /** Open `bot`'s main chat (not a thread) with `text` in its composer after what the person already typed there,
   *  for them to finish and send. Never sends (the bot page's Edit). */
  draftTo(bot: string, text: string, source?: "review"): Promise<boolean>;
  setTheme(theme: Theme): void;
  setLook(look: Partial<Look>): void;
  openSettings(page?: string): void;
  closeSettings(): void;
  /** Sidebar row menu: pin to top (saved on this computer). */
  pinBot(bot: string, on: boolean): void;
  /** Put a bot in the roster (the sidebar list) or take it out ("Remove from list"; the profile stays). The last
   *  listed bot is never taken out; taking out the open bot opens the first one left. Saved on this computer. */
  listBot(bot: string, on: boolean): void;
  /** Move a sidebar row to index `to` (held and dragged, or ⌥↑/⌥↓), inside its own group: pinned bots among the
   *  pinned, the rest below them. Saved on this computer; ⌘1…⌘9 follow the new order. */
  moveBot(bot: string, to: number): void;
  /** Open the bot's chat and scroll to / focus one of its ask cards. */
  jumpToAsk(bot: string, id: string): Promise<void>;
  /** Show terminal session `id` in the main column; null goes back to the selected bot's chat. */
  openSession(id: string | null): void;
  /** A new Hermes chat for `bot` in folder `cwd` (SESSIONS > oh-my-hermes). */
  folderOpen(bot: string, cwd: string): Promise<FolderOpenResult>;
  /** Attach again folder chat `stored` (Hermes' stored id `folderOpen` returned) after a restart. */
  folderResume(bot: string, cwd: string, stored: string): Promise<FolderResumeResult>;
  folderClose(bot: string, session: string): Promise<void>;
  /** Change the model of folder chat `session`. */
  folderSetModel(bot: string, session: string, change: { model: string; provider?: string }): Promise<ModelCurrent>;
  /** `paused`: Hermes keeps it in its queue behind a turn it lost (see `chat.send`). */
  folderSend(bot: string, session: string, text: string): Promise<{ paused?: boolean }>;
  folderInterrupt(bot: string, session: string): Promise<void>;
  folderApprove(bot: string, session: string, requestId: string, choice: ApprovalChoice): Promise<void>;
  folderClarify(bot: string, session: string, requestId: string, answer: string | ClarifyAnswers): Promise<void>;
  /** Re-read bots.list (names, status, picture revisions). */
  reloadBots(): Promise<void>;
  renameBot(bot: string, name: string): Promise<void>;
  setAvatar(bot: string, data: string | null): Promise<void>;
  botInfo(bot: string): Promise<BotInfo>;
  /** The bot page's persona and memory (bridge `bots.page`, read-only files; never kept in the store). */
  botPage(bot: string): Promise<BotPage>;
  /** The bot's skills for the composer's `$` picker, read once per bot (`fresh`: read again, e.g. right after an
   *  install); [] when the bridge cannot list them. */
  skills(bot: string, fresh?: boolean): Promise<Skill[]>;
  /** The slash commands Hermes answers for this bot (its own registry), for the composer's `/` menu; read once
   *  per bot, [] when the bridge cannot list them. */
  slashCommands(bot: string, fresh?: boolean): Promise<SlashCommand[]>;
  /** Channel names for Slack / Discord link chips, read once per bot; empty when the bridge cannot say. */
  linkPlaces(bot: string): Promise<LinkPlaces>;
  avatarOf(bot: string): Promise<{ rev: number | null; data: string | null }>;
  /** Side panel reads (never cached in the store; the panel keeps its own copy). */
  panelTerminal(bot: string): Promise<{ runs: TerminalRun[] }>;
  panelWorktrees(bot: string): Promise<{ worktrees: Worktree[] }>;
  panelDiff(bot: string, path: string): Promise<WorktreeDiff>;
  panelDiffExt(params: { bot: string; path?: string; mode?: DiffExtMode; sha?: string; base?: string; context?: number }): Promise<ExtendedDiffResult>;
  panelGitLog(params: { bot: string; path?: string; limit?: number }): Promise<GitLogResult>;
  panelSessionTerminal(params: { link?: string; bot?: string; session?: string }): Promise<{ runs: TerminalRun[] }>;
  panelSessionWorktrees(cwd: string): Promise<{ worktrees: Worktree[] }>;
  panelSessionDiff(cwd: string, path: string): Promise<WorktreeDiff>;
  panelSessionDiffExt(params: { cwd: string; path?: string; mode?: DiffExtMode; sha?: string; base?: string; context?: number }): Promise<ExtendedDiffResult>;
  panelSessionGitLog(params: { cwd: string; path?: string; limit?: number }): Promise<GitLogResult>;
  panelPrView(params: OpMap["panel.pr_view"]["params"]): Promise<PrViewResult>;
  panelPrCheckLog(params: OpMap["panel.pr_check_log"]["params"]): Promise<PrCheckLogResult>;
  panelPrThreads(params: OpMap["panel.pr_threads"]["params"]): Promise<PrThreadsResult>;
  panelPrMerge(params: OpMap["panel.pr_merge"]["params"]): Promise<PrMergeResult>;
  filesTree(params: { bot?: string; cwd?: string; path?: string; include_hidden?: boolean }): Promise<FilesTreeResult>;
  filesSearch(params: { bot?: string; cwd?: string; query: string; limit?: number }): Promise<FilesSearchResult>;
  filesRead(params: { bot?: string; cwd?: string; path: string; offset?: number; length?: number }): Promise<FilesReadResult>;
  filesWrite(params: OpMap["files.write"]["params"]): Promise<FilesWriteResult>;
  /** A file the bot sent (`MEDIA:` line); never cached in the store. */
  readMedia(bot: string, path: string, info?: boolean): Promise<MediaFile>;
  /** Runs tab reads (read-only: nothing here retries or cancels a run). */
  runsList(bot: string): Promise<{ runs: AgentRunSummary[] }>;
  runsGet(bot: string, run: string): Promise<RunDetail>;
  runsSessionList(link: string): Promise<{ runs: AgentRunSummary[] }>;
  runsSessionGet(link: string, run: string): Promise<RunDetail>;
  /** The whole Kanban board through OMH's read-only reader (rule 77), over this client's own connection (never a
   *  socket of its own); items/board.ts shares and keeps the answer. */
  kanbanBoard(): Promise<KanbanBoardRead>;
  /** The GitHub state of the PRs a run's nodes name (the bridge asks `gh`, apart from `runsGet`). */
  runsPrs(bot: string, run: string): Promise<{ prs: Record<string, NodePr> }>;
  /** The PRs a thread's bot named and GitHub's state and checks for each (the bridge's `thread.prs`, rule 40). */
  threadPrs(bot: string, thread: string, fresh: boolean): Promise<ThreadOps["thread.prs"]["result"]>;
  runsCli(params?: { agent?: CliAgent; cwd?: string; since?: number }): Promise<{ runs: AgentRunSummary[] }>;
  /** A SESSIONS chat's title from the agent's own session files (`cli.title`). */
  cliTitle(agent: "claude" | "codex", session: string, cwd?: string): Promise<{ title: string; model?: string; started?: number }>;
  /** Subscription and local API-key usage meters (sidebar); the meter keeps its own copy. */
  usage(sources?: Record<string, string>, refresh?: boolean): Promise<UsageResult>;
  /** TERMINALS folder headers' git state (rule 62, folderGit.ts): the stamps of `folders`, then one folder's read. */
  gitStamps(folders: string[]): Promise<{ stamps: Record<string, string | null> }>;
  gitStatus(folder: string): Promise<{ state: FolderGitState | null; later?: boolean }>;
  /** Settings › Accounts (the page keeps its own copy). */
  accounts(): Promise<{ groups: AccountGroup[] }>;
  addAccount(cli: AccountCli, label: string): Promise<{ id: string; dir: string; record_version?: string }>;
  setActiveAccount(cli: AccountCli, id: string, group: AccountGroup, automatic?: boolean): Promise<void>;
  removeAccount(cli: AccountCli, id: string, version?: string): Promise<void>;
  labelAccount(cli: AccountCli, id: string, label: string, version?: string): Promise<void>;
  /** A cancelled sign-in: the new, still empty folder goes. */
  discardAccount(cli: AccountCli, id: string, version?: string): Promise<void>;
  /** Wave 9: server-resident quota watchdog, TermChat pending queue metadata & pure-stdlib telemetry. */
  accountsWatchGet(): Promise<QuotaWatchConfig>;
  accountsWatchSet(cfg: { enabled?: boolean; auto_switch?: boolean; switch_at?: number; notify_reset?: boolean }): Promise<QuotaWatchConfig>;
  termQueueList(sessionId?: string): Promise<{ items: TermQueueItem[] }>;
  termQueueAdd(sessionId: string, text: string, scheduledAt?: number | null): Promise<{ item: TermQueueItem; items: TermQueueItem[] }>;
  termQueueCancel(id: string): Promise<{ removed: boolean; items: TermQueueItem[] }>;
  systemTelemetry(peer?: string): Promise<SystemTelemetry>;
  /** A quiet omher line in a bot's main chat (the selected bot when none is given). */
  systemNote(text: string, bot?: string): void;
  /** Every bridge event, for views that keep their own copy (Accounts listens for `accounts.update`). */
  onBridgeEvent(fn: (ev: BridgeEvent) => void): () => void;
  /** Hermes' own restart of the gateway that serves `bot`, only on the person's press (`interrupt` only for "Restart anyway"). */
  restartBot(bot: string, interrupt?: boolean): Promise<OpMap["bots.restart"]["result"]>;
  /** The gateway that serves `bot` and every bot that goes down with its restart. */
  restartScope(bot: string): Promise<OpMap["bots.restart_scope"]["result"]>;
  /** Hermes' own `reload-plugins` on the bot's gateway (restarts nothing). */
  reloadPlugins(bot: string, name?: string): Promise<OpMap["plugins.reload"]["result"]>;
  /** Re-read a bot's threads (`thread.list`). */
  loadThreads(bot: string): Promise<void>;
  /** A new, empty thread under `bot`, opened in the main column (the composer takes focus). */
  newThread(bot: string): Promise<string | null>;
  /** `./thread <text>`: a new thread under `bot`, opened, with `first` sent as its first message (it names the
   *  thread); an empty `first` is the same as newThread. Nothing goes to the bot's main chat. */
  newThreadWith(bot: string, first: string): Promise<string | null>;
  /** Show thread `thread` of `bot` (reads its messages the first time); null = the bot's main chat. */
  openThread(bot: string, thread: string | null): Promise<void>;
  /** Send in a thread; the first message names it. */
  threadSend(bot: string, thread: string, text: string): Promise<void>;
  /** Open or resume `bot`'s dedicated separate oh-my-her KakaoTalk companion chat. */
  openHer(bot: string): Promise<string | null>;
  /** Send a message in oh-my-her's separate KakaoTalk chat (never touches the bot's main chat). Returns false if open failed. */
  sendHer(bot: string, text: string): Promise<boolean>;
  /** Send in a thread with files (paste, +, drop): each is attached in that thread (`chat.attach` with its session),
   *  then sent; rejects, sending nothing, if any attach fails. */
  threadSendWithFiles(bot: string, thread: string, text: string, files: OutFile[]): Promise<void>;
  threadInterrupt(bot: string, thread: string): Promise<void>;
  /** Stop the thread when it runs, then archive it in Hermes (hidden, kept, restorable). Rejects on refusal. */
  prepareThreadRemoval(bot: string, thread: string): () => Promise<void>;
  removeThread(bot: string, thread: string): Promise<void>;
  /** A route card's answer: `send` sends the person's message to the card's thread (and adds a link line); `keep`
   *  only closes the card. */
  answerRoute(bot: string, id: string, choice: "send" | "keep"): Promise<void>;
  /** Track C: Hermes v0.23.6 session controls, shadow-git rollback, and live subagent inspector (rule 86). */
  chatBtw(bot: string, text: string, session?: string): Promise<OpMap["chat.btw"]["result"]>;
  chatBranch(bot: string, opts?: { title?: string; name?: string; through_message_id?: number; session?: string }): Promise<OpMap["chat.branch"]["result"]>;
  chatCompress(bot: string, session?: string): Promise<OpMap["chat.compress"]["result"]>;
  /** Clear the bot's main chat (rule 88: Hermes' own session reset; the last transcript stays in Hermes), then draw it again. */
  chatClear(bot: string): Promise<void>;
  prepareChatClear(owner: Bot): Promise<() => Promise<void>>;
  sessionContext(bot: string, session?: string): Promise<OpMap["session.context"]["result"]>;
  rollbackList(bot: string, session?: string): Promise<OpMap["rollback.list"]["result"]>;
  rollbackDiff(bot: string, hash: string, session?: string): Promise<OpMap["rollback.diff"]["result"]>;
  rollbackRestore(bot: string, hash: string, opts?: { file_path?: string; all?: boolean; session?: string }): Promise<OpMap["rollback.restore"]["result"]>;
  subagentsList(bot: string, session?: string): Promise<OpMap["subagents.list"]["result"]>;
  subagentsTail(bot: string, subagentId: string, session?: string): Promise<OpMap["subagents.tail"]["result"]>;
  subagentsSteer(bot: string, subagentId: string, text: string, session?: string): Promise<OpMap["subagents.steer"]["result"]>;
  subagentsInterrupt(bot: string, subagentId: string, session?: string): Promise<OpMap["subagents.interrupt"]["result"]>;
  /** Track D: Hosted rooms, cron inbox, plugin audit, skills detail & bot desktop (rule 87). */
  inboxList(bot: string, limit?: number): Promise<OpMap["inbox.list"]["result"]>;
  inboxRead(bot: string, sessionId: string, read?: boolean): Promise<OpMap["inbox.read"]["result"]>;
  roomsList(bot: string): Promise<OpMap["rooms.list"]["result"]>;
  roomsCreate(bot: string, name: string, members: string[]): Promise<OpMap["rooms.create"]["result"]>;
  roomsState(bot: string, roomId: string): Promise<OpMap["rooms.state"]["result"]>;
  roomsLog(bot: string, roomId: string, sinceSeq?: number, limit?: number): Promise<OpMap["rooms.log"]["result"]>;
  roomsSend(
    bot: string,
    roomId: string,
    text: string,
    opts?: { threadId?: string; attachments?: OpMap["rooms.send"]["params"]["attachments"] },
  ): Promise<OpMap["rooms.send"]["result"]>;
  roomsStop(bot: string, roomId: string): Promise<OpMap["rooms.stop"]["result"]>;
  roomsRename(bot: string, roomId: string, name: string): Promise<OpMap["rooms.rename"]["result"]>;
  roomsDisband(bot: string, roomId: string): Promise<OpMap["rooms.disband"]["result"]>;
  roomsContext(
    bot: string,
    roomId: string,
    patch: Omit<OpMap["rooms.context"]["params"], "bot" | "room_id">,
  ): Promise<OpMap["rooms.context"]["result"]>;
  roomsContinue(bot: string, roomId: string, discussionEventId: string): Promise<OpMap["rooms.continue"]["result"]>;
  roomsApprove(
    bot: string,
    roomId: string,
    p: Omit<OpMap["rooms.approve"]["params"], "bot" | "room_id">,
  ): Promise<OpMap["rooms.approve"]["result"]>;
  roomsRetry(
    bot: string,
    roomId: string,
    p: Omit<OpMap["rooms.retry"]["params"], "bot" | "room_id">,
  ): Promise<OpMap["rooms.retry"]["result"]>;
  roomsDiscard(
    bot: string,
    roomId: string,
    p: Omit<OpMap["rooms.discard"]["params"], "bot" | "room_id">,
  ): Promise<OpMap["rooms.discard"]["result"]>;
  roomsAttachUpload(
    bot: string,
    roomId: string,
    p: Omit<OpMap["rooms.attachUpload"]["params"], "bot" | "room_id">,
  ): Promise<OpMap["rooms.attachUpload"]["result"]>;
  roomsAttachDownload(
    bot: string,
    roomId: string,
    eventId: string,
    attachmentId: string,
  ): Promise<OpMap["rooms.attachDownload"]["result"]>;
  displayStatus(bot: string): Promise<OpMap["display.status"]["result"]>;
  displayThumbnail(bot: string): Promise<OpMap["display.thumbnail"]["result"]>;
  pluginsAudit(bot: string, name: string): Promise<OpMap["plugins.audit"]["result"]>;
  skillsDetail(bot: string): Promise<OpMap["skills.detail"]["result"]>;
}

export class ThreadSendPending extends Error {}

export type BridgeLike = Pick<BridgeClient, "connect" | "request" | "onAny" | "onStatus"> &
  Partial<Pick<BridgeClient, "ownerScope" | "onOwnerScope">>;

export interface Store {
  /** Settles once init has put back what was saved before a restart (or found nothing to put back). */
  resumed: Promise<void>;
  getState(): AppState;
  /** State plus actions, one stable object per state version (for useSyncExternalStore). */
  getSnapshot(): AppState & Actions;
  subscribe(fn: () => void): () => void;
  dispatch(a: Action): void;
  actions: Actions;
  /** Save a manual recovery copy before a waiting request leaves reload storage. */
  onHeldRelease(save: () => boolean): void;
  resumeDrafts(typed: Record<string, string>, offsets?: HeldOffsets): Record<string, string>;
  forgetPeer(id: string): void;
  /** Stops the store's own timers (the sleep sampler `init` starts); a store dropped after `init` calls this. */
  dispose(): void;
}

function lastUserReplied(state: AppState, bot: string): boolean {
  const items = state.chats[bot]?.items ?? [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind === "user") return !!it.reply;
  }
  return false;
}

const errText = (e: unknown) =>
  typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e);

export interface StoreOptions {
  startAtHome?: boolean;
  now?: () => number;
  /** Called for every bridge event after it is applied; the app uses it for system notifications. */
  onEvent?: (ev: BridgeEvent, state: AppState) => void;
  /** Called for every action after it is applied, and once the first state (or a reconnect's re-read) has
   *  loaded; the app uses them for sounds. */
  onAction?: (a: Action, state: AppState) => void;
  onSettled?: () => void;
  /** The snapshot saved before omher last closed (resume.ts), read once the bot list is known. */
  resume?: () => ResumeSnap | null;
  /** Bots hidden from the sidebar before the roster (`omher.hidden`): read once, when the first roster is chosen. */
  hiddenBots?: () => string[];
  /** When the person last saw each bot's automation answers (unix s; null: never recorded). Default: localStorage. */
  watchSeen?: { get(bot: string): number | null; set(bot: string, ts: number): void };
  /** Automation answers found on (re)opening a chat that the person has not seen: the app shows one note per bot. */
  onWatchMissed?: (bot: string, rows: Msg[], state: AppState) => void;
  /** Same-window reload persistence for text-only held queue items (`getStore()` wires `sessionHeldQueueStorage`). */
  heldQueue?: {
    read(): Record<string, SavedHeldItem[]>;
    save(next: Record<string, SavedHeldItem[]>): boolean;
  };
}

/** The automation answers in `msgs` the person has not seen: newer than `seen` and not already in `chat`. A bot with
 *  no record yet (`seen` null) has none, so a first start never floods with old answers. */
export function newWatchRows(chat: Chat | undefined, msgs: readonly Msg[], seen: number | null): Msg[] {
  if (seen === null) return [];
  const have = new Set((chat?.items ?? []).map((i) => i.id));
  return msgs.filter((m) => m.role === "assistant" && m.watch && m.ts > seen && !have.has(m.id));
}

const WATCH_SEEN_KEY = "omher.watchSeen";
const localWatchSeen = {
  get(bot: string): number | null {
    try {
      const v = (JSON.parse((typeof localStorage !== "undefined" && localStorage.getItem(WATCH_SEEN_KEY)) || "{}") as Record<string, unknown>)[bot];
      return typeof v === "number" ? v : null;
    } catch {
      return null;
    }
  },
  set(bot: string, ts: number): void {
    try {
      if (typeof localStorage === "undefined") return;
      const all = JSON.parse(localStorage.getItem(WATCH_SEEN_KEY) || "{}") as Record<string, number>;
      localStorage.setItem(WATCH_SEEN_KEY, JSON.stringify({ ...all, [bot]: ts }));
    } catch {
      /* no storage */
    }
  },
};

/** Every bridge event, after the store applied it (SESSIONS listens for `folder.closed`). */
const bridgeListeners = new Set<(ev: BridgeEvent) => void>();
export function onBridgeEvent(fn: (ev: BridgeEvent) => void): () => void {
  bridgeListeners.add(fn);
  return () => bridgeListeners.delete(fn);
}

export function createStore(transport: BridgeLike, opts: StoreOptions = {}): Store {
  const now = opts.now ?? Date.now;
  let state = initialState();
  if (opts.startAtHome) state = reduce(state, { type: "ui.home" });
  // Bind before the transport can hold a request across reconnect. A peer name can outlive its link.
  const bridge: Pick<BridgeLike, "request"> = {
    request(op, params, ...options) {
      const bot = params && "bot" in params ? params.bot : undefined;
      if (params && typeof bot === "string" && "session" in params && typeof params.session === "string" &&
          (op === "chat.send" || op === "chat.attach" || op === "chat.command" || op === "chat.steer") &&
          archiveBlocksSend(bot, params.session)) {
        return Promise.reject({ code: "changed", message: tr("thread.checkArchive"), sent: false });
      }
      if (params && typeof bot === "string" && bot.includes(":")) {
        const host = state.bots.find(b => b.name === bot)?.host?.host;
        if (!host) return Promise.reject({ code: "changed", message: tr("row.chatChanged"), sent: false });
        return transport.request(op, Object.assign({}, params, { expected_peer_host: host }), ...options);
      }
      return transport.request(op, params, ...options);
    },
  };
  let roomsSeq = 0;
  const listeners = new Set<() => void>();
  let localSeq = 0;
  let snapshot: (AppState & Actions) | null = null;
  let started = false;
  let wakeTimer: ReturnType<typeof setInterval> | null = null;
  let markResumed: () => void = () => {};
  const resumed = new Promise<void>((r) => (markResumed = r));
  const eventFns = new Set<(ev: BridgeEvent) => void>();
  // skills.list per bot: the promise (asked once) and the names, for hoisting tokens when a message is sent
  const skillLists = new Map<string, Promise<Skill[]>>();
  const skillNames = new Map<string, string[]>();
  // commands.list per bot: the composer's `/` menu, asked once (empty rows mean: keep the hint, no menu)
  const slashLists = new Map<string, Promise<SlashCommand[]>>();
  const tokenNames = (text: string, bot: string) => [...new Set(findTokens(text, skillNames.get(bot) ?? []).map((k) => k.name))];

  // Steer queue: what each held row sends (the wire text, a Reply there target, its files), kept out of the state
  let steerOwner: string | undefined;
  let steerSeq = 0;
  type Held = {
    bot: string; text: string; wire: string; target?: string; unopenedHost?: string; reply_to?: string; files?: OutFile[]; historyId?: string;
    /** A legacy recovery has no matching ID in the draft. Keep its old lookup until it leaves the queue. */
    draftId?: string | null;
  };
  type SentTarget = Pick<Held, "bot" | "target" | "unopenedHost" | "reply_to">;
  const held = new Map<string, Held>();
  const sentTargets = new Map<string, SentTarget>();
  const SENT_TARGETS_MAX = 256;
  // A thread archive can finish (and fail) while a file is being read. Retiring
  // the individual delivery keeps that read cancelled even after the thread reopens.
  const deliveries = new Map<string, { key: string; sending: boolean }>();
  const safeToPersist = new WeakMap<Held, boolean>();
  const purgeHeldFor = (key: string, keep?: ReadonlySet<string>) => {
    for (const [id, item] of deliveries) if (item.key === key && !keep?.has(id)) deliveries.delete(id);
    for (const [id, p] of held) if (p.bot === key && !keep?.has(id)) held.delete(id);
    for (const [id, t] of sentTargets) if (t.bot === key && !keep?.has(id)) sentTargets.delete(id);
  };
  const bindHeld = (key: string): Pick<Held, "target" | "unopenedHost"> => {
    const target = heldTarget(state, key);
    if (target) return { target };
    const { bot, session } = chatTarget(key, botNames(state));
    const owner = !session ? state.bots.find((b) => b.name === bot) : undefined;
    return owner ? { unopenedHost: botHostKey(owner) } : {};
  };
  const sameTarget = (p: Held) => {
    if (chatHostMismatch(state, p.bot)) return false;
    if (p.target) return p.target === heldTarget(state, p.bot);
    if (!p.unopenedHost) return false;
    const { bot, session } = chatTarget(p.bot, botNames(state));
    const owner = !session ? state.bots.find((b) => b.name === bot) : undefined;
    return !!owner && botHostKey(owner) === p.unopenedHost && !state.chats[p.bot]?.sessionId;
  };
  type SendGuard = Pick<OpMap["chat.send"]["params"], "expected_session_id" | "expected_history_id">;
  const sendGuard = (key: string, historyId?: string): SendGuard => {
    const chat = state.chats[key];
    return chat?.guardedSend && chat.sessionId && !chatTarget(key, botNames(state)).session
      ? { expected_session_id: chat.sessionId, ...(historyId ? { expected_history_id: historyId } : {}) } : {};
  };
  const flushing = new Set<string>();
  const heldQueueStore = opts.heldQueue;
  let saveForReview: (() => boolean) | undefined;
  const initialSavedHeld = heldQueueStore ? heldQueueStore.read() : {};
  const pendingRestoredQueues = new Map<string, SavedHeldItem[]>(Object.entries(initialSavedHeld));
  let lastSavedHeldJson = pendingRestoredQueues.size ? JSON.stringify(initialSavedHeld) : "";
  let restoringQueue = false;
  let pendingThread: { bot: string; thread: string } | undefined;
  const handoffs = new Map<string, { bot: string; valid: boolean }>();
  const canHandOff = (bot: string, bots: Bot[]) => bots.some(b => b.name === bot && !b.host && b.status === "online");
  const knownHost = new Map<string, string>();
  const hostGen = new Map<string, number>();
  const captureHost = (botName: string) => {
    const cur0 = state.bots.find((b) => b.name === botName);
    const reqHost = cur0 ? botHostKey(cur0) : knownHost.get(botName);
    if (reqHost !== undefined && !knownHost.has(botName)) knownHost.set(botName, reqHost);
    const gen = hostGen.get(botName) ?? 0;
    const absent = () => reqHost !== undefined && reqHost !== "local" && !state.bots.some(b => b.name === botName);
    return {
      same: () => {
        if ((hostGen.get(botName) ?? 0) !== gen) return false;
        const cur = state.bots.find((b) => b.name === botName);
        return !cur || reqHost === undefined || botHostKey(cur) === reqHost;
      },
      // A chat can retain a read marked with its old owner. A name-only menu or list cannot.
      listed() { return this.same() && !absent(); },
      // Only local reads can succeed before a roster. The bridge wrapper refuses an unknown peer.
      resolved: () => reqHost ?? knownHost.get(botName) ?? "local",
    };
  };
  let navigation = 0;
  const applyAction = (a: Action) => {
    let next = reduce(state, a);
    if (next.bots !== state.bots && pickRoomHost(next.bots)?.name !== pickRoomHost(state.bots)?.name) {
      // A late list from the old host must not select a room on its replacement, even on a round trip.
      roomsSeq++;
      if (state.roomsLoaded || state.ui.roomId) {
        next = { ...next, rooms: [], roomsSeatable: null, roomsLoaded: false, roomsChangedIds: [],
          ui: { ...next.ui, roomId: null } };
      }
    }
    if (a.type === "select" || a.type === "ui.thread" || a.type === "ui.session" ||
        a.type === "ui.focusAsk" || a.type === "ui.panel" || a.type === "ui.panelTab" || a.type === "ui.run" ||
        a.type === "ui.settings" || a.type === "ui.draft" || next.ui.view !== state.ui.view) {
      pendingThread = undefined;
      navigation++;
    }
    if (handoffs.size && (a.type === "bots" || a.type === "conn")) {
      for (const transfer of handoffs.values()) {
        if (a.type === "conn" ? a.status !== "open" : !canHandOff(transfer.bot, a.bots)) transfer.valid = false;
      }
    }
    const wasUnopened = a.type === "chat.opened" && !state.chats[a.bot]?.sessionId;
    const prevHer = a.type === "her.session" ? state.herSession[a.bot] : undefined;
    if (next === state) return;
    state = next;
    if (a.type === "bots") {
      const nextHosts = new Map(a.bots.map((b) => [b.name, botHostKey(b)]));
      for (const [name, host] of knownHost) {
        const nextHost = nextHosts.get(name);
        if (host === nextHost || (!nextHost && host === "local")) continue;
        // A peer may disappear for a roster update before returning under the same alias.
        if (nextHost) hostGen.set(name, (hostGen.get(name) ?? 0) + 1);
        skillNames.delete(name);
        skillLists.delete(name);
        slashLists.delete(name);
        counted.delete(name);
      }
      for (const [name, host] of nextHosts) knownHost.set(name, host);
      if (held.size || sentTargets.size) {
        for (const [id, p] of held) {
          if (!p.target && p.unopenedHost) {
            const h = nextHosts.get(p.bot);
            if (h !== undefined && h !== p.unopenedHost) held.set(id, { ...p, unopenedHost: undefined });
          }
        }
        for (const [id, t] of sentTargets) {
          if (!t.target && t.unopenedHost) {
            const h = nextHosts.get(t.bot);
            if (h !== undefined && h !== t.unopenedHost) sentTargets.set(id, { ...t, unopenedHost: undefined });
          }
        }
      }
    } else if (a.type === "send.ok") {
      const p = held.get(a.id);
      held.delete(a.id);
      if (p && state.chats[a.bot]?.items.some((i) => i.kind === "user" && i.id === a.id)) {
        sentTargets.set(a.id, {
          bot: p.bot,
          ...(p.target ? { target: p.target } : {}),
          ...(p.unopenedHost ? { unopenedHost: p.unopenedHost } : {}),
          ...(p.reply_to ? { reply_to: p.reply_to } : {}),
        });
        if (sentTargets.size > SENT_TARGETS_MAX) {
          for (const [sid, st] of sentTargets) {
            if (!state.chats[st.bot]?.items.some((i) => i.kind === "user" && i.id === sid)) sentTargets.delete(sid);
          }
          while (sentTargets.size > SENT_TARGETS_MAX) {
            const oldest = sentTargets.keys().next().value;
            if (oldest === undefined) break;
            sentTargets.delete(oldest);
          }
        }
      }
    } else if (a.type === "send.failed") {
      const p = held.get(a.id);
      if (p?.files && !a.keepFiles) held.set(a.id, { ...p, files: undefined });
    } else if (a.type === "send.unconfirmed") {
      const row = state.chats[a.bot]?.items.find((i): i is MessageItem => i.kind === "user" && i.id === a.id);
      if (row?.steerUnknown && !held.has(a.id)) {
        const t = sentTargets.get(a.id);
        sentTargets.delete(a.id);
        if (t) held.set(a.id, { ...t, bot: a.bot, text: row.text, wire: row.sent ?? row.text });
      }
    } else if (a.type === "chat.cleared" || a.type === "chat.forget") {
      purgeHeldFor(a.bot, a.type === "chat.cleared" ? new Set(state.chats[a.bot].items.map(i => i.id)) : undefined);
    } else if (a.type === "her.session" && prevHer && prevHer !== a.session) {
      const prevKey = folderKey(a.bot, prevHer);
      const nextKey = folderKey(a.bot, a.session);
      const keptIds = new Set((state.chats[nextKey]?.items ?? []).map((i) => i.id));
      const fallbackTarget = heldTarget(state, prevKey);
      for (const [id, p] of held) {
        if (p.bot !== prevKey) continue;
        if (keptIds.has(id)) held.set(id, { ...p, bot: nextKey, target: p.target ?? fallbackTarget });
        else held.delete(id);
      }
      for (const [id, t] of sentTargets) {
        if (t.bot !== prevKey) continue;
        if (keptIds.has(id)) sentTargets.set(id, { ...t, bot: nextKey, target: t.target ?? fallbackTarget });
        else sentTargets.delete(id);
      }
    } else if (a.type === "chat.opened" && (held.size || sentTargets.size)) {
      if (wasUnopened && !a.bot.startsWith("fold:")) {
        const owner = state.bots.find((b) => b.name === a.bot);
        const resolved = heldTarget(state, a.bot);
        if (owner && resolved) {
          const host = botHostKey(owner);
          for (const [id, p] of held) {
            if (p.bot === a.bot && !p.target && p.unopenedHost === host) {
              held.set(id, { ...p, target: resolved, unopenedHost: undefined });
            }
          }
          for (const [id, t] of sentTargets) {
            if (t.bot === a.bot && !t.target && t.unopenedHost === host) {
              sentTargets.set(id, { ...t, target: resolved, unopenedHost: undefined });
            }
          }
        }
      }
      if (sentTargets.size) {
        const liveIds = new Set((state.chats[a.bot]?.items ?? []).map((i) => i.id));
        for (const [id, t] of sentTargets) {
          if (t.bot === a.bot && !liveIds.has(id)) sentTargets.delete(id);
        }
      }
    }
    snapshot = null;
    for (const l of [...listeners]) l();
    opts.onAction?.(a, state);
    // Streaming text changes the active turn only. No queue head, receipt or
    // history anchor can change until a row arrives or the turn changes state.
    if (!restoringQueue && !(a.type === "event" && (a.ev.event === "delta" || a.ev.event === "thinking"))) flushQueues();
  };
  // Sessions can restore their own chats through Store.dispatch. A bridge read
  // must carry its owner even if the bot left the roster before the reply.
  type Opened = Extract<Action, { type: "chat.opened" }>;
  const dispatch: (a: Exclude<Action, Opened> | (Opened & { host: string })) => void = applyAction;
  // Thread chats (`fold:<bot>:<thread>` keys threadRoute made) and the ones removed here: a removed thread's held
  // rows never go out, not even when the archive itself ends its turn
  const threadKeys = new Set<string>();
  const archiveKey = (bot: string, thread: string) => threadArchiveKey(knownHost.get(bot) ?? "local", bot, thread);
  const archiveBlocksSend = (bot: string, thread: string) => state.threadArchives.has(archiveKey(bot, thread));
  const archiveOwner = (bot: string) => {
    const owner = captureHost(bot);
    const connection = state.connectionId;
    return () => state.conn === "open" && state.connectionId === connection && owner.listed();
  };
  type UnsentInput = { row: MessageItem; request?: Held };
  const archiveInputs = (key: string) => {
    const chat = state.chats[key];
    const pending: UnsentInput[] = [];
    if (!chat) return pending;
    const unsent = new Set(unsentRows(chat));
    for (const row of chat.items) {
      if (row.kind !== "user") continue;
      const delivery = deliveries.get(row.id);
      if (!unsent.has(row) && !delivery) continue;
      const request = held.get(row.id);
      if (delivery?.sending) {
        pending.push({ row: { ...row, steerUnknown: true }, request: request && { ...request, files: undefined } });
      } else pending.push({ row, request });
    }
    return pending;
  };
  // Hermes archives server history only. Keep this tab's unsent rows for
  // the original conversation if the archive fails or the thread returns.
  const archivedInputs = new Map<string, UnsentInput[]>();
  const restoreArchiveInputs = (bot: string, thread: string) => {
    const archive = archiveKey(bot, thread);
    if (state.threadArchives.has(archive)) return;
    const previous = archivedInputs.get(archive);
    if (!previous) return;
    archivedInputs.delete(archive);
    const key = threadKey(bot, thread);
    for (const { row, request } of previous) {
      const id = `local-${++localSeq}`;
      if (request) held.set(id, request);
      dispatch({ type: "local.user", bot: key, id, text: row.text, now: now(), sent: row.sent ?? request?.wire,
        files: row.files, skills: row.skills, reply: row.reply, silent: true });
      if (row.steerUnknown || row.steerPending) dispatch({ type: "send.unconfirmed", bot: key, id });
      else dispatch({ type: "send.failed", bot: key, id, error: row.error ?? tr("thread.pausedForArchive"), keepFiles: true });
    }
  };
  /** A thread chat whose thread is removed, archived or no longer listed: nothing of it is sent. */
  const threadGone = (key: string) => {
    if (!threadKeys.has(key)) return false;
    const { bot, session } = chatTarget(key, botNames(state));
    return !session || archiveBlocksSend(bot, session) || !(state.threads[bot] ?? []).some((r) => r.thread === session);
  };
  /** Synchronously mirror confirmed waiting text-only queue items into sessionStorage so a page reload (Ctrl+R / F5)
   *  keeps them queued in the timeline instead of dropping them. In-flight steers and file-bearing items are left
   *  out (in-flight steers may already be in Hermes; file closures cannot cross reload and fall back to heldDrafts). */
  const persistHeldQueues = (leaving?: string): boolean => {
    if (!heldQueueStore) return true;
    const out: Record<string, SavedHeldItem[]> = {};
    for (const [key, items] of pendingRestoredQueues) {
      if (items.length && !threadGone(key)) out[key] = items;
    }
    for (const [key, c] of Object.entries(state.chats)) {
      if (threadGone(key) || !c.queue?.length) continue;
      const rows: SavedHeldItem[] = [];
      for (const id of c.queue) {
        if (id === leaving) continue;
        const p = held.get(id);
        if (!p || p.files?.length) continue;
        const rowIdx = c.items.findIndex((i) => i.kind === "user" && i.id === id);
        const row = rowIdx >= 0 ? (c.items[rowIdx] as MessageItem) : undefined;
        if (!row || !row.held || c.steering === id || row.autoSteer || row.steerUnknown || row.steerPending) continue;
        // Payloads are immutable. Recheck a replacement, not every streamed token.
        if (!safeToPersist.has(p)) safeToPersist.set(p, maskSecrets(p.text) === p.text &&
          (p.wire === p.text || maskSecrets(p.wire) === p.wire));
        if (!safeToPersist.get(p)) continue;
        let afterId: string | undefined;
        for (let j = rowIdx - 1; j >= 0; j -= 1) {
          const prev = c.items[j];
          if ((prev.kind === "user" || prev.kind === "assistant") && !prev.held && !prev.waiting && !prev.id.startsWith("local-")) {
            afterId = prev.id;
            break;
          }
        }
        if (p.draftId === undefined) p.draftId = randomId();
        rows.push({
          draftId: p.draftId ?? undefined,
          text: p.text,
          wire: p.wire,
          tsMs: Math.round(row.ts * 1000),
          ...(p.target ? { target: p.target } : {}),
          ...(row.heldDuplicate ? { guard: "review" } : p.historyId ? { guard: "history" } : {}),
          ...(afterId ? { afterId } : {}),
          ...(p.reply_to ? { reply_to: p.reply_to } : {}),
          ...(row.reply ? { reply: row.reply } : {}),
          ...(row.skills?.length ? { skills: row.skills } : {}),
        });
      }
      if (rows.length) out[key] = out[key] ? [...out[key], ...rows] : rows;
    }
    const nextJson = Object.keys(out).length ? JSON.stringify(out) : "";
    if (nextJson === lastSavedHeldJson) return true;
    if (!heldQueueStore.save(out)) return false;
    lastSavedHeldJson = nextJson;
    return true;
  };
  // A new tab can inherit sessionStorage and reload before bots.list or chat.open
  // returns. Keep the text, but retire its send target before the first request.
  if (pendingRestoredQueues.size && typeof window !== "undefined") {
    const entry = window.performance?.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
    const manual = window.history?.state?.omherHeldManual === true;
    if (entry?.type !== "reload" || manual) {
      for (const [key, items] of pendingRestoredQueues) {
        pendingRestoredQueues.set(key, items.map(item => ({ ...item, target: undefined })));
      }
      // A failed write leaves the copied send targets in session storage.
      // Keep the manual-only decision on this history entry through a reload.
      const saved = persistHeldQueues();
      if (!saved || manual) {
        try {
          const state = { ...window.history.state };
          if (saved) delete state.omherHeldManual;
          else state.omherHeldManual = true;
          window.history.replaceState(state, "");
        } catch { /* a restricted web view can also refuse history edits */ }
      }
    }
  }
  // Once a request leaves this tab, its outcome can be unknown. Retire the reloadable
  // copy first, or keep the text here for an explicit retry and make no request.
  const releaseHeld = (bot: string, id: string) => {
    const row = state.chats[bot]?.items.find(item => item.kind === "user" && item.id === id);
    // An immediate steer is still in the composer and was never reloadable.
    const queued = row?.kind === "user" && !row.autoSteer;
    if ((!queued || saveForReview?.() !== false) && persistHeldQueues(id)) return true;
    dispatch({ type: "queue.detach", bot, id, error: tr("oob.storage") });
    return false;
  };
  /** Re-enqueue saved held items for `key` right after its first `chat.opened` completes. */
  const restoreHeldQueue = (key: string) => {
    const saved = pendingRestoredQueues.get(key);
    if (!saved?.length) return;
    pendingRestoredQueues.delete(key);
    if (threadGone(key)) {
      persistHeldQueues();
      return;
    }
    // Capture server rows before dispatching so two identical queued items do not dedupe each other,
    // and suppress flushQueues/persistHeldQueues mid-batch so multi-item queues are restored atomically.
    const existing = state.chats[key]?.items ?? [];
    const thread = !!chatTarget(key, botNames(state)).session;
    const canGuard = !!state.chats[key]?.guardedSend || thread;
    restoringQueue = true;
    try {
      for (const item of saved) {
        const anchor = item.afterId ? existing.findIndex((i) => i.id === item.afterId) : -1;
        const scope = anchor >= 0 ? existing.slice(anchor + 1) : existing;
        const dup = scope.some(
          (i) =>
            i.kind === "user" &&
            !i.held &&
            i.ts * 1000 >= item.tsMs - 1_000 &&
            (i.text === item.text || i.text === item.wire || i.sent === item.wire),
        );
        const binding = canGuard ? item.target : undefined;
        const matches = !!binding && binding === heldTarget(state, key);
        // Only legacy main-chat records use text to infer prior delivery.
        if (!thread && !item.guard && matches && dup) continue;
        // A different phone can submit the same text. Without a receipt keep each
        // original for copying, and never steer or send it automatically.
        const heldDuplicate = item.guard === "review" || (matches && dup);
        const historyId = matches && item.guard === "history" ? state.chats[key]?.guardedSend?.historyId : undefined;
        const target = heldDuplicate || (item.guard && !historyId) ? undefined : binding;
        const id = `local-${++localSeq}`;
        held.set(id, { bot: key, target, historyId, text: item.text, wire: item.wire, draftId: item.draftId ?? null, ...(item.reply_to ? { reply_to: item.reply_to } : {}) });
        dispatch({
          type: "local.user",
          bot: key,
          id,
          text: item.text,
          now: Math.max(item.tsMs, now()),
          sent: item.wire,
          sendHistoryId: historyId,
          ...(heldDuplicate ? { heldDuplicate: true } : {}),
          ...(item.reply ? { reply: item.reply } : {}),
          ...(item.skills?.length ? { skills: item.skills } : {}),
          held: true,
          silent: true,
        });
      }
    } finally {
      restoringQueue = false;
    }
    flushQueues();
  };
  /** Every chat whose held head can go out now sends it (exactly once: it leaves the queue before the request). */
  const flushQueues = () => {
    for (const bot of Object.keys(state.chats)) {
      if (threadGone(bot)) continue;
      const id = queueReady(state, bot);
      if (id && !flushing.has(bot)) void sendHeld(bot, id);
      // a message now held behind a turn (any path: typed, files, put back by a refused steer)
      if (waitsOnRead(state.chats[bot]) && !quietFor.has(bot)) watchTurn(bot);
    }
    persistHeldQueues();
  };
  const targetChanged = (error: unknown) => (error as { code?: string } | null)?.code === "changed";
  const submissionFailed = (bot: string, id: string, error: unknown, historyId?: string) => {
    if (replyUnconfirmed(error, answerMayHaveReached(bot))) {
      const request = held.get(id);
      if (request?.files) held.set(id, { ...request, files: undefined });
      dispatch({ type: "send.unconfirmed", bot, id });
    } else dispatch({ type: "send.failed", bot, id, error: historyId && targetChanged(error) ? tr("sq.changed") : errText(error) });
  };
  const beginDelivery = (key: string, id: string, historyId?: string) => {
    const delivery = { key, sending: false };
    deliveries.set(id, delivery);
    const { bot, session } = chatTarget(key, botNames(state));
    const owner = captureHost(bot);
    const connection = state.connectionId;
    const target = heldTarget(state, key);
    const epoch = state.mainChatEpochs.get(key);
    const check = () => {
      if (deliveries.get(id) !== delivery || connection !== state.connectionId || !owner.same() ||
          epoch !== state.mainChatEpochs.get(key) || target !== heldTarget(state, key) ||
          chatHostMismatch(state, key) || (session && archiveBlocksSend(bot, session))) {
        throw new Error(tr("sq.changed"));
      }
    };
    return {
      check,
      submit() { check(); delivery.sending = true; },
      fail(error: unknown) {
        if (!deliveries.has(id)) return;
        if (delivery.sending) submissionFailed(key, id, error, historyId);
        else dispatch({ type: "send.failed", bot: key, id, error: historyId && targetChanged(error) ? tr("sq.changed") : errText(error) });
      },
      finish() { deliveries.delete(id); },
    };
  };
  const prepareFiles = async (
    to: { bot: string; session?: string } & SendGuard,
    files: OutFile[], check: () => void,
  ) => {
    if (remoteOnly()) throw new Error(tr("remote.noFiles"));
    const results: AttachResult[] = [];
    for (const f of files) {
      try {
        check();
        const data_base64 = await f.read();
        check();
        results.push(await bridge.request("chat.attach", { ...to, kind: f.attach, name: f.name, data_base64 }));
      } catch (e) {
        if (to.expected_history_id && targetChanged(e)) throw e;
        throw new Error(tr("att.failed", { name: f.name, error: errText(e) }));
      }
    }
    return results;
  };
  const attachmentIds = (results: AttachResult[]) => results.map(r => r.attachment_id).filter((id): id is string => !!id);
  const sendHeld = async (bot: string, id: string) => {
    const p = held.get(id);
    if (!p || !sameTarget(p) || !releaseHeld(bot, id)) return;
    const to = { ...chatTarget(bot, botNames(state)), ...sendGuard(bot, p.historyId) };
    const historyId = !to.session && state.chats[bot]?.guardedSend?.historyId;
    const delivery = beginDelivery(bot, id, p.historyId);
    flushing.add(bot);
    try {
      dispatch({ type: "queue.take", bot, id, now: now() });
      try {
        if (!sameTarget(p)) throw new Error(tr("sq.changed"));
        let wire = p.wire;
        let attachment_ids: string[] = [];
        if (p.files?.length) {
          const results = await prepareFiles(to, p.files, delivery.check);
          attachment_ids = attachmentIds(results);
          wire = promptText(p.text, results);
        }
        delivery.submit();
        // queued: when Hermes is still busy (its own next turn: a steer it took during the final answer, or one held
        // through a compression), this waits behind it in Hermes' FIFO instead of steering or interrupting it
        const r = await bridge.request("chat.send", {
          ...to,
          ...(historyId ? { expected_history_id: historyId } : {}),
          text: wire,
          ...(p.reply_to ? { reply_to: p.reply_to } : {}),
          ...(attachment_ids.length ? { attachment_ids } : {}),
          queued: true,
        });
        dispatch({ type: "send.ok", bot, id, now: now(), paused: r?.paused, inputId: r?.input_id });
        idleLater(bot, id);
      } catch (e) {
        delivery.fail(e);
      }
    } finally {
      delivery.finish();
      flushing.delete(bot);
      flushQueues();
    }
  };
  /** Files and text to one chat: `key` is the chat on the page (its rows, steer queue and Reply there chip), `to`
   *  where the bridge sends it (the main chat, or a thread's session). Each file is attached in that same chat
   *  (`chat.attach`), then the text goes; if any attach fails, nothing is sent. */
  const sendFiles = async (key: string, to: { bot: string; session?: string }, text: string, files: OutFile[], historyId?: string) => {
    // a file of this computer never goes to a bot on the server (rule 47); the composer offers none there either
    if (remoteOnly()) throw new Error(tr("remote.noFiles"));
    if (chatHostMismatch(state, key)) throw new Error(tr("oob.target"));
    // no `$skill` hoist with files: Hermes takes no files with a slash command (the composer stops it first; a skill
    // list refreshed under an open box can still slip past it), so the text goes as typed and no skill is recorded
    const chip = state.replyTo[key] ?? null;
    if (chip?.moved) throw new Error(tr("cmp.replyMoved"));
    const reply = chip ? { source: chip.source, label: chip.place } : undefined;
    if (mustHold(state, key)) {
      // held with its files: they are attached when it goes out (an attach stages for the very next send)
      const id = `local-${++localSeq}`;
      const t = text.trim();
      const wire = t;
      const shown: SentFile[] = files.map(({ name, size, kind, url }) => ({ name, size, kind, url }));
      holdIfBusy(
        key,
        id,
        { text, wire, files, historyId, ...(chip ? { reply_to: chip.session_id } : {}) },
        { type: "local.user", bot: key, id, text: t, now: now(), reply, files: shown, sent: wire },
      );
      if (chip && state.replyTo[key] === chip) dispatch({ type: "reply.set", bot: key, chip: null });
      return;
    }
    const guard = sendGuard(key, historyId);
    const id = `local-${++localSeq}`;
    const delivery = beginDelivery(key, id, historyId);
    const owner = captureHost(to.bot);
    try {
      const results = await prepareFiles({ ...to, ...guard }, files, delivery.check);
      delivery.submit();
      const attachment_ids = attachmentIds(results);
      const sent = promptText(text, results);
      const shown: SentFile[] = files.map(({ name, size, kind, url }) => ({ name, size, kind, url }));
      dispatch({ type: "local.user", bot: key, id, text: text.trim(), now: now(), reply, files: shown, sent, sendHistoryId: historyId });
      if (chip && state.replyTo[key] === chip) dispatch({ type: "reply.set", bot: key, chip: null });
      try {
        delivery.check();
        const r = await bridge.request("chat.send", {
          ...to,
          ...guard,
          text: sent,
          ...(chip ? { reply_to: chip.session_id } : {}),
          ...(attachment_ids.length ? { attachment_ids } : {}),
        });
        dispatch({ type: "send.ok", bot: key, id, now: now(), paused: r?.paused, inputId: r?.input_id });
      } catch (e) {
        delivery.fail(e);
      }
    } catch (e) {
      // A reset retires the composer's upload and its error. Keep this refusal beside
      // the original text even if the person has already typed another draft.
      const current = state.chats[key];
      if (!historyId || !owner.same() || current?.sessionId !== guard.expected_session_id ||
          (!targetChanged(e) && current?.guardedSend?.historyId === historyId)) throw e;
      const shown = files.map(({ name, size, kind }) => ({ name, size, kind, url: null }));
      dispatch({ type: "local.user", bot: key, id, text: text.trim(), now: now(), reply, files: shown, silent: true, sendHistoryId: historyId });
      dispatch({ type: "send.failed", bot: key, id, error: tr("sq.changed") });
    } finally {
      delivery.finish();
    }
  };
  /** A send Hermes ran no turn for (a command it answered at once) must not hold the queue forever. */
  const idleLater = (bot: string, id: string) => {
    setTimeout(() => dispatch({ type: "queue.idle", bot, id }), PENDING_TURN_MS);
  };
  /** A held row of `bot`: the text it carries, or null when it is not waiting. */
  const heldRow = (bot: string, id: string) =>
    state.chats[bot]?.queue?.includes(id) ? (held.get(id) ?? null) : null;
  /** After a turn: drop the texts kept for rows that can no longer go out (steered in and read, or gone). */
  const pruneHeld = (bot: string) => {
    const c = state.chats[bot];
    for (const [id, p] of held) {
      if (p.bot !== bot || c?.pendingTurn === id) continue;
      const row = c?.items.find((i) => i.kind === "user" && i.id === id);
      if (!row || (row.kind === "user" && !row.held && !row.steerUnknown && !row.steerPending && !row.error &&
          (!row.sendHistoryId || row.steered || row.inputId))) held.delete(id);
    }
    for (const [id, t] of sentTargets) {
      if (t.bot !== bot || c?.pendingTurn === id) continue;
      const row = c?.items.find((i) => i.kind === "user" && i.id === id);
      if (!row || (row.kind === "user" && !row.held && !row.steerUnknown && !row.steerPending && !row.error)) sentTargets.delete(id);
    }
  };
  /** Typed in chat `key` (a bot's main chat or a thread) while its turn runs: steered into that turn at once
   *  (messenger style: the bot keeps working and takes it in, no interrupt). Where it cannot be steered (files, a
   *  Reply there target, a `/` command Hermes runs itself, no turn yet, the bridge coming back, a refused steer ahead
   *  of it) it is held (steer queue) and sent when the turn ends. False when nothing runs there:
   *  send it now. */
  /** A slash command typed while `key`'s turn runs, done at once as Claude Code does it mid-turn: `/usage` and
   *  `/status` run beside the turn (`chat.command`, their answer shows above the running one) and `/model` opens the
   *  header's picker of that chat, a thread's own in a thread (a pick then applies from the next turn). True when it was one of those; every other command
   *  and any message wait in the queue as before. `/model` with an argument waits too: it is Hermes' own form. */
  const runNow = (key: string, bot: string, text: string, session?: string): boolean => {
    const c = state.chats[key];
    if (!c?.turn) return false;
    const m = RUN_NOW.exec(text.trim());
    if (!m) return false;
    const name = m[1].toLowerCase();
    if (name === "model") {
      if (m[2].trim()) return false;
      // a thread whose model is not known yet (not read, or its first read failed) has no picker to open: the
      // command waits, as any other does
      if (session && (!c.loaded || (c.openError && !c.model))) return false;
      // a thread's own picker (its header's), which changes that thread only
      openModelPicker(session ? key : bot);
      return true;
    }
    void bridge.request("chat.command", session ? { bot, session, text: text.trim() } : { bot, text: text.trim() }).catch(fail);
    return true;
  };
  const queueFull = (key: string, retrying?: string) => {
    const c = state.chats[key];
    // A reply can mark a steer read before its receipt returns it to this queue.
    const pending = c.items.filter(i => i.kind === "user" && i.steerPending && i.id !== retrying);
    return (pendingRestoredQueues.get(key)?.length ?? 0) + (c.queue?.length ?? 0) + pending.length >= MAX_HELD_ITEMS;
  };
  const holdIfBusy = (key: string, id: string, p: Pick<Held, "text" | "wire" | "reply_to" | "files" | "historyId">, row: Extract<Action, { type: "local.user" }>) => {
    if (!mustHold(state, key)) return false;
    if (queueFull(key)) throw new Error(tr("sq.full"));
    const c = state.chats[key];
    held.set(id, { bot: key, ...bindHeld(key), ...p });
    // only behind rows that are themselves being steered in: never ahead of one that waits
    const ahead = (c?.queue ?? []).every((q) => c?.items.some((i) => i.kind === "user" && i.id === q && i.autoSteer));
    // a thread the bot just opened: its task's turn is on its way (SPLIT_WAIT), so this is steered into that turn too
    const steer = !!(c?.turn || c?.pendingTurn?.startsWith(SPLIT_WAIT)) && !c?.stale && !p.files?.length && !p.reply_to && !p.wire.trimStart().startsWith("/") && ahead;
    dispatch({ ...row, held: true, sendHistoryId: p.historyId, ...(steer ? { steer } : {}) });
    steerNext(key);
    rereadStale(key);
    return true;
  };
  // A refresh shares the in-flight call and its deadline. A confirmed change of
  // machine releases the waiters immediately, even if the old transport is silent.
  type ChatRead = { bot: string; job: Promise<void>; valid: boolean; retire: () => void };
  const reading = new Map<string, ChatRead>();
  const threadOpens = new Map<string, ChatRead>();
  const readOnce = (
    bot: string, key: string, group: Map<string, ChatRead>, work: (current: () => boolean) => Promise<void>,
  ): Promise<void> => {
    const on = group.get(key);
    if (on) return on.job;
    const thread = group === threadOpens;
    let timer: ReturnType<typeof setTimeout>;
    let release!: () => void;
    let failRead!: (reason: unknown) => void;
    const job = new Promise<void>((resolve, reject) => {
      release = resolve;
      failRead = thread ? release : reject;
    }).finally(() => {
      clearTimeout(timer);
      if (group.get(key) === read) group.delete(key);
    });
    const read: ChatRead = {
      bot, job, valid: true,
      retire() {
        read.valid = false;
        group.delete(key);
        release();
      },
    };
    group.set(key, read);
    timer = setTimeout(() => {
      if (read.valid) {
        read.valid = false;
        if ((thread || !key.startsWith("fold:")) && !state.chats[key]?.loaded) {
          dispatch({ type: "chat.failed", bot: key, message: READ_LOST });
        }
      }
      failRead({ code: "timeout", message: READ_LOST });
    }, CHAT_READ_MS);
    work(() => read.valid).then(release, failRead);
    return job;
  };
  const readChat = (key: string): Promise<void> => {
    const target = key.startsWith("fold:") ? chatTarget(key, botNames(state)) : null;
    return readOnce(target?.bot ?? key, key, reading, current => {
      if (!target) return loadChat(key, current);
      if (target.session && state.herSession[target.bot] === target.session) return actions.openHer(target.bot).then(() => {});
      return rereadThreads(target.bot);
    });
  };
  /** readChat for a loaded chat while the bridge is up, then `then`. False when no read started (not loaded, the
   *  bridge is down, or one is already in flight). */
  const reread = (key: string, then?: () => void): boolean => {
    if (!state.chats[key]?.loaded || state.conn !== "open" || reading.has(key)) return false;
    void readChat(key)
      .catch(() => {})
      .finally(() => then?.());
    return true;
  };
  /** A chat still unread since the bridge came back (`stale`) holds every message on that read. The reconnect's own
   *  re-read can be lost (its bots.list fails when the link flaps again on wake) and nothing else asks: a message
   *  typed there would wait for good. So the message reads the chat again itself; once read, it goes out. */
  const rereadStale = (key: string) => {
    if (state.chats[key]?.stale) reread(key);
  };
  /** A chat holding a message that only a read can release: behind a turn, or on a chat unread since a reconnect. */
  const waitsOnRead = (c: Chat | undefined) => !!c?.queue?.length && (!!c.turn || !!c.stale);
  /** Per chat: the timer of a turn that holds a message and has gone quiet, and how long it waits. */
  const quiet = new Map<string, ReturnType<typeof setTimeout>>();
  const quietFor = new Map<string, number>();
  /** A message held behind a turn waits for that turn's end, and one held on a stale chat for its re-read. When the
   *  end is lost (the socket stayed up, the event did not come) or the reconnect's re-read is lost, nothing else would
   *  ever send it: after TURN_QUIET_MS with no event for the chat it is read again, and Hermes' `running` decides
   *  (idle: the turn ends here and the queue flushes; running: wait again). Armed only while something is held there;
   *  every event of that chat starts the wait over at its shortest. */
  const watchTurn = (key: string, wait = TURN_QUIET_MS) => {
    clearTimeout(quiet.get(key));
    quiet.delete(key);
    quietFor.delete(key);
    const c = state.chats[key];
    if (!waitsOnRead(c)) return;
    quietFor.set(key, wait);
    quiet.set(
      key,
      setTimeout(() => {
        quiet.delete(key);
        const c = state.chats[key];
        const next = Math.min(wait * 2, TURN_QUIET_MAX_MS);
        // no read now (the bridge is down, or one is running): wait again; the reconnect's own re-read may settle it
        if (waitsOnRead(c)) {
          if (!reread(key, () => watchTurn(key, next))) watchTurn(key, next);
        } else quietFor.delete(key);
      }, wait),
    );
  };
  /** The queue head of `key`, when it is a message being steered in and nothing is steering: steer it now. */
  const steerNext = (key: string) => {
    const c = state.chats[key];
    const head = c?.queue?.[0];
    if (!head || !c.turn || c.steering) return;
    if (c.items.some((i) => i.kind === "user" && i.id === head && i.autoSteer)) void actions.queueSteer(head, key);
  };
  const fail = (e: unknown) => dispatch({ type: "error", message: errText(e) });
  const botArg = (bot?: string) => bot ?? state.selectedBot;

  /** The bridge (or the session's route) call behind respondClarify; the store marks the ask answered once it is taken. */
  const clarifyOut = new Map<string, Promise<unknown>>();
  const staleAnswer = (b: string, request_id: string, e: unknown) => {
    if (!e || typeof e !== "object" || !("code" in e) || e.code !== "stale_prompt") return false;
    dispatch({ type: "event", ev: { event: "prompt.expired", bot: b, request_id, reason: "cancelled", outcome: "gone" }, now: now() });
    return true;
  };
  const answerMayHaveReached = (b: string) => {
    const chat = state.chats[b];
    return (!chat?.turn && chat?.lastTurn?.outcome === "interrupted") ||
      (!b.startsWith("agent:") && chatTarget(b, botNames(state)).bot.includes(":"));
  };
  /** Single host-binding gate for transcript-driven actions that mutate server state: refuses when a same-named bot
   *  moved to another server and the chat has not re-opened on the replacement yet. */
  const chatKeyOf = (bot: string, session?: string | null): string => (session ? folderKey(bot, session) : bot);
  const assertChatHost = (chatKey: string): void => {
    if (chatHostMismatch(state, chatKey)) {
      const err = new Error(tr("oob.target"));
      fail(err);
      throw err;
    }
  };
  const chatRequest = <K extends keyof OpMap>(
    chatKey: string,
    op: K,
    params: OpMap[K]["params"],
  ): Promise<OpMap[K]["result"]> => {
    try {
      assertChatHost(chatKey);
    } catch (e) {
      return Promise.reject(e);
    }
    return bridge.request(op, params);
  };
  const pendingAnswer = (b: string, attempt: Sending<string>) =>
    state.chats[b]?.items.some(i => (i.kind === "clarify" || i.kind === "approval") && i.delivery === attempt);
  const sendClarify = async (b: string, requestId: string, answer: string | ClarifyAnswers): Promise<unknown> => {
    const words = typeof answer === "string" ? answer : tr("card.givenOfTotal", {
      given: String(Object.values(answer).filter(v => v !== null).length), n: String(Object.keys(answer).length),
    });
    const delivery = { kind: "sending", choice: words } as const;
    dispatch({ type: "clarify.delivery", bot: b, request_id: requestId, delivery });
    try {
      assertChatHost(b);
      const route = chatRoute(b);
      const say = (x: string | ClarifyAnswers) => {
        if (route) return route.clarify(requestId, x);
        if (isSessionChat(b)) return Promise.reject(new Error(tr("ask.sessionEnded")));
        return chatRequest(
          b,
          "clarify.respond",
          typeof x === "string" ? { bot: b, request_id: requestId, answer: x } : { bot: b, request_id: requestId, answers: x },
        );
      };
      await say(answer);
      if (!pendingAnswer(b, delivery)) return;
      dispatch({ type: "clarify.resolved", bot: b, request_id: requestId, answer: words,
        ...(typeof answer === "string" ? {} : { answers: answer }) });
    } catch (e) {
      if (!pendingAnswer(b, delivery) || staleAnswer(b, requestId, e)) return;
      dispatch({ type: "clarify.delivery", bot: b, request_id: requestId, delivery: afterRespond(words, e, answerMayHaveReached(b)) });
      fail(e);
      return e;
    }
  };

  const watchSeen = opts.watchSeen ?? localWatchSeen;
  /** The person saw `bot`'s automation answers up to now. */
  const markWatchSeen = (bot: string) => watchSeen.set(bot, now() / 1000);
  /** Answers in a (re)opened chat the person has not seen: unread, and one note for the bot. */
  const counted = new Map<string, number>(); // per bot: the newest missed answer already counted (a re-peek adds none)
  const catchUpWatch = (bot: string, msgs: readonly Msg[]) => {
    const seen = watchSeen.get(bot);
    if (seen === null || bot === state.selectedBot) return markWatchSeen(bot);
    const rows = newWatchRows(state.chats[bot], msgs, Math.max(seen, counted.get(bot) ?? -Infinity));
    if (!rows.length) return;
    counted.set(bot, Math.max(...rows.map((m) => m.ts)));
    dispatch({ type: "watch.missed", bot, count: rows.length });
    opts.onWatchMissed?.(bot, rows, state);
  };
  // A roster update may join an open started on the previous host. Its failure belongs
  // to that host too. Give both outcomes the same bounded path to the new transcript.
  const reopenMoved = (bot: string, key: string, retries: number, reopen: () => Promise<void>, reason = READ_LOST) => {
    const chat = state.chats[key];
    if (retries < 2 && (!chat?.loaded || chat.stale || chatHostMismatch(state, key)) &&
        state.conn === "open" && state.bots.some(b => b.name === bot)) return reopen();
    if (!chat?.loaded) dispatch({ type: "chat.failed", bot: key, message: reason, hostChanged: true });
  };
  /** `current`: false once a newer read of the chat has started (readChat), and then this read's answer is dropped. */
  const loadChat = async (bot: string, active: () => boolean = () => true, retries = 0, existingOnly = false): Promise<void> => {
    const hostGuard = captureHost(bot);
    const before = state.chats[bot];
    const change = before?.historyChange;
    const current = () => active() && state.chats[bot]?.historyChange === change;
    const moved = (reason?: string) => reopenMoved(bot, bot, retries, () => loadChat(bot, active, retries + 1, existingOnly), reason);
    let res: ChatOpenResult;
    const since = now();
    try {
      res = await bridge.request("chat.open", existingOnly ? { bot, existing_only: true } : { bot });
    } catch (e) {
      if (!current()) return;
      if (!hostGuard.same()) return moved(errText(e));
      if (existingOnly) {
        if ((e as { code?: string } | null)?.code === "not_found") throw new Error(tr("row.clearEmpty"));
        throw e;
      }
      // Without this the chat stays unloaded and the timeline shows "Loading…" forever (bot offline).
      dispatch({ type: "chat.failed", bot, message: errText(e) });
      throw e;
    }
    if (!current()) return;
    if (!hostGuard.same()) return moved();
    catchUpWatch(bot, res.messages);
    dispatch({ type: "chat.opened", bot, res, now: now(), since, host: hostGuard.resolved(), before });
    restoreHeldQueue(bot);
  };
  /** A bot outside the sidebar list: ask its existing Bot Chat for the prompts waiting on the person. The bridge
   *  replays them as approval/clarify events, which reach Needs you; the chat itself is not kept, the bot is not
   *  listed, and a bot with no Bot Chat yet gets none (`existing_only`; it answers not_found, which is fine).
   *  One peek per bot at a time. */
  const peeking = new Set<string>();
  const peekAsks = async (bot: string) => {
    if (peeking.has(bot)) return;
    peeking.add(bot);
    const owner = captureHost(bot);
    const change = state.chats[bot]?.historyChange;
    try {
      const res = await bridge.request("chat.open", { bot, existing_only: true });
      if (owner.listed() && change === state.chats[bot]?.historyChange) catchUpWatch(bot, res.messages ?? []);
    } catch {
      /* no Bot Chat, or it cannot start: nothing can be waiting in it */
    } finally {
      peeking.delete(bot);
    }
  };
  /** Every bot outside the list whose chat is not loaded: asked at start, after a reconnect (events were missed),
   *  and when the bot list changes (a new profile). bots.list reads offline for any profile not attached yet, so
   *  this does not filter by status. */
  const peekUnlisted = () => selectUnlisted(state).filter((b) => !state.chats[b.name]?.loaded).map((b) => peekAsks(b.name));
  const latestList = new Map<string, object>();
  const beginListRead = (bot: string, kind: "elsewhere" | "routines" | "models") => {
    const key = kind + "/" + bot;
    const owner = captureHost(bot);
    latestList.set(key, owner);
    return () => latestList.get(key) === owner && owner.listed();
  };
  const loadElsewhere = async (bot?: string) => {
    const b = botArg(bot);
    if (!b) return;
    const current = beginListRead(b, "elsewhere");
    try {
      const r = await bridge.request("elsewhere.list", { bot: b });
      if (current() && (!(b in state.elsewhere) || JSON.stringify(r.sessions) !== JSON.stringify(state.elsewhere[b]))) {
        dispatch({ type: "elsewhere", bot: b, sessions: r.sessions });
      }
    } catch (e) {
      if (current()) fail(e);
    }
  };
  const loadRoutines = async (bot?: string) => {
    const b = botArg(bot);
    if (!b) return;
    const current = beginListRead(b, "routines");
    try {
      const r = await bridge.request("routines.list", { bot: b });
      if (current() && (!(b in state.routines) || JSON.stringify(r.routines) !== JSON.stringify(state.routines[b]))) {
        dispatch({ type: "routines", bot: b, routines: r.routines });
      }
    } catch (e) {
      if (current()) fail(e);
    }
  };
  const loadPlatforms = async (fresh?: boolean) => {
    try {
      const platforms = await bridge.request("bots.platforms", fresh ? { fresh: true } : {});
      // the minute's poll and each page open usually read the same answer: no re-render of the app for it
      if (JSON.stringify(platforms) !== JSON.stringify(state.platforms)) dispatch({ type: "platforms", platforms });
    } catch {
      /* an older bridge without the op, or a failed ask: what was last read stays */
    }
  };
  const loadAutomations = async () => {
    try {
      const automations = (await bridge.request("automations.list", {})).automations;
      if (JSON.stringify(automations) !== JSON.stringify(state.automations)) dispatch({ type: "automations", automations });
    } catch {
      /* an older bridge without the op, or a failed read: the page shows what it last had */
    }
  };
  const loadModels: Actions["loadModels"] = async (bot) => {
    const b = botArg(bot);
    if (!b) return "failed";
    const current = beginListRead(b, "models");
    try {
      const options = await bridge.request("models.options", { bot: b });
      if (!current()) return "superseded";
      if (!(b in state.models) || JSON.stringify(options) !== JSON.stringify(state.models[b])) {
        dispatch({ type: "models", bot: b, options });
      }
      return "loaded";
    } catch (e) {
      if (!current()) return "superseded";
      fail(e);
      return "failed";
    }
  };

  const online = (b: Bot) => b.status !== "offline";

  const setRoster = (roster: string[]) => {
    dispatch({ type: "ui.roster", roster });
    saveList(ROSTER_KEY, roster);
  };
  const listBot = (bot: string, on: boolean) => {
    const roster = state.ui.roster ?? [];
    if (on) {
      if (!roster.includes(bot)) setRoster([...roster, bot]);
      return;
    }
    const shown = selectSidebarBots(state).map((b) => b.name);
    if (!shown.includes(bot) || shown.length <= 1) return;
    setRoster(roster.filter((b) => b !== bot));
    if (state.ui.pinned.includes(bot)) {
      dispatch({ type: "ui.pin", bot, on: false });
      saveList("omher.pinned", state.ui.pinned);
    }
    if (state.selectedBot === bot) {
      // Settings / Automations stay open: selectBot would switch the view to the chat
      void selectBot(selectSidebarBots(state)[0].name, state.ui.view !== "chat");
    }
  };

  /** The roster is chosen once, on the first run of this build that sees a bot (seedRoster); when none of its
   *  bots is on this computer any more, it gets one again the same way. */
  const ensureRoster = (resumeBot: string | null = null) => {
    const { bots } = state;
    const { roster } = state.ui;
    if (!bots.length || (roster !== null && selectSidebarBots(state).length > 0)) return;
    const seed = seedRoster(bots, resumeBot, state.ui.pinned, roster === null ? (opts.hiddenBots?.() ?? []) : [], roster === null && !!opts.startAtHome);
    setRoster([...(roster ?? []), ...seed.filter((n) => !roster?.includes(n))]);
  };

  const selectBot = async (bot: string, keepView = false) => {
    // the open chat always has its row: a bot opened from Needs you, an @mention or Settings joins the list
    if (!state.botsRead && bot.includes(":")) await reloadBots();
    if (state.ui.roster && state.bots.some((b) => b.name === bot)) listBot(bot, true);
    dispatch({ type: "select", bot, keepView });
    markWatchSeen(bot);
    const chat = state.chats[bot];
    const connection = state.connectionId;
    const jobs: Promise<unknown>[] = [loadElsewhere(bot), loadRoutines(bot)];
    jobs.push(loadModels(bot).then(async result => {
      // On return the phone may have missed a model change on the PC. Options
      // can fall back to profile defaults, so confirm a mismatch with the chat
      // rather than replacing the session's pick with an unverified default.
      if (result !== "loaded" || !chat?.loaded || chat.openError || chat.hostChanged ||
          state.connectionId !== connection || state.selectedBot !== bot || state.chats[bot] !== chat ||
          typeof window === "undefined" || !window.matchMedia?.(NARROW_QUERY).matches) return;
      const pick = state.models[bot]?.current;
      if (!pick || reading.has(bot) || state.conn !== "open" || !chat.sessionId ||
          (pick.model === chat.model && pick.provider === chat.provider && pick.reasoning === chat.reasoning &&
           (pick.reasoning_wire ?? "") === chat.reasoningWire)) return;
      // A full reread invalidates pending writes. Only accept the model fields
      // for this exact conversation, and never undo a newer local choice.
      const owner = captureHost(bot);
      const snapshot = await bridge.request("chat.open", { bot, existing_only: true }).catch(() => null);
      if (!snapshot || snapshot.session_id !== chat.sessionId || !owner.listed() ||
          state.connectionId !== connection || state.conn !== "open" || state.selectedBot !== bot ||
          state.chats[bot] !== chat || state.models[bot]?.current !== pick) return;
      const { model, provider, reasoning, reasoning_wire } = snapshot;
      dispatch({ type: "model.set", bot, current: { model, provider, reasoning, reasoning_wire } });
    }));
    if (!state.threads[bot]) jobs.push(loadThreads(bot));
    if (!chat?.loaded || chat?.openError || chat?.hostChanged) jobs.push(readChat(bot).catch(fail));
    await Promise.all(jobs);
  };

  // A slow roster (including a reconnect) cannot undo a replacement already seen.
  let askedRoster = 0;
  let appliedRoster = 0;
  const readRoster = async () => {
    const order = ++askedRoster;
    const connection = state.connectionId;
    const { bots } = await bridge.request("bots.list", {});
    if (connection !== state.connectionId || order < appliedRoster) return false;
    appliedRoster = order;
    const next = new Map(bots.map(b => [b.name, botHostKey(b)]));
    const replaced = new Set(bots.filter(b => knownHost.has(b.name) && knownHost.get(b.name) !== next.get(b.name)).map(b => b.name));
    for (const b of state.bots) {
      if (!b.host || next.has(b.name)) continue;
      replaced.add(b.name);
      hostGen.set(b.name, (hostGen.get(b.name) ?? 0) + 1);
    }
    const movedReads = new Set<string>();
    if (replaced.size) {
      for (const group of [reading, threadOpens]) {
        for (const [key, read] of group) {
          if (!replaced.has(read.bot)) continue;
          read.retire();
          movedReads.add(key);
        }
      }
      // A failed first open has no transcript owner yet. Its error still belongs
      // to the previous machine and must not suppress the replacement's first read.
      const names = botNames(state);
      for (const [key, chat] of Object.entries(state.chats)) {
        if (chat.openError && replaced.has(chatTarget(key, names).bot)) movedReads.add(key);
      }
      if (pendingThread && replaced.has(pendingThread.bot)) {
        pendingThread = undefined;
        phoneNotice("gone");
      }
    }
    dispatch({ type: "bots", bots: opts.startAtHome ? bots.map(phoneBotName) : bots, movedReads });
    return true;
  };
  const reloadBots = async () => {
    try {
      const before = new Set(state.bots.map((b) => b.name));
      const was = new Map(state.bots.map((b) => [b.name, b.status]));
      if (!await readRoster()) return;
      ensureRoster();
      // the open bot is gone (its computer was removed): the first listed bot takes its place. A chat or thread of
      // the gone bot moves to the new bot's chat; any other view stays.
      const gone = state.selectedBot;
      const next = gone && !state.bots.some((b) => b.name === gone) ? (selectSidebarBots(state)[0] ?? state.bots[0]) : undefined;
      if (next) void selectBot(next.name, state.ui.view !== "chat");
      // a reconnect whose bots.list failed left chats unread (stale): read them now, so their held rows go out
      const names = new Set(state.bots.map((b) => b.name));
      // a computer attached since, or whose link just went down (rule 45): its bots' platforms now, not at the next
      // minute's poll
      if (state.bots.some((b) => b.host && (!before.has(b.name) || (b.status === "offline" && was.get(b.name) !== "offline"))))
        void loadPlatforms();
      const stale = Object.entries(state.chats)
        .filter(([n, c]) => (c.hostChanged || (c.stale && (c.loaded || !!c.queue?.length))) && names.has(n))
        .map(([n]) => n);
      // and the bots whose threads or oh-my-her chat it left unread (stale)
      const staleThreads = new Set<string>();
      const staleHer = new Set<string>();
      for (const n of stale) {
        if (state.chats[n]?.hostChanged && state.threads[n]) staleThreads.add(n);
      }
      const known = botNames(state);
      for (const [n, c] of Object.entries(state.chats)) {
        if (!n.startsWith("fold:") || (!c.hostChanged && !(c.stale && (c.loaded || c.queue?.length)))) continue;
        const t = chatTarget(n, known);
        if (!names.has(t.bot)) continue;
        if (t.session && state.herSession[t.bot] === t.session) staleHer.add(t.bot);
        else staleThreads.add(t.bot);
      }
      const missingThreads = selectSidebarBots(state)
        .filter((b) => online(b) && !state.threads[b.name] && !staleThreads.has(b.name) && !threadsInFlight.has(b.name))
        .map((b) => b.name);
      await Promise.allSettled([
        ...stale.map(readChat),
        ...[...staleThreads].map(rereadThreads),
        ...missingThreads.map(loadThreads),
        ...[...staleHer].map((b) => actions.openHer(b)),
      ]);
      // a profile that appeared since: ask it too (only new names, so a bots.update storm asks nobody twice)
      await Promise.allSettled(
        selectUnlisted(state).filter((b) => !before.has(b.name) && !state.chats[b.name]?.loaded).map((b) => peekAsks(b.name)),
      );
    } catch (e) {
      fail(e);
    }
  };

  /** After a reconnect: events were missed, so re-read the lists and every loaded chat, and ask the bots outside
   *  the list again for the prompts that may have arrived meanwhile. */
  const resync = async () => {
    try {
      if (!await readRoster()) return;
      ensureRoster();
    } catch (e) {
      return fail(e);
    }
    const names = new Set(state.bots.map((b) => b.name));
    const loaded = Object.entries(state.chats)
      .filter(([n, c]) => (c.loaded || c.hostChanged || !!c.queue?.length) && names.has(n))
      .map(([n]) => n);
    // every bot whose threads were asked for, listed or not: a first thread.list lost with the socket listed none
    const threaded = new Set([...Object.keys(state.threads), ...threadsAsked].filter((n) => names.has(n)));
    for (const b of selectSidebarBots(state)) {
      if (online(b) || b.name === state.selectedBot) threaded.add(b.name);
    }
    if (state.selectedBot && names.has(state.selectedBot)) threaded.add(state.selectedBot);
    const herBots = Object.entries(state.herSession)
      .filter(([b, sid]) => {
        const hc = state.chats[folderKey(b, sid)];
        return names.has(b) && !!(hc?.loaded || hc?.queue?.length);
      })
      .map(([b]) => b);
    const modelBots = new Set(Object.keys(state.models).filter((n) => names.has(n)));
    if (state.selectedBot && names.has(state.selectedBot)) modelBots.add(state.selectedBot);
    await Promise.allSettled([
      // through readChat: a chat the quiet watch is already reading is not read twice
      ...loaded.map(readChat),
      ...[...threaded].map(rereadThreads),
      ...herBots.map((b) => actions.openHer(b)),
      ...peekUnlisted(),
      loadElsewhere(),
      loadRoutines(),
      ...[...modelBots].map((b) => loadModels(b)),
      loadAutomations(),
      loadPlatforms(),
    ]);
  };
  /** `bot`'s threads whose chat was read (opened in this run) or holds queued messages waiting for open. */
  const loadedThreads = (bot: string) =>
    (state.threads[bot] ?? [])
      .map((r) => r.thread)
      .filter((t) => {
        const tc = state.chats[threadKey(bot, t)];
        return !!(tc?.loaded || tc?.hostChanged || tc?.queue?.length);
      });
  /** List `bot`'s threads again, then read again the ones that were open. In that order: a bridge that was started
   *  again knows no thread until `thread.list` has listed it, and refuses `thread.open` of one before then. */
  const rereadThreads = async (bot: string) => {
    await loadThreads(bot);
    await Promise.allSettled(loadedThreads(bot).map((t) => openOnce(bot, t)));
  };

  /** Per bot: an in-flight `her.open` request so concurrent callers on the same host share one open instead of racing. */
  const herOpens = new Map<string, { job: Promise<string | null>; gen: number }>();
  const herRoute = (bot: string, session: string) => {
    const key = folderKey(bot, session);
    setChatRoute(key, {
      label: `${tr("her.name")} · ${state.bots.find((b) => b.name === bot)?.display_name ?? bot}`,
      open: () => {
        void actions.selectBot(bot);
        actions.togglePanel(true);
        actions.setPanelTab("her");
      },
      send: (text) => actions.sendHer(bot, text).then(() => {}),
      interrupt: async () => {
        try {
          await chatRequest(key, "chat.interrupt", { bot, session });
        } catch (e) {
          if (chatHostMismatch(state, key)) {
            dispatch({ type: "system.note", bot: key, text: errText(e), now: now() });
            return;
          }
          throw e;
        }
      },
      approve: async (request_id, choice) => {
        await chatRequest(key, "approval.respond", { bot, session, request_id, choice });
      },
      clarify: async (request_id, answer) => {
        await chatRequest(
          key,
          "clarify.respond",
          typeof answer === "string" ? { bot, session, request_id, answer } : { bot, session, request_id, answers: answer },
        );
      },
    });
    return key;
  };

  // ---- threads under a bot (bridge `thread.*`) ----
  const threadReq = <K extends keyof ThreadOps>(op: K, params: ThreadOps[K]["params"]): Promise<ThreadOps[K]["result"]> =>
    (bridge.request as unknown as (op: string, p: unknown, opts?: { immediate: true; timeoutMs: number }) => Promise<ThreadOps[K]["result"]>)(
      op, params, op === "thread.create" || op === "thread.remove" ? { immediate: true, timeoutMs: CHAT_READ_MS }
        : op === "thread.prs" ? { immediate: true, timeoutMs: 30_000 } : undefined,
    );
  const threadRoute = (bot: string, thread: string) => {
    const key = threadKey(bot, thread);
    threadKeys.add(key);
    setChatRoute(key, {
      label: `${(state.threads[bot] ?? []).find((r) => r.thread === thread)?.title || tr("thread.untitled")} · ${
        state.bots.find((b) => b.name === bot)?.display_name ?? bot
      }`,
      open: () => void actions.openThread(bot, thread),
      send: (text) => actions.threadSend(bot, thread, text),
      interrupt: () => actions.threadInterrupt(bot, thread),
      approve: async (request_id, choice) => {
        await chatRequest(key, "approval.respond", { bot, session: thread, request_id, choice });
      },
      clarify: async (request_id, answer) => {
        await chatRequest(
          key,
          "clarify.respond",
          typeof answer === "string" ? { bot, session: thread, request_id, answer } : { bot, session: thread, request_id, answers: answer },
        );
      },
    });
    return key;
  };
  // Share even an automatic open with a simultaneous click. Two resumes must not race.
  const openOnce = (bot: string, thread: string) =>
    readOnce(bot, threadKey(bot, thread), threadOpens, current => loadThread(bot, thread, current));
  /** At most this many automatic thread opens at once per listing (thread.list can list hundreds). */
  const PEEK_THREADS = 3;
  /** Per bot: count of `thread.list` requests currently in flight (guards opportunistic retries on bot.status). */
  const threadsInFlight = new Map<string, number>();
  const newestListing = new Map<string, Set<string>>();
  const retireThread = (bot: string, thread: string) => {
    const key = threadKey(bot, thread);
    if (!archiveBlocksSend(bot, thread) && !chatHostMismatch(state, key)) {
      const pending = archiveInputs(key);
      if (pending.length) archivedInputs.set(archiveKey(bot, thread), pending);
    }
    newestListing.get(bot)?.add(thread);
    threadOpens.get(key)?.retire();
    purgeHeldFor(key);
    setChatRoute(key, null);
    dispatch({ type: "thread.gone", bot, thread, archive: archiveKey(bot, thread) });
  };
  const finishNotification = (bot: string, rows?: ThreadRow[]) => {
    if (pendingThread?.bot !== bot) return;
    const { thread } = pendingThread;
    pendingThread = undefined;
    if (!rows) return phoneNotice("conversationOffline");
    if (!state.bots.some(b => b.name === bot) || !rows.some(r => r.thread === thread) || threadGone(threadKey(bot, thread))) {
      return phoneNotice("gone");
    }
    dispatch({ type: "ui.panel", open: false });
    void actions.openThread(bot, thread);
  };
  /** The bots whose threads were asked for in this run: a reconnect asks each again. */
  const threadsAsked = new Set<string>();
  const loadThreads = async (bot: string) => {
    threadsAsked.add(bot);
    const hostGuard = captureHost(bot);
    const archivedSinceRequest = new Set<string>();
    const checkMovedThread = (rows?: ThreadRow[]) => {
      const thread = state.selectedBot === bot && state.ui.thread;
      if (!thread || rows?.some(row => row.thread === thread)) return;
      const key = threadKey(bot, thread);
      if (state.chats[key]?.hostChanged) {
        dispatch({ type: "chat.failed", bot: key, message: tr(rows ? "push.gone" : "push.conversationOffline") });
      }
    };
    newestListing.set(bot, archivedSinceRequest);
    threadsInFlight.set(bot, (threadsInFlight.get(bot) ?? 0) + 1);
    try {
      const r = await threadReq("thread.list", { bot });
      if (newestListing.get(bot) !== archivedSinceRequest || !hostGuard.listed()) return;
      const rows = archivedSinceRequest.size ? r.threads.filter(row => !archivedSinceRequest.has(row.thread)) : r.threads;
      const restored = state.threadArchives.size
        ? rows.map(row => archiveKey(bot, row.thread)).filter(id => state.threadArchives.get(id) === "archived")
        : undefined;
      dispatch({ type: "threads", bot, threads: rows, restored });
      for (const row of rows) threadRoute(bot, row.thread);
      checkMovedThread(rows);
      finishNotification(bot, rows);
      // Drop any saved held-queue entries for threads of this bot that were archived/deleted during reload.
      const liveThreads = new Set(rows.map((row) => threadKey(bot, row.thread)));
      const known = botNames(state);
      let prunedThreads = false;
      for (const [key, items] of pendingRestoredQueues) {
        if (!key.startsWith("fold:")) continue;
        const target = chatTarget(key, known);
        if (target.bot === bot && target.session && !liveThreads.has(key)) {
          // A local profile can share a peer's name, and a replacement
          // machine's empty list says nothing about the original thread.
          if (peerRecoveryBot(key) && items.some(item => !item.target || item.target !== heldTarget(state, key))) continue;
          pendingRestoredQueues.delete(key);
          prunedThreads = true;
        }
      }
      if (prunedThreads) persistHeldQueues();
      // a thread Hermes is running or that waits on the person, not read in this run (omher started again while
      // Hermes ran on): read it now, as peekAsks asks a bot outside the list, so its row runs and its asks reach
      // Needs you without a click. One open per thread at a time, PEEK_THREADS at once; the ones already read are
      // re-read elsewhere.
      const busy = rows.filter(
        (row) =>
          (row.running || row.needs || pendingRestoredQueues.has(threadKey(bot, row.thread)) || !!state.chats[threadKey(bot, row.thread)]?.queue?.length) &&
          !state.chats[threadKey(bot, row.thread)]?.loaded,
      );
      let next = 0;
      const peek = async () => {
        while (next < busy.length) {
          const row = busy[next++];
          if (!state.chats[threadKey(bot, row.thread)]?.loaded) await openOnce(bot, row.thread);
        }
      };
      void Promise.all(Array.from({ length: Math.min(PEEK_THREADS, busy.length) }, peek));
    } catch {
      if (newestListing.get(bot) === archivedSinceRequest && hostGuard.listed()) {
        checkMovedThread();
        finishNotification(bot);
      }
    } finally {
      if (newestListing.get(bot) === archivedSinceRequest) newestListing.delete(bot);
      const left = (threadsInFlight.get(bot) ?? 1) - 1;
      if (left <= 0) threadsInFlight.delete(bot);
      else threadsInFlight.set(bot, left);
    }
  };
  /** `current`: false once this open was given up (openOnce), and then its answer is dropped. */
  const loadThread = async (bot: string, thread: string, active: () => boolean = () => true, retries = 0): Promise<void> => {
    const key = threadRoute(bot, thread);
    const change = state.chats[key]?.historyChange;
    const current = () => active() && state.chats[key]?.historyChange === change &&
      state.threadArchives.get(archiveKey(bot, thread)) !== "archived";
    const hostGuard = captureHost(bot);
    const moved = (reason?: string) => reopenMoved(bot, key, retries, () => loadThread(bot, thread, active, retries + 1), reason);
    const since = now();
    try {
      const res = await threadReq("thread.open", { bot, thread });
      if (!current()) return;
      if (!hostGuard.same()) return moved();
      dispatch({ type: "chat.opened", bot: key, res: { ...res, session_id: res.thread }, now: now(), since, host: hostGuard.resolved() });
      restoreArchiveInputs(bot, thread);
      restoreHeldQueue(key);
      // the folder the open thread runs in (a restored row may have listed none): the terminal's next tab starts there
      const row = (state.threads[bot] ?? []).find((r) => r.thread === thread);
      if (row && res.cwd && res.cwd !== row.cwd) dispatch({ type: "thread.upsert", bot, row: { ...row, cwd: res.cwd } });
    } catch (e) {
      if (!current()) return;
      if (!hostGuard.same()) return moved(errText(e));
      dispatch({ type: "chat.failed", bot: key, message: errText(e) });
    }
  };
  /** The thread a `session`-tagged event belongs to, when it is one of the bot's threads. */
  const threadOf = (ev: BridgeEvent) => (ev.session ? (state.threads[ev.bot] ?? []).find((r) => r.thread === ev.session) : undefined);
  // One thread.create, its row and chat opened; null (and a line where the person acted) when it is refused. A
  // `title` (a task's) names the thread until Hermes gives it one.
  const createThread = async (bot: string, title?: string, handoff?: { valid: boolean }): Promise<string | null> => {
    const origin = navigation;
    const hostGuard = captureHost(bot);
    try {
      const key = randomId();
      const r = await threadReq("thread.create", title === undefined ? { bot, key } : { bot, key, title });
      if (!hostGuard.same() || (handoff && !handoff.valid)) {
        fail(new Error(tr("thread.targetChanged")));
        return null;
      }
      const { model, provider, reasoning, reasoning_wire, reasoning_levels, ...row } = r;
      dispatch({ type: "thread.upsert", bot, row: { ...row, ...(title === undefined ? {} : { title: row.title || title }), last: now() / 1000 } });
      const ck = threadRoute(bot, row.thread);
      dispatch({ type: "chat.opened", bot: ck, res: { session_id: row.thread, messages: [], running: false, model, provider, reasoning, reasoning_wire, reasoning_levels }, now: now(), host: hostGuard.resolved() });
      if (origin === navigation && (!handoff || handoff.valid)) {
        // On a phone the source panel covers the destination. Close only when navigating,
        // never on a refused create or a late send after the person moved elsewhere.
        if (handoff && state.ui.panelOpen && typeof window !== "undefined" && window.matchMedia?.(NARROW_QUERY).matches) {
          dispatch({ type: "ui.panel", open: false });
        }
        dispatch({ type: "ui.thread", bot, thread: row.thread });
      }
      return row.thread;
    } catch (e) {
      fail(e);
      if (origin === navigation && (!handoff || handoff.valid)) threadNote(bot, tr("thread.newFailed", { error: errText(e) }));
      return null;
    }
  };
  // a route card's Send there in flight, per card (`<bot>:<card id>`): a second press while it opens or sends does nothing
  const routing = new Set<string>();
  // a thread create out per bot (see newThread)
  const newThreads = new Map<string, Promise<string | null>>();
  // A thread action that failed says so where the person acted: the open chat of that bot (its main chat or the open
  // thread); from anywhere else the bot's chat opens with the line, since the sidebar + gives no room for one.
  const threadNote = (bot: string, text: string) => {
    const here = state.selectedBot === bot && state.ui.view === "chat";
    const key = here && state.ui.thread ? threadKey(bot, state.ui.thread) : bot;
    const note = () => dispatch({ type: "system.note", bot: key, text, now: now() });
    if (here) note();
    else void selectBot(bot).then(note, note); // the chat's own read must not wipe the line
  };

  const submitBound = async ({ target: bot, host, session, historyId, text, wire, reply }: Omit<BotMessage, "kind">): Promise<Submission> => {
    const initial = state.chats[bot];
    const generation = initial?.guardedSend;
    const connection = state.connectionId;
    const stillBound = () => {
      const owner = state.bots.find(b => b.name === bot);
      const chat = state.chats[bot];
      return owner && botHostKey(owner) === host && chat?.host === host && !chat.hostChanged &&
        generation && historyId === generation.historyId && generation.conversation === chat.guardedSend?.conversation &&
        session && chat.sessionId === session && !chat.stale && !chat.openError &&
        state.conn === "open" && state.connectionId === connection;
    };
    if (!stillBound()) return "failed";
    const submittedAt = now();
    const beforeTurn = turnId(bot, initial.turnSeq + 1);
    // A bubble before acknowledgement could enter resume drafts and be sent twice.
    let res;
    try {
      res = await bridge.request("chat.send", {
        bot, text: wire, queued: true, expected_session_id: session,
        ...(historyId ? { expected_history_id: historyId } : {}),
        ...(reply ? { reply_to: reply.session_id } : {}),
      }, { immediate: true, timeoutMs: CHAT_READ_MS });
    } catch (e) {
      return e && typeof e === "object" && "sent" in e && e.sent === false ? "failed" : "unknown";
    }
    if (!res || typeof res !== "object" || typeof res.input_id !== "string" || !res.input_id.trim() ||
        (res.paused !== undefined && typeof res.paused !== "boolean")) return "unknown";
    // Receipt settles the original item even if this name now belongs to a different host.
    const current = state.chats[bot];
    if (stillBound() && current.historyChange === initial.historyChange) {
      // A concurrent read may already include the question. A same-word row present before submission cannot be it.
      if (current.guardedSend !== generation && current.items.some(m =>
        m.kind === "user" && !m.id.startsWith("local-") && (m.sent ?? m.text) === wire &&
        !initial.items.some(prev => prev.id === m.id && prev.kind === "user" && prev.ts === m.ts && (prev.sent ?? prev.text) === wire)
      )) return res.paused ? "paused" : "accepted";
      const id = `local-${++localSeq}`;
      dispatch({ type: "local.user", bot, id, text, now: submittedAt, sent: wire, skills: tokenNames(text, bot),
        beforeTurn: res.paused ? undefined : beforeTurn,
        reply: reply ? { source: reply.source, label: reply.place } : undefined });
      dispatch({ type: "send.ok", bot, id, now: now(), paused: res.paused, inputId: res.input_id });
    }
    return res.paused ? "paused" : "accepted";
  };

  const sendMain = async (bot: string, text: string, chip: ReplyChip | null, historyId?: string): Promise<boolean> => {
    if (chip?.moved) {
      fail(new Error(tr("cmp.replyMoved")));
      return false;
    }
    const t = text.trim();
    if (!t) return false;
    const id = `local-${++localSeq}`;
    const reply = chip ? { source: chip.source, label: chip.place } : undefined;
    const wire = toWire(t, skillNames.get(bot) ?? []);
    if (chatHostMismatch(state, bot)) {
      held.set(id, { bot, text: t, wire, ...(chip ? { reply_to: chip.session_id } : {}) });
      dispatch({ type: "local.user", bot, id, text: t, now: now(), reply, sent: wire, skills: tokenNames(t, bot) });
      dispatch({ type: "send.failed", bot, id, error: tr("oob.target") });
      return false;
    }
    // /usage, /status and /model during a turn: at once, nothing queued (runNow)
    if (!chip && runNow(bot, bot, t)) return true;
    // a turn runs: omher holds it (steer queue) and sends it when the turn ends
    if (holdIfBusy(bot, id, { text: t, wire, historyId, ...(chip ? { reply_to: chip.session_id } : {}) }, { type: "local.user", bot, id, text: t, now: now(), reply, sent: wire, skills: tokenNames(t, bot) })) {
      if (chip && state.replyTo[bot] === chip) dispatch({ type: "reply.set", bot, chip: null });
      return true;
    }
    const guard = sendGuard(bot, historyId);
    held.set(id, { bot, ...bindHeld(bot), text: t, wire, ...(chip ? { reply_to: chip.session_id } : {}) });
    dispatch({ type: "local.user", bot, id, text: t, now: now(), reply, sent: wire, skills: tokenNames(t, bot), sendHistoryId: historyId, recoverUntilAck: true });
    if (chip && state.replyTo[bot] === chip) dispatch({ type: "reply.set", bot, chip: null });
    try {
      const r = await bridge.request("chat.send", { bot, text: wire, ...guard, ...(chip ? { reply_to: chip.session_id } : {}) });
      dispatch({ type: "send.ok", bot, id, now: now(), paused: r?.paused, inputId: r?.input_id });
      return true;
    } catch (e) {
      submissionFailed(bot, id, e, historyId);
      return false;
    }
  };

  const suggest = (bot: string, text: string, trimLine = false) => {
    const raw = getDraft(bot);
    const prefix = trimLine && !raw.includes("\n") ? raw.trimEnd() : raw;
    const next = !prefix ? text : raw.includes(text.trim()) ? raw : prefix + (prefix.endsWith("\n") ? "" : "\n") + text;
    dispatch({ type: "ui.draft", bot, text: next });
  };

  const captureConversation = (bot: string, key: string) => {
    const owner = captureHost(bot);
    const session = state.chats[key]?.sessionId;
    const connection = state.connectionId;
    const change = state.chats[key]?.historyChange;
    return () => state.connectionId === connection && owner.same() &&
      state.bots.some(b => b.name === bot) && !chatHostMismatch(state, key) &&
      (!session || state.chats[key]?.sessionId === session) && state.chats[key]?.historyChange === change;
  };

  // A second open normally joins the first one. Once a mutation succeeds, the joining read
  // has to start after the previous snapshot, even on an older bridge.
  const afterChange = async (bot: string, session?: string | null) => {
    const key = chatKeyOf(bot, session);
    const current = captureConversation(bot, key);
    const her = !!session && state.herSession[bot] === session;
    const wait = (session ? threadOpens : reading).get(key);
    const pending = her ? herOpens.get(bot)?.job : wait?.job;
    if (her) herOpens.delete(bot);
    else if (wait) wait.valid = false;
    if (pending) await pending.catch(() => {});
    // A replacement may have joined the invalidated read during the wait. Its receipt
    // must not be applied there, but its own chat still needs a first successful open.
    const needsOpen = state.chats[key]?.hostChanged && state.conn === "open" && state.bots.some(b => b.name === bot);
    if (!current() && !needsOpen) return;
    if (!session) await readChat(bot).catch(fail);
    else if (her) await actions.openHer(bot);
    else if ((state.threads[bot] ?? []).some(r => r.thread === session)) await openOnce(bot, session);
  };

  const prepareClear = (bot: string, row?: Bot) => {
    const current = captureConversation(bot, bot);
    const seen = state.chats[bot];
    const previous = new Set(seen?.items.map(i => i.id));
    let used = false;
    return async () => {
      if (used) return;
      used = true;
      try {
        if (!current() || (row && !state.bots.some(b => b.name === bot && botHostKey(b) === botHostKey(row)))) {
          throw new Error(tr("row.chatChanged"));
        }
        if (row) {
          await selectBot(bot);
          const chat = state.chats[bot];
          if (!current() || !chat?.sessionId || chat.openError || chat.stale) throw new Error(tr("row.chatChanged"));
        }
        const chat = state.chats[bot];
        if (seen?.sessionId && (chat?.turnSeq !== seen.turnSeq || chat.clearVersion !== seen.clearVersion ||
            chat.items.some(i => (i.kind === "user" || i.kind === "assistant") && !previous.has(i.id)))) {
          throw new Error(tr("row.chatChanged"));
        }
        const target = captureConversation(bot, bot);
        const before = new Set(chat?.items.map(i => i.id));
        const version = chat?.clearVersion;
        if (version === null) throw new Error(tr("row.chatChanged"));
        if (row && (!version || !chat?.guardedSend)) throw new Error(tr("row.clearUpgrade"));
        try {
          await chatRequest(bot, "chat.clear", {
            bot, ...sendGuard(bot), ...(version !== undefined ? { expected_clear_version: version } : {}),
          });
        } catch (e) {
          if (version !== undefined) {
            if (target() && state.conn === "open") await afterChange(bot);
            const code = (e as { code?: string } | null)?.code;
            if (code === "changed" || code === "revision_conflict" || code === "stale_generation") {
              throw new Error(tr("row.chatChanged"));
            }
            if (code === "busy" || code === "session_busy") throw new Error(tr("row.clearBusy"));
            if ((e as { sent?: boolean } | null)?.sent !== false) throw new Error(tr("row.clearUnknown"));
          }
          throw e;
        }
        if (!target()) return;
        dispatch({ type: "chat.cleared", bot, previous: before, turn: chat?.turnSeq ?? 0 });
        await afterChange(bot);
      } catch (e) {
        fail(e);
        if (row ? current() : chatHostMismatch(state, bot)) {
          dispatch({ type: "system.note", bot, text: errText(e), now: now() });
        }
      }
    };
  };

  const actions: Actions = {
    async init() {
      if (started) return;
      started = true;
      const atBoot = navigation;
      let opened = false;
      let retryFirstRoster: (() => void) | undefined;
      // a sleep of the machine: the wall clock jumped ahead of the monotonic one between two checks
      if (typeof performance !== "undefined") {
        let wall = Date.now();
        let mono = performance.now();
        wakeTimer = setInterval(() => {
          const [w, m] = [Date.now(), performance.now()];
          if (sleptFor(w - wall, m - mono)) dispatch({ type: "woke", now: now() });
          [wall, mono] = [w, m];
        }, 15_000);
      }
      transport.onOwnerScope?.((attestation) => {
        dispatch({ type: "owner.scope", scope: attestation.scope, settled: attestation.settled });
      });
      transport.onStatus((status) => {
        const att = status === "open" ? transport.ownerScope?.() : undefined;
        dispatch({
          type: "conn",
          status,
          now: now(),
          ownerScope: att?.scope ?? null,
          ownerScopeSettled: att ? att.settled : true,
        });
        if (status === "open") {
          if (retryFirstRoster) retryFirstRoster();
          else if (opened) void resync().then(() => opts.onSettled?.());
          opened = true;
        }
      });
      transport.onAny((ev) => {
        if (ev.peer_host !== undefined) {
          const owner = state.bots.find(b => b.name === ev.bot);
          if (owner?.host?.host !== ev.peer_host || chatHostMismatch(state, chatKeyOf(ev.bot, ev.session))) return;
        }
        dispatch({ type: "event", ev, now: now() });
        if (ev.event === "steer.leftover") {
          const key = ev.session ? folderKey(ev.bot, ev.session) : ev.bot;
          for (const row of state.chats[key]?.items ?? []) {
            if (row.kind === "user" && row.held && row.steerLeftover && !held.has(row.id))
              held.set(row.id, { bot: key, ...bindHeld(key), text: row.text, wire: row.sent ?? row.text });
          }
        }
        // a thread's turn started: a message held for it while it was on its way (a split thread) is steered in now
        if (ev.event === "turn.start" && ev.session) steerNext(folderKey(ev.bot, ev.session));
        // a removed thread's late events (its turn's end) leave no blank chat behind
        if (ev.session && archiveBlocksSend(ev.bot, ev.session)) dispatch({ type: "chat.forget", bot: folderKey(ev.bot, ev.session) });
        for (const l of [...bridgeListeners]) l(ev);
        opts.onEvent?.(ev.session ? { ...ev, bot: folderKey(ev.bot, ev.session) } : ev, state);
        for (const fn of [...eventFns]) fn(ev);
        if (ev.event === "elsewhere.update") void loadElsewhere(ev.bot);
        if (ev.event === "turn.end") pruneHeld(ev.session ? folderKey(ev.bot, ev.session) : ev.bot);
        // the chat's turn spoke: a message held behind it waits the full quiet time again
        if (quietFor.has(ev.session ? folderKey(ev.bot, ev.session) : ev.bot)) watchTurn(ev.session ? folderKey(ev.bot, ev.session) : ev.bot);
        // After a turn the person pointed at a thread, re-read the places so the bot's new reply shows there.
        if (ev.event === "turn.end" && lastUserReplied(state, ev.bot)) void loadElsewhere(ev.bot);
        if (ev.event === "routine.ran") void loadRoutines(ev.bot);
        if (ev.event === "message" && ev.watch && !ev.session && ev.bot === state.selectedBot) markWatchSeen(ev.bot);
        if (ev.event === "routine.ran" || ev.event === "routines.update" || ev.event === "routine.added" || ev.event === "brief.ready")
          void loadAutomations();
        if (ev.event === "bots.update") void reloadBots();
        if (ev.event === "platforms.update") void loadPlatforms();
        if (ev.event === "rooms.changed" && (!ev.room_ids || ev.room_ids.length === 0)) void actions.loadRooms(ev.bot, { quiet: true });
        const tev = threadEvent(ev);
        if (tev) {
          if (tev.event === "thread.removed") {
            retireThread(tev.bot, tev.thread);
          }
          else if (tev.event === "thread.split") {
            // the bot opened a thread from its answer: the row at once (the list re-read confirms it), a link line
            const known = (state.threads[tev.bot] ?? []).find((r) => r.thread === tev.thread);
            const row: ThreadRow = known
              ? { ...known, title: known.title || tev.title, last: now() / 1000, split: true }
              : { thread: tev.thread, title: tev.title, cwd: "", started_at: now() / 1000, running: false, needs: false, message_count: 0, last: now() / 1000, split: true };
            dispatch({ type: "thread.upsert", bot: tev.bot, row });
            const key = threadRoute(tev.bot, tev.thread);
            // its task already went to Hermes (the bridge says so only after that send): until that turn starts here,
            // what the person types in the thread is held and then steered into it, never sent ahead of the task
            const c = state.chats[key];
            if (!c?.turn && !c?.lastTurn && !c?.pendingTurn) {
              dispatch({ type: "thread.splitWait", bot: key, id: `${SPLIT_WAIT}${tev.thread}` });
              idleLater(key, `${SPLIT_WAIT}${tev.thread}`);
            }
            dispatch({ type: "thread.note", bot: tev.bot, message: tev.message, item: { kind: "threadLink", id: `split-${tev.thread}`, ts: now() / 1000, bot: tev.bot, thread: tev.thread, title: tev.title } });
          } else if (tev.event === "thread.split_failed") {
            // A timeout may follow a committed operation. The person checks Threads before trying again.
            // past the turn's three threads (`limit`): the block opened nothing, and the line names it
            const key = tev.stage === "send" ? "thread.splitSendFailed" : tev.stage === "limit" ? "thread.splitLimit" : "thread.splitFailed";
            dispatch({ type: "system.note", bot: tev.bot, text: tr(key, { title: tev.title, error: tev.error }), now: now() });
          } else if (tev.event === "thread.route") {
            // the bot thinks the person's last message belongs in an open thread: ask, move nothing
            const items = state.chats[tev.bot]?.items ?? [];
            const at = items.findIndex((i) => i.kind === "assistant" && i.id === tev.message);
            const upTo = at < 0 ? items : items.slice(0, at);
            const said = [...upTo].reverse().find((i): i is MessageItem => i.kind === "user");
            if (said && (state.threads[tev.bot] ?? []).some((r) => r.thread === tev.thread))
              dispatch({ type: "thread.note", bot: tev.bot, message: tev.message, item: { kind: "threadRoute", id: `route-${tev.message}`, ts: now() / 1000, bot: tev.bot, thread: tev.thread, title: tev.title, text: said.text } });
          }
          // a thread the bot opened itself (or another window made): the list re-reads
          else if (!(state.threads[tev.bot] ?? []).some((r) => r.thread === tev.thread)) void loadThreads(tev.bot);
        } else {
          const row = threadOf(ev);
          if (row && (ev.event === "turn.start" || ev.event === "turn.end" || ev.event === "message" || ev.event === "session.title")) {
            const title = ev.event === "session.title" ? ev.title.trim() : row.title;
            dispatch({ type: "thread.upsert", bot: ev.bot, row: { ...row, title, last: now() / 1000, running: ev.event === "turn.start" || (ev.event !== "turn.end" && row.running) } });
          }
        }
        // a bot that came online after cold boot / offline failure whose threads were never loaded yet: list them now
        if (
          ev.event === "bot.status" &&
          !ev.session &&
          ev.status === "online" &&
          !state.threads[ev.bot] &&
          !threadsInFlight.has(ev.bot) &&
          (ev.bot === state.selectedBot || selectSidebarBots(state).some((b) => b.name === ev.bot))
        ) {
          void loadThreads(ev.bot);
        }
        // a restarted bot is attached again: its chat re-reads itself, as after a reconnect; a bot outside the list
        // is asked again, because the restart dropped the bridge's link to its Bot Chat
        if (ev.event === "bot.restarted" && ev.ok) {
          latestList.delete("models/" + ev.bot);
          if (state.chats[ev.bot]?.loaded) void readChat(ev.bot).catch(() => {});
          else if (selectUnlisted(state).some((b) => b.name === ev.bot)) void peekAsks(ev.bot);
          if (state.selectedBot === ev.bot) void loadModels(ev.bot);
          // its threads that were read — or any listed/selected bot whose initial thread.list failed while offline —
          // are read again too (a turn lost in the restart shows there as well)
          if (
            state.threads[ev.bot] ||
            (!threadsInFlight.has(ev.bot) && (ev.bot === state.selectedBot || selectSidebarBots(state).some((b) => b.name === ev.bot)))
          )
            void rereadThreads(ev.bot);
          if (state.herSession[ev.bot] && state.chats[folderKey(ev.bot, state.herSession[ev.bot])]?.loaded) void actions.openHer(ev.bot);
        }
      });
      await transport.connect();
      try {
        // A wake can carry the first request onto a replacement connection. Only
        // its fresh list may finish startup and enable saving the restored selection.
        await new Promise<void>((resolve, reject) => {
          retryFirstRoster = async () => {
            const connection = state.connectionId;
            const current = () => connection === state.connectionId && (!connection || state.conn === "open");
            try {
              if (!state.hello) {
                const hello = await bridge.request("hello", {});
                if (!current()) return;
                dispatch({ type: "hello", hello });
              }
              await readRoster();
              if (current()) resolve();
            } catch (error) {
              // A closed link retries on open. A live link's error belongs to the user.
              if (current()) reject(error);
            }
          };
          retryFirstRoster();
        }).finally(() => { retryFirstRoster = undefined; });
        const { bots } = state;
        // Only local profiles are authoritative before SSH links have attached.
        const knownBots = bots.map((b) => b.name);
        let prunedQueues = false;
        for (const key of [...pendingRestoredQueues.keys()]) {
          const owner = key.startsWith("fold:") ? chatTarget(key, knownBots).bot : key;
          if (!knownBots.includes(owner) && !peerRecoveryBot(key)) {
            pendingRestoredQueues.delete(key);
            prunedQueues = true;
          }
        }
        if (prunedQueues) persistHeldQueues();
        // pick up where the person left off: the bot, panel and Plans view saved before a restart (a bot that
        // is gone takes them with it)
        const saved = opts.resume?.();
        const back = saved ? forBots(saved, bots.map((b) => b.name)) : null;
        ensureRoster(back?.bot ?? null);
        const listed = selectSidebarBots(state).map((b) => b.name);
        const first =
          state.selectedBot && bots.some((b) => b.name === state.selectedBot)
            ? state.selectedBot
            : back?.bot && listed.includes(back.bot)
              ? back.bot
              : listed[0];
        void loadAutomations();
        void loadPlatforms();
        // A slow first list must not undo navigation since startup. Populate
        // the default bot without replacing a page or session opened meanwhile.
        const moved = navigation !== atBoot;
        // A phone launch restores the workspace in the background, not its last destination.
        const keepView = moved || !!opts.startAtHome;
        const loading = first && (!moved || first !== state.selectedBot) ? selectBot(first, keepView) : Promise.resolve();
        if (!keepView && back?.bot && back.bot === first) {
          const { panelOpen, panelTab, runsFull, runId } = back;
          // a TERMINALS session comes back open (sessions/entry.ts)
          const session = SESSIONS_ENTRY ? back.session : null;
          dispatch({ type: "ui.restore", ui: { panelOpen, panelTab, runsFull, runId, session } });
        } else if (!keepView && back?.session && SESSIONS_ENTRY) dispatch({ type: "ui.session", id: back.session });
        // A notification supersedes the saved tab and panel. Only a stable link can identify another page's terminal.
        onNotificationSession((link) => {
          pendingThread = undefined;
          const id = notificationSession(link);
          if (!id) return phoneNotice("gone");
          dispatch({ type: "ui.panel", open: false });
          dispatch({ type: "ui.session", id });
        });
        onNotificationBot((bot, session) => {
          pendingThread = undefined;
          if (!state.bots.some(b => b.name === bot)) return phoneNotice("gone");
          if (session) {
            const key = folderKey(bot, session);
            const route = chatRoute(key);
            if (!route || (threadKeys.has(key) && (newestListing.has(bot) || threadGone(key)))) {
              pendingThread = { bot, thread: session };
              if (!newestListing.has(bot)) void loadThreads(bot);
              return;
            }
            dispatch({ type: "ui.panel", open: false });
            route.open();
            return;
          }
          dispatch({ type: "ui.panel", open: false });
          void selectBot(bot);
        }, page => {
          dispatch({ type: "ui.panel", open: false });
          if (page === "accounts") actions.openSettings("accounts");
          else actions.showHome();
        });
        await loading;
        // Load the other listed chats too, so the sidebar can show previews and unread counts. A profile outside
        // the list is not opened as a chat (that would make its Bot Chat, and list it): it is only asked for the
        // prompts its existing Bot Chat holds, so an approval or question it is waiting on still reaches Needs you.
        const toOpen = new Set<string>(
          selectSidebarBots(state)
            .filter((b) => b.name !== first && online(b))
            .map((b) => b.name),
        );
        for (const b of state.bots) {
          if (b.name !== first && pendingRestoredQueues.has(b.name)) toOpen.add(b.name);
        }
        await Promise.allSettled([
          ...[...toOpen].map((name) => loadChat(name)),
          // every listed sidebar bot, not only `online` ones: at cold boot (bridge without --eager) bots.list
          // reports offline until attached on demand; thread.list attaches and loads threads, and if a bot is
          // genuinely offline it is caught silently and retried when the bot comes online
          ...selectSidebarBots(state).filter((b) => b.name !== first).map((b) => loadThreads(b.name)),
          // every bot outside the list, not only `online` ones: bots.list reads offline for any profile the bridge
          // has not attached yet, which is every one of these at start; chat.open attaches on demand, and one that
          // cannot start just fails and is skipped
          ...selectUnlisted(state).map((b) => peekAsks(b.name)),
        ]);
      } catch (e) {
        fail(e);
      }
      markResumed();
      opts.onSettled?.();
    },
    selectBot,
    refreshMain: readChat,
    botWire: (bot, text) => toWire(text.trim(), skillNames.get(bot) ?? []),
    submitOutbox: item => item.historyId ? submitBound(item) : Promise.resolve("failed"),
    async sendWatch(bot, session, text) {
      const owner = state.bots.find(b => b.name === bot);
      if (!owner || !session || state.selectedBot !== bot || state.ui.view !== "chat" || state.ui.thread) return "failed";
      const historyId = state.chats[bot]?.guardedSend?.historyId;
      return submitBound({ target: bot, host: botHostKey(owner), session, historyId, text, wire: text, reply: null });
    },
    async send(text, historyId) {
      const bot = state.selectedBot;
      if (bot) await sendMain(bot, text, state.replyTo[bot] ?? null, historyId);
    },
    setReplyTo(chip, bot, owner) {
      const b = botArg(bot);
      if (!b) return;
      const moved = owner && !state.bots.some(row => row.name === b && botHostKey(row) === botHostKey(owner));
      dispatch({ type: "reply.set", bot: b, chip: chip && moved ? { ...chip, moved: true } : chip });
    },
    async sendWithFiles(text, files, historyId) {
      const bot = state.selectedBot;
      if (!bot) return;
      if (!files.length) return actions.send(text, historyId);
      return sendFiles(bot, { bot }, text, files, historyId);
    },
    async threadSendWithFiles(bot, thread, text, files) {
      if (archiveBlocksSend(bot, thread)) throw new Error(tr("thread.checkArchive"));
      if (!files.length) return actions.threadSend(bot, thread, text);
      const key = threadRoute(bot, thread);
      const row = (state.threads[bot] ?? []).find((r) => r.thread === thread);
      // the row reads the first words at once, as a typed first message does; Hermes' own title replaces them
      if (row && !row.title && text.trim()) dispatch({ type: "thread.upsert", bot, row: { ...row, title: firstWords(text), last: now() / 1000 } });
      return sendFiles(key, { bot, session: thread }, text, files);
    },
    heldMismatch(bot, id) {
      const p = held.get(id);
      return !!p && p.bot === bot && !sameTarget(p);
    },
    unqueueChanged(bot, id) {
      const p = heldRow(bot, id);
      if (!p || sameTarget(p) || state.chats[bot]?.steering === id) return;
      const row = state.chats[bot]?.items.find(i => i.id === id);
      dispatch({ type: "queue.detach", bot, id, error: tr(row?.kind === "user" && row.heldDuplicate ? "sq.sameText" : "sq.changed") });
    },
    async queueSteer(id, which) {
      const bot = botArg(which);
      const p = bot ? heldRow(bot, id) : null;
      if (!bot || !p || !sameTarget(p) || state.chats[bot]?.steering) return;
      const guard = sendGuard(bot, p.historyId);
      // no turn to steer (it ended), or a message Hermes cannot take as a steer (files, a Reply there target):
      // it goes out next as a normal message
      if (!state.chats[bot]?.turn || p.files?.length || p.reply_to) {
        dispatch({ type: "queue.front", bot, id });
        return;
      }
      if (!releaseHeld(bot, id)) return;
      steerOwner ??= randomId();
      const ref = steerOwner + "." + ++steerSeq;
      dispatch({ type: "queue.steering", bot, id, ref });
      let ok = false;
      let unknown = false;
      let changed = false;
      // a reply that never comes (lost on a socket that stayed up) must not keep it steering for good: past the
      // deadline it is unknown, as a timeout is (the person decides); a reply after that changes nothing
      let late = false;
      const deadline = setTimeout(() => {
        late = true;
        dispatch({ type: "queue.steered", bot, id, ref, ok: false, now: now(), unknown: true });
      }, STEER_REPLY_MS);
      try {
        const status = (await bridge.request("chat.steer", { ...chatTarget(bot, botNames(state)), ...guard, text: p.wire, steer_ref: ref })).status;
        ok = status === "queued";
        // Hermes could not say whether the agent saw it: the same as no answer, the person decides
        unknown = status === "uncertain";
        // Completion can beat this reply. Without an attached receipt proving consumption, queued is not Read.
        if (ok && !state.chats[bot]?.turn) { ok = false; unknown = true; }
      } catch (e) {
        // a clear refusal is sent normally after the turn; no answer at all (the bridge dropped, the bot went
        // offline, a timeout) may mean Hermes took it: never sent again on its own, the person decides
        const code = (e as { code?: string } | null)?.code;
        changed = !!p.historyId && code === "changed";
        unknown = !changed && !STEER_REFUSED.has(code ?? "");
      }
      clearTimeout(deadline);
      if (late) return;
      dispatch({ type: "queue.steered", bot, id, ref, ok, now: now(), ...(unknown ? { unknown } : {}), ...(changed ? { changed } : {}) });
      // a message typed while this one was steering: steered next, in order
      if (ok) steerNext(bot);
    },
    async interrupt() {
      const bot = state.selectedBot;
      if (!bot) return;
      try {
        await chatRequest(bot, "chat.interrupt", { bot });
      } catch (e) {
        fail(e);
        if (chatHostMismatch(state, bot)) dispatch({ type: "system.note", bot, text: errText(e), now: now() });
      }
    },
    async respondApproval(requestId, choice, bot) {
      const b = botArg(bot);
      if (!b) return;
      const items = state.chats[b]?.items ?? [];
      const it = items.find((i): i is ApprovalItem => i.kind === "approval" && i.request_id === requestId);
      if (it?.resolved || it?.delivery?.kind === "sending" || it?.delivery?.kind === "unconfirmed") return;
      if (!it || !it.choices.includes(choice) || !askOpen(items, it)) {
        dispatch({ type: "error", message: tr("ask.noLongerOpen") });
        return;
      }
      const delivery = { kind: "sending", choice } as const;
      dispatch({ type: "approval.delivery", bot: b, request_id: requestId, delivery });
      try {
        assertChatHost(b);
        const route = chatRoute(b);
        if (route) await route.approve(requestId, choice);
        else {
          if (isSessionChat(b)) throw new Error(tr("ask.sessionEnded"));
          await chatRequest(b, "approval.respond", { bot: b, request_id: requestId, choice });
        }
        if (pendingAnswer(b, delivery)) dispatch({ type: "approval.resolved", bot: b, request_id: requestId, choice });
      } catch (e) {
        if (!pendingAnswer(b, delivery) || staleAnswer(b, requestId, e)) return;
        dispatch({ type: "approval.delivery", bot: b, request_id: requestId, delivery: afterRespond(choice, e, answerMayHaveReached(b)) });
        fail(e);
        return e;
      }
    },
    async respondClarify(requestId, answer, bot) {
      const b = botArg(bot);
      if (!b) return;
      // One send per ask, whichever place answers (the chat card or the Needs-you panel) and however often: a call
      // while one is out waits for that one. An ask that is no longer open (answered, withdrawn, its turn over)
      // sends nothing.
      const key = `${b}\u0000${requestId}`;
      const out = clarifyOut.get(key);
      if (out) return out;
      const items = state.chats[b]?.items ?? [];
      const it = items.find((i): i is ClarifyItem => i.kind === "clarify" && i.request_id === requestId);
      if (it?.answer !== undefined || it?.delivery?.kind === "sending" || it?.delivery?.kind === "unconfirmed") return; // already answered (a click that landed after the answer went)
      if (!it || !askOpen(items, it)) {
        dispatch({ type: "error", message: tr("ask.noLongerOpen") });
        return;
      }
      const sent = sendClarify(b, requestId, answer).finally(() => {
        clarifyOut.delete(key);
      });
      clarifyOut.set(key, sent);
      return sent;
    },
    draftClarify: (requestId, draft, bot) => dispatch({ type: "clarify.draft", bot, request_id: requestId, draft }),
    loadElsewhere,    loadRoutines,
    loadAutomations,
    loadPlatforms,
    loadModels,
    openAutomations: (job, bot) => {
      dispatch({ type: "ui.automations", job, bot });
      void loadAutomations();
    },
    showHome: () => dispatch({ type: "ui.home" }),
    showWorkspace: () => dispatch({ type: "ui.workspace" }),
    openTasks: () => dispatch({ type: "ui.tasks" }),
    openThreads: () => dispatch({ type: "ui.threads" }),
    openRooms: (roomId, opts) => {
      dispatch({ type: "ui.rooms", roomId, create: opts?.create });
    },
    async loadRooms(bot, opts) {
      const host = pickRoomHost(state.bots);
      if (!host || (bot && host.name !== bot)) return;
      const seq = ++roomsSeq;
      try {
        const res = await bridge.request("rooms.list", { bot: host.name });
        if (seq !== roomsSeq) return;
        dispatch({ type: "rooms.loaded", rooms: res.rooms, seatable: res.seatable });
      } catch (e) {
        if (seq === roomsSeq && !opts?.quiet) throw e;
      }
    },
    tasksLinear: (bot) => bridge.request("tasks.linear", { bot }),
    async startTaskThread(bot, title, text) {
      const key = JSON.stringify([bot, title, text]);
      if (handoffs.has(key)) return null;
      if (!canHandOff(bot, state.bots)) {
        fail(new Error(tr("bot.offline")));
        return null;
      }
      const transfer = { bot, valid: true };
      handoffs.set(key, transfer);
      try {
        const thread = await createThread(bot, title, transfer);
        if (!thread) return null;
        if (!transfer.valid || !canHandOff(bot, state.bots)) {
          fail(new Error(tr("thread.targetChanged")));
          return null;
        }
        await actions.threadSend(bot, thread, text);
        return thread;
      } finally {
        handoffs.delete(key);
      }
    },
    openPlugins: (bot) => dispatch({ type: "ui.plugins", bot: bot ?? state.ui.pluginsBot ?? state.selectedBot ?? state.bots[0]?.name ?? null }),
    openApps: (bot) => dispatch({ type: "ui.apps", bot: bot ?? state.ui.appsBot ?? state.selectedBot ?? state.bots[0]?.name ?? null }),
    canRetryFiles(key, id) {
      const p = held.get(id);
      return !!p?.files?.length && p.bot === key && sameTarget(p);
    },
    async retryMessage(key, id) {
      const c0 = state.chats[key];
      const row = c0?.items.find((i): i is MessageItem => i.kind === "user" && i.id === id);
      if (!row || (!row.error && !row.steerUnknown) || (row.files?.length && !actions.canRetryFiles(key, id))) return;
      const p = held.get(id) ?? { bot: key, ...bindHeld(key), text: row.text, wire: row.sent ?? row.text };
      if (!sameTarget(p)) return;
      let reader: (() => Promise<unknown>) | null = null;
      if (!isSessionChat(key)) {
        reader = () => readChat(key);
      } else if (key.startsWith("fold:")) {
        const target = chatTarget(key, botNames(state));
        if (target.session && state.herSession[target.bot] === target.session) {
          reader = () => actions.openHer(target.bot);
        } else if (
          target.session &&
          !threadGone(key) &&
          (threadKeys.has(key) || (state.threads[target.bot] ?? []).some((r) => r.thread === target.session))
        ) {
          const { bot, session } = target;
          reader = () => openOnce(bot, session);
        }
      }
      if (!reader && !c0?.loaded) return;
      if (queueFull(key, id)) {
        fail(new Error(tr("sq.full")));
        return;
      }
      const needsOpen = !!reader && (!c0?.loaded || !!c0.openError || (!isSessionChat(key) && !c0.sessionId));
      held.set(id, p);
      dispatch({ type: "send.retry", bot: key, id, ...(needsOpen ? { reopen: true } : {}) });
      if (needsOpen && reader && state.conn === "open") void reader().catch(() => {});
    },
    async sendTo(bot, text) {
      if (!text.trim()) return false;
      const dest = state.bots.find(b => b.name === bot);
      if (!dest) {
        fail(new Error(tr("oob.target")));
        return false;
      }
      if (state.selectedBot !== bot || state.ui.view !== "chat" || state.ui.thread) await selectBot(bot);
      const current = state.bots.find(b => b.name === bot);
      if (!current || current.host?.peer !== dest.host?.peer || current.host?.host !== dest.host?.host) {
        fail(new Error(tr("oob.target")));
        return false;
      }
      // A page action names its destination. Changing chats or preparing another reply cannot retarget it.
      try {
        return await sendMain(bot, text, null);
      } catch (error) {
        fail(error);
        return false;
      }
    },
    async automationDo(bot, job, action) {
      await bridge.request(`automations.${action}` as "automations.pause", { bot, job });
      await loadAutomations();
    },
    async addAutomation(p) {
      const r = await bridge.request("automations.add", p);
      await loadAutomations();
      return r;
    },
    pluginsList: async (bot) => (await bridge.request("plugins.list", { bot })).plugins,
    pluginsCatalog: (bot, query, category) =>
      bridge.request("plugins.catalog", { bot, ...(query ? { query } : {}), ...(category ? { category } : {}) }),
    pluginsInspect: (bot, catalogName) => bridge.request("plugins.inspect", { bot, catalog_name: catalogName }),
    pluginsInstall: (bot, catalogName, sha) => bridge.request("plugins.install", { bot, catalog_name: catalogName, inspected_sha: sha }),
    pluginsToggle: (bot, key, enable) => bridge.request("plugins.toggle", { bot, key, enable }),
    pluginsUpdate: (bot, name) => bridge.request("plugins.update", { bot, name }),
    async pluginsRemove(bot, name) {
      await bridge.request("plugins.remove", { bot, name });
    },
    appsList: (bot) => bridge.request("apps.list", { bot }),
    appsRun: (verb, bot, name) =>
      verb === "install"
        ? bridge.request("apps.install", { bot, name })
        : verb === "login"
          ? bridge.request("apps.login", { bot, name })
          : bridge.request("apps.remove", { bot, name }),
    computerStatus: () => bridge.request("computer.status", {}),
    computerBot: (bot) => bridge.request("computer.bot", { bot }),
    computerToggle: (bot, on) => bridge.request("computer.toggle", { bot, on }),
    computerDriver: (verb) => (verb === "install" ? bridge.request("computer.install", {}) : bridge.request("computer.grant", {})),
    voiceInfo: (bot) => bridge.request("voice.info", bot ? { bot } : {}),
    voiceTranscribe: (bot, data_base64, mime, opts) =>
      bridge.request("voice.transcribe", {
        ...(bot ? { bot } : {}),
        data_base64,
        mime,
        ...(opts?.prompt_hint ? { prompt_hint: opts.prompt_hint } : {}),
        ...(opts?.tidy ? { tidy: true } : {}),
      }),
    voiceSpeak: (bot, text, part) => bridge.request("voice.speak", { ...(bot ? { bot } : {}), text, part }),
    fallbackGet: (bot) => bridge.request("fallback.get", { bot }),
    fallbackSet: (bot, chain, base) => bridge.request("fallback.set", { bot, chain, base }),
    async setLanguage(lang) {
      // Its strings first (a chunk of their own): if they can't be fetched, nothing changes and the person is told.
      try {
        await loadLang(lang);
      } catch (e) {
        fail(e);
        return;
      }
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem(LANG_KEY, lang);
      } catch {
        /* no storage */
      }
      setLang(lang);
      dispatch({ type: "ui.lang", lang });
    },
    async setModel(change, which) {
      const bot = which ?? state.selectedBot;
      if (!bot) return;
      try {
        const current = await bridge.request("chat.set_model", { bot, ...change });
        dispatch({ type: "model.set", bot, current });
      } catch (e) {
        fail(e);
      }
    },
    async threadSetModel(bot, thread, change) {
      try {
        const current = await bridge.request("chat.set_model", { bot, session: thread, ...change });
        dispatch({ type: "thread.model", bot, thread, current });
      } catch (e) {
        fail(e);
      }
    },
    botReady: (bot, provider) => bridge.request("bots.ready", provider ? { bot, provider } : { bot }),
    togglePanel: (open) => {
      const { view, panelOpen } = state.ui;
      // The session shortcut opens the same first tab as the header. Explicit opens keep their own target.
      if (open === undefined && view === "session" && !panelOpen && !tabPicked()) {
        dispatch({ type: "ui.panelTab", tab: "runs" });
      } else {
        dispatch({ type: "ui.panel", open });
      }
    },
    setPanelTab: (tab) => dispatch({ type: "ui.panelTab", tab }),
    openRun: (run) => dispatch({ type: "ui.run", run }),
    setPanelMax: (open, tab) => dispatch({ type: "ui.panelMax", open, tab }),
    async draftTo(bot, text, source) {
      const open = state.selectedBot === bot && state.ui.view === "chat" && !state.ui.thread;
      if (source === "review") {
        if (!state.bots.some(b => b.name === bot)) return false;
        const next = appendTextToDraft(bot, text);
        if (next === null) return false;
        if (!open) void selectBot(bot);
        dispatch({ type: "ui.draft", bot, text: next });
        return true;
      }
      if (!open) await selectBot(bot);
      if (state.selectedBot !== bot || state.ui.view !== "chat" || state.ui.thread) return false;
      suggest(bot, text, true);
      return true;
    },
    prefill(text, plan) {
      const bot = state.selectedBot;
      if (!bot || (plan && (bot !== plan.bot || state.ui.view === "session"))) return false;
      if (state.ui.view !== "chat") dispatch({ type: "ui.closeSettings" });
      if (!plan) {
        suggest(bot, text);
        return true;
      }
      const key = openChatKey(state);
      if (!key) return false;
      const next = putPlanDraft(key, plan.run, text);
      if (next === null) return false;
      dispatch({ type: "ui.draft", bot: key, text: next });
      return true;
    },
    setTheme(theme) {
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem("omher.theme", theme);
      } catch {
        /* no storage */
      }
      dispatch({ type: "ui.theme", theme });
    },
    setLook(look) {
      // before the listeners hear of it: one that draws a terminal in the same tick reads the new set
      if (look.palette) setPagePalette(look.palette);
      dispatch({ type: "ui.look", look });
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem("omher.look", JSON.stringify(state.ui.look));
      } catch {
        /* no storage */
      }
    },
    openSettings: (page) => dispatch({ type: "ui.settings", page }),
    closeSettings: () => dispatch({ type: "ui.closeSettings" }),
    pinBot(bot, on) {
      dispatch({ type: "ui.pin", bot, on });
      saveList("omher.pinned", state.ui.pinned);
    },
    listBot,
    moveBot(bot, to) {
      const order = selectSidebarBots(state).map((b) => b.name);
      const next = moveInSidebar(order, state.ui.pinned, state.ui.roster ?? [], bot, to);
      if (!next) return;
      dispatch({ type: "ui.order", ...next });
      saveList("omher.pinned", next.pinned);
      saveList(ROSTER_KEY, next.roster);
    },
    async jumpToAsk(bot, id) {
      dispatch({ type: "ui.focusAsk", bot, id });
      // a terminal agent's ask opens its TERMINALS row, the keyboard in its terminal (1/2/3/Enter answer it there)
      const chatAsk = state.chats[bot]?.items.some(i => (i.kind === "approval" || i.kind === "clarify") && i.id === id);
      if (!chatAsk && bot.startsWith(TERM_ASK)) return termAskOpen?.(bot.slice(TERM_ASK.length));
      // a blocked Kanban task opens its item page in Tasks › Items, where Unblock and the comment box are
      if (!chatAsk && bot.startsWith(KANBAN_ASK)) return kanbanAskOpen?.(bot.slice(KANBAN_ASK.length), id);
      // a SESSIONS chat's ask opens that session; a bot's opens the bot's chat
      const route = isSessionChat(bot) ? chatRoute(bot) : undefined;
      if (route) route.open();
      else if (state.selectedBot !== bot || state.ui.view !== "chat") await selectBot(bot);
    },
    openSession: (id) => dispatch({ type: "ui.session", id }),
    // a folder of this computer is never sent to a bot on the server (rule 47), however the chat was asked for
    folderOpen: async (bot, cwd) => {
      if (remoteOnly()) throw new Error(tr("remote.noFolderChat"));
      return bridge.request("folder.open", { bot, cwd });
    },
    folderResume: async (bot, cwd, stored) => {
      if (remoteOnly()) throw new Error(tr("remote.noFolderChat"));
      return bridge.request("folder.resume", { bot, cwd, stored });
    },
    async folderClose(bot, session) {
      if (remoteOnly()) return;
      await bridge.request("folder.close", { bot, session });
    },
    folderSetModel: async (bot, session, change) => {
      if (remoteOnly()) throw new Error(tr("remote.noFolderChat"));
      return bridge.request("chat.set_model", { bot, session, ...change });
    },
    async folderSend(bot, session, text) {
      if (remoteOnly()) throw new Error(tr("remote.noFolderChat"));
      const r = await bridge.request("chat.send", { bot, session, text });
      return { ...(r?.paused ? { paused: true } : {}) };
    },
    async folderInterrupt(bot, session) {
      if (remoteOnly()) {
        const err = new Error(tr("remote.noFolderChat"));
        fail(err);
        dispatch({ type: "system.note", bot: folderKey(bot, session), text: err.message, now: now() });
        throw err;
      }
      await bridge.request("chat.interrupt", { bot, session });
    },
    async folderApprove(bot, session, requestId, choice) {
      if (remoteOnly()) throw new Error(tr("remote.noFolderChat"));
      await bridge.request("approval.respond", { bot, session, request_id: requestId, choice });
    },
    async folderClarify(bot, session, requestId, answer) {
      if (remoteOnly()) throw new Error(tr("remote.noFolderChat"));
      await bridge.request(
        "clarify.respond",
        typeof answer === "string" ? { bot, session, request_id: requestId, answer } : { bot, session, request_id: requestId, answers: answer },
      );
    },
    reloadBots,
    async renameBot(bot, name) {
      const r = await bridge.request("bots.rename", { bot, name });
      dispatch({ type: "bots", bots: state.bots.map((b) => (b.name === bot ? { ...b, display_name: r.display_name } : b)) });
      // the routes' labels carry the bot name (Needs you, notifications): rebuild them with the new one
      for (const row of state.threads[bot] ?? []) threadRoute(bot, row.thread);
    },
    async setAvatar(bot, data) {
      const r = await bridge.request("bots.set_avatar", data === null ? { bot, clear: true } : { bot, data });
      dispatch({ type: "bots", bots: state.bots.map((b) => (b.name === bot ? { ...b, avatar_rev: r.avatar_rev } : b)) });
    },
    botInfo: (bot) => bridge.request("bots.info", { bot }),
    botPage: (bot) => bridge.request("bots.page", { bot }),
    skills(bot, fresh) {
      if (fresh) skillLists.delete(bot);
      let list = skillLists.get(bot);
      if (!list) {
        list = bridge
          .request("skills.list", { bot })
          .then((r) => {
            if (skillLists.get(bot) !== list) return [];
            skillNames.set(bot, r.skills.map((x) => x.name));
            return r.skills;
          })
          .catch(() => {
            if (skillLists.get(bot) === list) skillLists.delete(bot);
            return [];
          });
        skillLists.set(bot, list);
      }
      return list;
    },
    slashCommands(bot, fresh) {
      if (fresh) slashLists.delete(bot);
      let list = slashLists.get(bot);
      if (!list) {
        list = bridge
          .request("commands.list", { bot })
          .then((r) => slashLists.get(bot) === list ? r.commands : [])
          .catch(() => {
            if (slashLists.get(bot) === list) slashLists.delete(bot); // an older bridge without the op, or a failed read: no menu, no toast
            return [];
          });
        slashLists.set(bot, list);
      }
      return list;
    },
    linkPlaces: (bot) =>
      bridge
        .request("links.places", { bot })
        .then((r) => r.places)
        .catch(() => ({ slack: {}, discord: {} })), // an older bridge without the op: chips keep their fallback
    avatarOf: (bot) => bridge.request("bots.avatar", { bot }),
    panelTerminal: (bot) => bridge.request("panel.terminal", { bot }),
    panelWorktrees: (bot) => bridge.request("panel.worktrees", { bot }),
    panelDiff: (bot, path) => bridge.request("panel.diff", { bot, path }),
    panelDiffExt: (params) => bridge.request("panel.diff_ext", params),
    panelGitLog: (params) => bridge.request("panel.git_log", params),
    panelSessionTerminal: (params) => bridge.request("panel.session_terminal", params),
    panelSessionWorktrees: (cwd) => bridge.request("panel.session_worktrees", { cwd }),
    panelSessionDiff: (cwd, path) => bridge.request("panel.session_diff", { cwd, path }),
    panelSessionDiffExt: (params) => bridge.request("panel.session_diff_ext", params),
    panelSessionGitLog: (params) => bridge.request("panel.session_git_log", params),
    // Allow 15 s per bounded gh call plus transport time. Never carry a confirmation onto a new socket.
    panelPrView: (params) => bridge.request("panel.pr_view", params, { immediate: true, timeoutMs: 25_000 }),
    panelPrCheckLog: (params) => bridge.request("panel.pr_check_log", params, { immediate: true, timeoutMs: 40_000 }),
    panelPrThreads: (params) => bridge.request("panel.pr_threads", params, { immediate: true, timeoutMs: 40_000 }),
    panelPrMerge: (params) => bridge.request("panel.pr_merge", params, { immediate: true, timeoutMs: 85_000 }),
    filesTree: (params) => bridge.request("files.tree", params),
    filesSearch: (params) => bridge.request("files.search", params),
    filesRead: (params) => bridge.request("files.read", params),
    filesWrite: (params) => bridge.request("files.write", params, { immediate: true, timeoutMs: 30_000 }),
    // a thread's bubbles name their chat key (`fold:<bot>:<thread>`): the file is the bot's, asked as the bot
    readMedia: (key, path, info) => {
      const bot = chatTarget(key, botNames(state)).bot;
      return bridge.request("media.read", info ? { bot, path, info } : { bot, path });
    },
    runsList: (bot) => bridge.request("runs.list", { bot }),
    kanbanBoard: () => bridge.request("bots.kanban_board", {}),
    runsGet: (bot, run) => bridge.request("runs.get", { bot, run }),
    runsSessionList: (link) => bridge.request("runs.session_list", { link }),
    runsSessionGet: (link, run) => bridge.request("runs.session_get", { link, run }),
    runsPrs: (bot, run) => bridge.request("runs.prs", { bot, run }),
    threadPrs: (bot, thread, fresh) => threadReq("thread.prs", { bot, thread, ...(fresh ? { fresh } : {}) }),
    runsCli: (params = {}) => bridge.request("runs.cli", params),
    cliTitle: (agent, session, cwd) => bridge.request("cli.title", { agent, session, ...(cwd ? { cwd } : {}) }),
    usage: (sources, refresh) => {
      const p: { sources?: Record<string, string>; refresh?: boolean } = {};
      if (sources && Object.keys(sources).length > 0) p.sources = sources;
      if (refresh) p.refresh = true;
      return bridge.request("usage.read", p);
    },
    gitStamps: (folders) => bridge.request("term.git_stamps", { folders }),
    gitStatus: (folder) => bridge.request("term.git_status", { folder }),
    accounts: () => bridge.request("accounts.list", {}),
    addAccount: (cli, label) => bridge.request("accounts.add", { cli, label }, { immediate: true, timeoutMs: 30_000 }),
    async setActiveAccount(cli, id, group, automatic = false) {
      await bridge.request("accounts.set_active", {
        cli, account: id, expected_active: group.active ?? "default", expected_version: group.selection_version, automatic,
      }, { immediate: true, timeoutMs: 30_000 });
    },
    async removeAccount(cli, id, version) {
      await bridge.request("accounts.remove", { cli, account: id, expected_version: version }, { immediate: true, timeoutMs: 30_000 });
    },
    async labelAccount(cli, id, label, version) {
      await bridge.request("accounts.label", { cli, account: id, label, expected_version: version }, { immediate: true, timeoutMs: 30_000 });
    },
    async discardAccount(cli, id, version) {
      await bridge.request("accounts.discard", { cli, account: id, expected_version: version }, { immediate: true, timeoutMs: 30_000 });
    },
    accountsWatchGet: () => bridge.request("accounts.watch_get", {}),
    accountsWatchSet: (cfg) => bridge.request("accounts.watch_set", cfg, { immediate: true, timeoutMs: 30_000 }),
    termQueueList: (sessionId) => bridge.request("term_queue.list", sessionId ? { session_id: sessionId } : {}, { immediate: true, timeoutMs: CHAT_READ_MS }),
    termQueueAdd: (sessionId, text, scheduledAt) =>
      bridge.request("term_queue.add", {
        session_id: sessionId,
        text,
        ...(typeof scheduledAt === "number" ? { scheduled_at: scheduledAt } : {}),
      }, { immediate: true, timeoutMs: CHAT_READ_MS }),
    termQueueCancel: (id) => bridge.request("term_queue.cancel", { item_id: id }, { immediate: true, timeoutMs: CHAT_READ_MS }),
    systemTelemetry: (peer) => bridge.request("system.telemetry", peer ? { peer } : {}, { immediate: true, timeoutMs: 15_000 }),
    systemNote(text, bot) {
      const b = bot ?? state.selectedBot ?? state.bots[0]?.name;
      if (b) dispatch({ type: "system.note", bot: b, text, now: now() });
    },
    onBridgeEvent(fn) {
      eventFns.add(fn);
      return () => eventFns.delete(fn);
    },
    restartBot: (bot, interrupt) => bridge.request("bots.restart", interrupt ? { bot, interrupt: true } : { bot }),
    restartScope: (bot) => bridge.request("bots.restart_scope", { bot }),
    reloadPlugins: (bot, name) => bridge.request("plugins.reload", name ? { bot, name } : { bot }),
    loadThreads,
    newThread(bot) {
      // one press = one thread: a second press while the create is out reuses it (a fresh key would make a second thread)
      const out = newThreads.get(bot);
      if (out) return out;
      const made = createThread(bot).finally(() => newThreads.delete(bot));
      newThreads.set(bot, made);
      return made;
    },
    async newThreadWith(bot, first) {
      const thread = await createThread(bot); // not the guarded + press: each submission carries its own first message
      if (thread && first.trim()) await actions.threadSend(bot, thread, first);
      return thread;
    },
    async openThread(bot, thread) {
      if (state.ui.roster && state.bots.some((b) => b.name === bot)) listBot(bot, true);
      if (!thread) return selectBot(bot);
      dispatch({ type: "ui.thread", bot, thread });
      // a thread whose open failed (an automatic open refused by the 48-open cap, a gateway timeout) opens again
      const c = state.chats[threadKey(bot, thread)];
      if (c?.hostChanged && !state.threads[bot]?.some(row => row.thread === thread)) return rereadThreads(bot);
      if (!c?.loaded || c.openError || c.hostChanged) await openOnce(bot, thread);
    },
    async threadSend(bot, thread, text) {
      if (archiveBlocksSend(bot, thread)) return;
      const key = threadRoute(bot, thread);
      const id = `local-${++localSeq}`;
      const t = text.trim();
      // a `$skill` token goes out as `/skill`, as in the main chat; the bubble keeps the text as typed
      const wire = toWire(t, skillNames.get(bot) ?? []);
      const skills = tokenNames(t, bot);
      if (chatHostMismatch(state, key)) {
        held.set(id, { bot: key, text: t, wire });
        dispatch({ type: "local.user", bot: key, id, text: t, now: now(), sent: wire, skills });
        dispatch({ type: "send.failed", bot: key, id, error: tr("oob.target") });
        return;
      }
      // /usage and /status during the thread's turn: at once, nothing queued (runNow)
      if (runNow(key, bot, t, thread)) return;
      // typed while the thread's turn runs: the same steer queue as the main chat (held, sent in order)
      if (holdIfBusy(key, id, { text: t, wire }, { type: "local.user", bot: key, id, text: t, now: now(), sent: wire, skills })) return;
      const delivery = beginDelivery(key, id);
      held.set(id, { bot: key, ...bindHeld(key), text: t, wire });
      dispatch({ type: "local.user", bot: key, id, text: t, now: now(), sent: wire, skills, recoverUntilAck: true });
      const row = (state.threads[bot] ?? []).find((r) => r.thread === thread);
      // the row reads the first words at once; Hermes' own title replaces them when it lands
      if (row && !row.title) dispatch({ type: "thread.upsert", bot, row: { ...row, title: firstWords(text), last: now() / 1000 } });
      try {
        delivery.submit();
        const r = await bridge.request("chat.send", { bot, session: thread, text: wire });
        dispatch({ type: "send.ok", bot: key, id, now: now(), paused: r?.paused, inputId: r?.input_id });
      } catch (e) {
        delivery.fail(e);
      } finally {
        delivery.finish();
      }
    },
    async openHer(bot) {
      const curGen = hostGen.get(bot) ?? 0;
      const inflight = herOpens.get(bot);
      if (inflight && inflight.gen === curGen) return inflight.job;
      let token = 0;
      const runOpenHer = async (retries = 0): Promise<string | null> => {
        const myToken = ++token;
        const hostGuard = captureHost(bot);
        const shouldRetryNewHost = () => retries < 2 && state.conn === "open" && state.bots.some((b) => b.name === bot);
        const since = now();
        try {
          const res = await bridge.request("her.open", { bot });
          if (herOpens.get(bot)?.job !== job || token !== myToken) return null;
          if (!hostGuard.same()) {
            if (shouldRetryNewHost()) return runOpenHer(retries + 1);
            return null;
          }
          const prev = state.herSession[bot];
          if (prev && prev !== res.session) setChatRoute(folderKey(bot, prev), null);
          const key = herRoute(bot, res.session);
          dispatch({ type: "her.session", bot, session: res.session });
          dispatch({ type: "chat.opened", bot: key, res: { ...res, session_id: res.session_id ?? res.session }, now: now(), since, host: hostGuard.resolved() });
          return res.session;
        } catch (e) {
          if (herOpens.get(bot)?.job !== job || token !== myToken) return null;
          if (!hostGuard.same() && shouldRetryNewHost()) return runOpenHer(retries + 1);
          const msg = errText(e);
          const prev = state.herSession[bot];
          if (hostGuard.same() && prev) dispatch({ type: "chat.failed", bot: folderKey(bot, prev), message: msg });
          console.warn("oh-my-her: openHer failed:", e);
          return null;
        }
      };
      const job: Promise<string | null> = Promise.resolve().then(() => runOpenHer()).finally(() => {
        if (herOpens.get(bot)?.job === job) herOpens.delete(bot);
      });
      herOpens.set(bot, { job, gen: curGen });
      return job;
    },
    async sendHer(bot, text) {
      const t = text.trim();
      if (!t) return false;
      const existing = state.herSession[bot];
      const existingKey = existing ? folderKey(bot, existing) : undefined;
      const existingChat = existingKey ? state.chats[existingKey] : undefined;
      let session =
        existing && existingKey && !existingChat?.stale && !existingChat?.openError && !chatHostMismatch(state, existingKey)
          ? existing
          : await actions.openHer(bot);
      if (!session) return false;
      let key = herRoute(bot, session);
      const id = `local-${++localSeq}`;
      try {
        if (holdIfBusy(key, id, { text: t, wire: t }, { type: "local.user", bot: key, id, text: t, now: now(), sent: t })) return true;
      } catch (error) {
        fail(error);
        return false;
      }
      held.set(id, { bot: key, ...bindHeld(key), text: t, wire: t });
      dispatch({ type: "local.user", bot: key, id, text: t, now: now(), sent: t });
      try {
        const r = await bridge.request("chat.send", { bot, session, text: t });
        dispatch({ type: "send.ok", bot: key, id, now: now(), paused: r?.paused, inputId: r?.input_id });
        return true;
      } catch (e) {
        if ((e as { code?: string })?.code === "not_found") {
          const fresh = await actions.openHer(bot);
          if (fresh) {
            try {
              if (fresh !== session) {
                held.delete(id);
                key = herRoute(bot, fresh);
                held.set(id, { bot: key, ...bindHeld(key), text: t, wire: t });
                dispatch({ type: "local.user", bot: key, id, text: t, now: now(), sent: t });
              }
              const r = await bridge.request("chat.send", { bot, session: fresh, text: t });
              dispatch({ type: "send.ok", bot: key, id, now: now(), paused: r?.paused, inputId: r?.input_id });
              return true;
            } catch (retryErr) {
              submissionFailed(key, id, retryErr);
              return true;
            }
          }
        }
        submissionFailed(key, id, e);
        return true;
      }
    },
    async discardLost(bot, session, shown) {
      const key = chatKeyOf(bot, session);
      const lost = state.chats[key]?.lost;
      if (shown && shown !== lost) throw new Error(tr("row.chatChanged"));
      const target = captureConversation(bot, key);
      let result: OpMap["chat.discard"]["result"];
      try {
        result = await chatRequest(key, "chat.discard", {
          bot, ...(session ? { session } : sendGuard(bot)),
          ...(lost?.length ? { expected_lost_ids: lost.map(row => row.id) } : {}),
        });
      } catch (e) {
        const changed = e && typeof e === "object" && "code" in e && e.code === "changed";
        // A batch can settle a prefix before it fails. Refresh the list, never replay the write.
        if (target() && (changed || (lost?.length ?? 0) > 1)) {
          dispatch({ type: "chat.lost", bot: key, lost: state.chats[key]?.lost ?? [], discarded: true });
          await afterChange(bot, session);
        }
        throw e;
      }
      if (result?.discarded > 0) {
        if (!target()) return;
        const ids = new Set(lost?.map(row => row.id));
        const remaining = (state.chats[key]?.lost ?? []).filter(row => !ids.has(row.id));
        dispatch({ type: "chat.lost", bot: key, lost: remaining, discarded: true });
        return afterChange(bot, session);
      }
      // After a peer change the old list is gone. Check the replacement's list
      // before reopening a known thread, even when the receipt had no count.
      if (session && !state.threads[bot] && threadKeys.has(key)) await loadThreads(bot);
      if (!session) await loadChat(bot).catch(() => {});
      else if ((state.threads[bot] ?? []).some((r) => r.thread === session)) await loadThread(bot, session);
      else if (state.herSession[bot] === session) await actions.openHer(bot);
      else if (target()) dispatch({ type: "chat.lost", bot: folderKey(bot, session), lost: [] });
    },
    async threadInterrupt(bot, thread) {
      try {
        await chatRequest(threadKey(bot, thread), "chat.interrupt", { bot, session: thread });
      } catch (e) {
        fail(e);
        threadNote(bot, tr("thread.stopFailed", { error: errText(e) }));
      }
    },
    prepareThreadRemoval(bot, thread) {
      const sameConnection = archiveOwner(bot);
      let used = false;
      return async () => {
        if (used || !sameConnection() || !state.threads[bot]?.some(row => row.thread === thread)) throw new Error(tr("row.chatChanged"));
        used = true;
        await actions.removeThread(bot, thread);
      };
    },
    async removeThread(bot, thread) {
      const key = threadKey(bot, thread);
      assertChatHost(key);
      const sameConnection = archiveOwner(bot);
      const archive = archiveKey(bot, thread);
      if (!sameConnection() || state.threadArchives.has(archive)) throw new Error(tr("row.chatChanged"));
      // its held rows (and its chat) go first: the archive ends the thread's turn, and that turn's end must not
      // drain them to the archived session
      for (const delivery of deliveries.values()) {
        if (delivery.key === key && delivery.sending) throw new ThreadSendPending(tr("thread.waitForSend"));
      }
      const pending = archiveInputs(key);
      const ticket = { key, draft: recoveryText(pending.map(input => input.row)) };
      if (ticket.draft && saveForReview?.() === false) throw new Error(tr("oob.storage"));
      if (pending.length) archivedInputs.set(archive, pending);
      dispatch({ type: "chat.forget", bot: key, archiving: { id: archive, ticket } });
      try {
        if (ticket.draft && !persistHeldQueues()) throw new Error(tr("oob.storage"));
        // Publishing the closed view can synchronously notify other store users.
        if (!sameConnection() || state.threadArchives.get(archive) !== ticket) throw new Error(tr("row.chatChanged"));
        const receipt = await threadReq("thread.remove", { bot, thread });
        if (receipt?.thread !== thread || receipt.archived !== true) throw new Error(tr("thread.checkArchive"));
      } catch (e) {
        if (state.threadArchives.get(archive) !== ticket) throw new Error(tr("thread.checkArchive"));
        dispatch({ type: "thread.release", archive });
        if (!sameConnection()) {
          if (archive === archiveKey(bot, thread) && state.threads[bot]?.some(row => row.thread === thread)) {
            restoreArchiveInputs(bot, thread);
          }
          // Recover the visible conversation from its own server, never from the
          // archive response. It may have reused the same thread number.
          if (state.selectedBot === bot && state.ui.thread === thread) {
            if (!state.threads[bot]) await loadThreads(bot);
            if (state.threads[bot]?.some(row => row.thread === thread)) void loadThread(bot, thread);
          }
          throw new Error(tr("thread.checkArchive"));
        }
        restoreArchiveInputs(bot, thread);
        if (state.selectedBot === bot && state.ui.thread === thread) void loadThread(bot, thread);
        throw e;
      }
      if (state.threadArchives.get(archive) !== ticket) return;
      if (!sameConnection()) {
        dispatch({ type: "thread.release", archive });
        if (state.conn !== "open" || archive !== archiveKey(bot, thread) || !state.bots.some(b => b.name === bot)) return;
        const stillHere = archiveOwner(bot);
        const listed = state.threads[bot];
        await loadThreads(bot);
        if (!stillHere() || state.threadArchives.has(archive) || !state.threads[bot] || state.threads[bot] === listed) return;
        if (state.threads[bot].some(row => row.thread === thread)) {
          if (state.selectedBot === bot && state.ui.thread === thread) await openOnce(bot, thread);
          return;
        }
      }
      retireThread(bot, thread);
    },
    async answerRoute(bot, id, choice) {
      const card = state.chats[bot]?.items.find((i): i is ThreadRouteItem => i.kind === "threadRoute" && i.id === id);
      if (!card || card.done) return;
      if (choice === "keep") return dispatch({ type: "thread.routed", bot, id, done: "kept" });
      if (chatHostMismatch(state, bot) || chatHostMismatch(state, threadKey(bot, card.thread))) {
        return dispatch({ type: "thread.routed", bot, id, error: tr("oob.target") });
      }
      const once = `${bot}:${id}`;
      if (routing.has(once)) return;
      routing.add(once);
      const hostGuard = captureHost(bot);
      try {
        const key = threadRoute(bot, card.thread);
        // the bridge sends only to a thread connected in this run: one only listed in the sidebar (never opened since
        // omher started) is opened first, as a click on its row opens it (#3280). No open, no send.
        let c = state.chats[key];
        if (!c?.loaded || c.openError) {
          await openOnce(bot, card.thread);
          c = state.chats[key];
          if (!hostGuard.same() || chatHostMismatch(state, bot) || chatHostMismatch(state, key)) {
            return dispatch({ type: "thread.routed", bot, id, error: tr("oob.target") });
          }
          if (!c?.loaded || c.openError) return dispatch({ type: "thread.routed", bot, id, openError: c?.openError || READ_LOST });
        }
        if (!hostGuard.same() || chatHostMismatch(state, bot) || chatHostMismatch(state, key)) {
          return dispatch({ type: "thread.routed", bot, id, error: tr("oob.target") });
        }
        const local = `local-${++localSeq}`;
        try {
          await bridge.request("chat.send", { bot, session: card.thread, text: card.text });
        } catch (e) {
          return dispatch({ type: "thread.routed", bot, id, error: errText(e) });
        }
        dispatch({ type: "local.user", bot: key, id: local, text: card.text, now: now() });
        dispatch({ type: "thread.routed", bot, id, done: "sent" });
        dispatch({ type: "thread.note", bot, message: id, item: { kind: "threadLink", id: `${id}-link`, ts: now() / 1000, bot, thread: card.thread, title: card.title } });
      } finally {
        routing.delete(once);
      }
    },
    chatBtw: (bot, text, session) =>
      chatRequest(chatKeyOf(bot, session), "chat.btw", session ? { bot, text, session } : { bot, text }),
    chatBranch: (bot, opts) =>
      chatRequest(chatKeyOf(bot, opts?.session), "chat.branch", { bot, ...(opts ?? {}) }),
    chatCompress: (bot, session) =>
      chatRequest(chatKeyOf(bot, session), "chat.compress", session ? { bot, session } : { bot }),
    async prepareChatClear(owner) {
      const bot = owner.name;
      const current = captureConversation(bot, bot);
      const chat = state.chats[bot];
      if (!chat?.loaded && !reading.has(bot)) {
        // Cancelling the confirmation must not have created a new Bot Chat.
        await loadChat(bot, () => current() && state.chats[bot] === chat && !reading.has(bot), 0, true);
      } else if (!chat?.loaded || chat.clearVersion === null || chat.stale || chat.openError) {
        await readChat(bot);
      }
      const loaded = state.chats[bot];
      if (!current() || !loaded?.sessionId || loaded.openError) throw new Error(tr("row.chatChanged"));
      if (!loaded.guardedSend || !loaded.clearVersion) throw new Error(tr("row.clearUpgrade"));
      if (loaded.turn) throw new Error(tr("row.clearBusy"));
      return prepareClear(bot, owner);
    },
    chatClear: bot => prepareClear(bot)(),
    sessionContext: (bot, session) => bridge.request("session.context", session ? { bot, session } : { bot }),
    rollbackList: (bot, session) => bridge.request("rollback.list", session ? { bot, session } : { bot }),
    rollbackDiff: (bot, hash, session) => bridge.request("rollback.diff", session ? { bot, hash, session } : { bot, hash }),
    rollbackRestore: async (bot, hash, opts) => {
      const res = await chatRequest(chatKeyOf(bot, opts?.session), "rollback.restore", { bot, hash, ...(opts ?? {}) });
      if (res.success && res.history_removed > 0) {
        if (opts?.session) void actions.openThread(bot, opts.session);
        else void readChat(bot).catch(() => {});
      }
      return res;
    },
    subagentsList: (bot, session) => bridge.request("subagents.list", session ? { bot, session } : { bot }),
    subagentsTail: (bot, subagentId, session) =>
      bridge.request("subagents.tail", session ? { bot, subagent_id: subagentId, session } : { bot, subagent_id: subagentId }),
    subagentsSteer: (bot, subagentId, text, session) =>
      chatRequest(
        chatKeyOf(bot, session),
        "subagents.steer",
        session ? { bot, subagent_id: subagentId, text, session } : { bot, subagent_id: subagentId, text },
      ),
    subagentsInterrupt: (bot, subagentId, session) =>
      chatRequest(
        chatKeyOf(bot, session),
        "subagents.interrupt",
        session ? { bot, subagent_id: subagentId, session } : { bot, subagent_id: subagentId },
      ),
    inboxList: (bot, limit) => bridge.request("inbox.list", limit !== undefined ? { bot, limit } : { bot }),
    inboxRead: (bot, sessionId, read) => bridge.request("inbox.read", read !== undefined ? { bot, session_id: sessionId, read } : { bot, session_id: sessionId }),
    roomsList: (bot) => bridge.request("rooms.list", { bot }),
    roomsCreate: (bot, name, members) => bridge.request("rooms.create", { bot, name, members }),
    roomsState: (bot, roomId) => bridge.request("rooms.state", { bot, room_id: roomId }),
    roomsLog: (bot, roomId, sinceSeq, limit) =>
      bridge.request("rooms.log", {
        bot,
        room_id: roomId,
        ...(sinceSeq !== undefined ? { since_seq: sinceSeq } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    roomsSend: (bot, roomId, text, opts) =>
      bridge.request("rooms.send", {
        bot,
        room_id: roomId,
        text,
        ...(opts?.threadId ? { thread_id: opts.threadId } : {}),
        ...(opts?.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      }),
    roomsStop: (bot, roomId) => bridge.request("rooms.stop", { bot, room_id: roomId }),
    roomsRename: (bot, roomId, name) => bridge.request("rooms.rename", { bot, room_id: roomId, name }),
    roomsDisband: (bot, roomId) => bridge.request("rooms.disband", { bot, room_id: roomId }),
    roomsContext: (bot, roomId, patch) => bridge.request("rooms.context", { bot, room_id: roomId, ...patch }),
    roomsContinue: (bot, roomId, discussionEventId) =>
      bridge.request("rooms.continue", { bot, room_id: roomId, discussion_event_id: discussionEventId }),
    roomsApprove: (bot, roomId, p) => bridge.request("rooms.approve", { bot, room_id: roomId, ...p }),
    roomsRetry: (bot, roomId, p) => bridge.request("rooms.retry", { bot, room_id: roomId, ...p }),
    roomsDiscard: (bot, roomId, p) => bridge.request("rooms.discard", { bot, room_id: roomId, ...p }),
    roomsAttachUpload: (bot, roomId, p) => bridge.request("rooms.attachUpload", { bot, room_id: roomId, ...p }),
    roomsAttachDownload: (bot, roomId, eventId, attachmentId) =>
      bridge.request("rooms.attachDownload", { bot, room_id: roomId, event_id: eventId, attachment_id: attachmentId }),
    displayStatus: (bot) => bridge.request("display.status", { bot }),
    displayThumbnail: (bot) => bridge.request("display.thumbnail", { bot }),
    pluginsAudit: (bot, name) => bridge.request("plugins.audit", { bot, name }),
    skillsDetail: (bot) => bridge.request("skills.detail", { bot }),
  };

  return {
    resumed,
    getState: () => state,
    getSnapshot: () => (snapshot ??= { ...state, ...actions }),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispatch: applyAction,
    onHeldRelease(save) { saveForReview = save; },
    resumeDrafts(typed, offsets) {
      return heldDrafts(state, typed, { pending: pendingRestoredQueues, draftId: id => held.get(id)?.draftId ?? undefined, offsets });
    },
    forgetPeer(id) {
      for (const key of pendingRestoredQueues.keys()) {
        if (peerRecoveryBot(key)?.startsWith(id + ":")) pendingRestoredQueues.delete(key);
      }
      for (const [key, chat] of Object.entries(state.chats)) {
        if (chat.host !== "local" && peerRecoveryBot(key)?.startsWith(id + ":")) dispatch({ type: "chat.forget", bot: key });
      }
      persistHeldQueues();
    },
    actions,
    dispose() {
      if (wakeTimer !== null) clearInterval(wakeTimer);
      wakeTimer = null;
    },
  };
}

// ---- app singleton + hook -------------------------------------------------------------------

/** "Notify me" (Settings > General). On unless turned off; saved on this computer. */
export function notifyEnabled(): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem("omher.notify") !== "off";
  } catch {
    return true;
  }
}

export function setNotifyEnabled(on: boolean): void {
  try {
    localStorage.setItem("omher.notify", on ? "on" : "off");
  } catch {
    /* no storage */
  }
}

/** "Also notify on errors" (Settings > General): a turn that ends with an error raises a notification too. Off unless
 *  turned on: an error only marks its chat. */
export function notifyErrorsEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("omher.notifyErrors") === "on";
  } catch {
    return false;
  }
}

export function setNotifyErrorsEnabled(on: boolean): void {
  try {
    localStorage.setItem("omher.notifyErrors", on ? "on" : "off");
  } catch {
    /* no storage */
  }
}

let singleton: Store | null = null;
export function getStore(): Store {
  return (singleton ??= createStore(new BridgeClient(), {
    startAtHome: phonePage() && window.matchMedia?.(NARROW_QUERY).matches,
    onEvent(ev, state) {
      notifySessionEvent(ev, state);
    },
    onWatchMissed: notifyWatchMissed,
    onAction: (a, state) => soundOf(a, state, appSounds()),
    onSettled: () => appSounds().settle(),
    resume: () => parseResume(readStored(RESUME_KEY)),
    hiddenBots: () => parseList(readStored("omher.hidden")),
    heldQueue: sessionHeldQueueStorage,
  }));
}

/** True while the person sees chat `key`: the window has focus and shows that session, or that bot's chat (with a
 *  thread open: that thread's, not the bot's main chat). */
function watchingChat(state: AppState, key: string): boolean {
  if (!windowWatched()) return false;
  if (state.ui.panelOpen && state.ui.panelTab === "her" && state.selectedBot) {
    const sid = state.herSession[state.selectedBot];
    if (sid && folderKey(state.selectedBot, sid) === key) return true;
  }
  if (state.ui.view === "session") return sessionChatShown(state) === key;
  return state.ui.view === "chat" && openChatKey(state) === key;
}

/** Sounds: your own send (any chat), and a bot's or SESSIONS chat's events. A chat's (re)load and a dropped
 *  connection tell the board which asks are replays. */
export function soundOf(a: Action, state: AppState, board: SoundBoard): void {
  if (a.type === "local.user" && !a.silent) board.offer("send");
  else if (a.type === "chat.opened") board.opened(a.bot);
  else if (a.type === "conn" && a.status !== "open") board.unsettle();
  else if (a.type === "event") {
    const ev = a.ev.session ? { ...a.ev, bot: folderKey(a.ev.bot, a.ev.session) } : a.ev;
    const s = soundFor(ev, {
      watching: (key) => watchingChat(state, key),
      open: (key, id) => selectAsks(state).some((x) => x.bot === key && x.item.request_id === id),
    });
    if (s) board.offer(s.sound, s.ask ? { chat: ev.bot, id: s.ask } : undefined);
  }
}

/** Rings with no words wait for the question that says what they want (notify.ts `createNoteGate`). */
const noteGate = createNoteGate();

/** A system notification for a chat event, unless the person is looking at that chat. SESSIONS chats
 *  (`fold:` / `agent:` keys) name themselves through their route and open their own view. A question with no text
 *  waits for a texted one (8 s); an error notifies only with "Also notify on errors". */
export function notifySessionEvent(ev: BridgeEvent, state: AppState): void {
  if (!notifyEnabled()) return;
  const watching = (bot: string) => watchingChat(state, bot);
  const name = (bot: string) => chatRoute(bot)?.label ?? state.bots.find((b) => b.name === bot)?.display_name ?? bot;
  const note = noteFor(ev, { name, watching, errors: notifyErrorsEnabled() });
  if (!note) return;
  const asks = ev.event === "approval.request" || ev.event === "clarify.request";
  const empty = ev.event === "clarify.request" && !ev.question.trim();
  if (phonePage()) {
    if (ev.session && note.bot.endsWith(":" + ev.session)) {
      note.target = { bot: note.bot.slice("fold:".length, -ev.session.length - 1), session: ev.session };
    } else if (note.bot.startsWith("agent:") && !state.bots.some(b => b.name === note.bot)) {
      note.target = { terminal: note.bot.slice("agent:".length) };
    } else {
      note.target = { bot: note.bot };
    }
  }
  noteGate.offer(note.bot, empty ? "empty" : asks ? "ask" : "plain", () =>
    void showNote(note, note.target && "bot" in note.target ? undefined : () => {
      const route = chatRoute(note.bot);
      if (phonePage()) {
        if (!route && !singleton?.getState().bots.some((b) => b.name === note.bot)) return phoneNotice("gone");
        singleton?.actions.togglePanel(false);
      }
      if (route) route.open();
      else void singleton?.actions.selectBot(note.bot);
    }, ev.event === "message" && !!ev.watch),
  );
}

/** One note for the automation answers `bot` got while omher was closed ("<bot>: N watch alerts"). */
export function notifyWatchMissed(bot: string, rows: Msg[], state: AppState): void {
  if (!notifyEnabled() || watchingChat(state, bot)) return;
  const who = state.bots.find((b) => b.name === bot)?.display_name ?? bot;
  const note = watchMissedNote(who, bot, rows);
  if (note) void showNote(note, () => void singleton?.actions.selectBot(bot), true);
}

/** A system notification for what session `id` did outside its chat (its program ended badly, it could not start, its
 *  terminal rang), unless the person is looking at that session. A clean exit only marks the row. A click opens the
 *  session. */
export function notifySessionNote(id: string, n: SessionNote, state: AppState): void {
  if (!notifyEnabled() || !sessionRings(n)) return;
  if (n.told && notifyErrorsEnabled()) return; // the failed turn's own notification said it
  if (windowWatched() && state.ui.view === "session" && state.ui.session === id) return;
  const fire = () => {
    const note = sessionNote(id, n);
    if (phonePage()) note.target = { terminal: id };
    void showNote(note, () => {
      if (phonePage()) singleton?.actions.togglePanel(false);
      singleton?.actions.openSession(id);
    });
  };
  // a session with a chat can follow its ring with the question itself; a bare terminal never says more than the ring
  const key = n.kind === "bell" ? (sessionKeyOf?.(id) ?? null) : null;
  if (key) noteGate.offer(key, "empty", fire);
  else fire();
}

/** Set by SESSIONS: the chat key shown for a session id (so its own notifications stay quiet). */
let sessionKeyOf: ((id: string | null) => string | null) | null = null;
export function setSessionKeyLookup(fn: (id: string | null) => string | null): void {
  sessionKeyOf = fn;
}

/** The whole view model plus actions. Re-renders on any state change. */
export function useStore(): AppState & Actions {
  const s = getStore();
  return useSyncExternalStore(s.subscribe, s.getSnapshot, s.getSnapshot);
}

/** Whether the bridge's socket is open (re-renders only when that changes). A view that reads from the bridge reads
 *  when this turns true: a phone's socket drops whenever its screen goes off, and comes back by itself. */
export function useBridgeOpen(): boolean {
  const s = getStore();
  const open = () => s.getSnapshot().conn === "open";
  return useSyncExternalStore(s.subscribe, open, open);
}

/** A close and reopen in the same render batch still invalidates readings from the old socket. */
export function useBridgeConnection(): number | null {
  const s = getStore();
  const current = () => {
    const state = s.getState();
    return state.conn === "open" ? state.connectionId : null;
  };
  return useSyncExternalStore(s.subscribe, current, current);
}

export interface BridgeAttestation {
  connection: number | null;
  ready: boolean;
  ownerScope: string | null;
}

const attestationCache = new WeakMap<AppState, BridgeAttestation>();

/** Current primary bridge socket's one-time upgrade owner-scope attestation. Never opens a
 *  second socket and never carries a previous connection's scope across a replacement socket. */
export function useBridgeAttestation(): BridgeAttestation {
  const s = getStore();
  const current = (): BridgeAttestation => {
    const state = s.getState();
    const hit = attestationCache.get(state);
    if (hit) return hit;
    const connection = state.conn === "open" ? state.connectionId : null;
    const ready = connection !== null && state.ownerScopeSettled;
    const ownerScope = ready ? state.ownerScope : null;
    const next: BridgeAttestation = { connection, ready, ownerScope };
    attestationCache.set(state, next);
    return next;
  };
  return useSyncExternalStore(s.subscribe, current, current);
}

/** A request lost with the bridge's socket, or refused while it was down: no answer and no error to show, since the
 *  socket's next open reads again. */
export const lostWithSocket = (e: unknown): boolean => (e as { code?: string } | null)?.code === "disconnected";
