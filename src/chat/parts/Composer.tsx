import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Bot, Skill, WorkspaceFileEntry } from "../../lib/protocol";
import { botHostKey, useStore, type OutFile, type ReplyChip } from "../../state/store";
import type { PluginRow } from "../../lib/protocol";
import { ArrowUp, CloseIcon, SourceIcon, StopIcon } from "../../ui";
import { AttachButton, Chips, chipsFor, filesFromTransfer, pluginName, useDropZone } from "./Attach";
import "./attach.css";
import { useTransfer, type MainTransferKey } from "./composerTransfer";
import { CommandPicker, SkillPicker, mirrorText } from "./Skills";
import { SIGIL, findTokens, fragmentAt, leadRow, matchSkills } from "./skillTokens";
import { THREAD_CMD, threadCommand, threadFragment } from "./threadCommand";
import { ThreadPicker } from "./ThreadPicker";
import { commandQuery, matchCommands, parseCommands, pickText, type AgentCommand } from "./commands";
import { checkDraftHost, draftRevision, getDraft, MAX_LEN, onDraftChange, setDraft } from "../../app/drafts";
import { t, tx } from "../../i18n";
import { composing as imeComposing } from "../../lib/ime";
import { isTouchPhone, useNarrow, usePhone } from "../../app/narrow";
import { atHistoryEdge, newer, older, type Recall, type Step } from "./promptHistory";
import { useVoiceMic } from "../voice/useVoiceMic";
import { insertTranscript } from "../voice/voice";
import {
  getDesignElements,
  removeDesignElement,
  useDesignElements,
  useDesignFocusTick,
} from "../../preview/attachedElements";
import { composeMessageWithDesignElements, summarizeElement } from "../../preview/designPick";
import { parseBtwCommand } from "./SideQuestions";

export const LONG_PASTE_CHARS = 2000;
export const LONG_PASTE_LINES = 30;

/** Returns true when pasted text is long enough to offer automatic file attachment on mobile composers. */
export function isLongPasteText(raw: string): boolean {
  if (!raw) return false;
  if (raw.length >= LONG_PASTE_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 10) {
      lines++;
      if (lines >= LONG_PASTE_LINES) return true;
    }
  }
  return false;
}

const CrosshairIcon = () => (
  <svg className="dc-ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="7" />
    <line x1="12" y1="2" x2="12" y2="6" />
    <line x1="12" y1="18" x2="12" y2="22" />
    <line x1="2" y1="12" x2="6" y2="12" />
    <line x1="18" y1="12" x2="22" y2="12" />
  </svg>
);

const MAX_H = 200;

/** The app's drafts (`ui.draft`) already put into a composer. A draft names one chat key (`draft.bot`: a bot's main
 *  chat, a thread's `fold:<bot>:<thread>`, a session's key) and each composer takes only its own key; one composer per
 *  key is mounted at a time (the main column shows the main chat or one thread, never both), so a module-wide set
 *  marks the draft taken by the one composer it was for. */
const appliedDrafts = new WeakSet<object>();

/** Autosizing textarea with a + at its left edge for files (menu, drop on the chat, paste). Enter sends,
 * Shift+Enter breaks the line, Stop interrupts. Files go first (`chat.attach`), then
 * the text; if one fails nothing is sent and the chips stay. A "Reply there" chip sits above the text: the
 * next message points the bot at that thread (omher posts nothing). With `skills`, `$` at the start or after a
 * space opens the bot's skills, anywhere in the message, and only while one matches; a `$name` token is drawn as a
 * gray pill by a mirror layer under the textarea (same font, padding and wrapping, scrolled with it), and goes out
 * hoisted to the front as `/name` (store `send`). `/name` and `./name` go out as typed, except `./thread` at the start
 * when `onNewThread` is given: `./` opens a one-row picker for it, and a send makes a new thread of this bot with the
 * rest of the message as its first message (threadCommand.ts); the token never reaches the bot.
 * ArrowUp on the first line and ArrowDown on the last walk the person's earlier prompts of this chat (promptHistory.ts).
 * With `voice` (a bot's main chat or thread) a microphone records in this window and the bot's own Hermes puts what was
 * said in the draft at the caret, unsent (BOUNDARY rule 54); Enter stops a recording, Escape cancels it. */
export function Composer({
  bot,
  running,
  asking = false,
  offline,
  onSend,
  onSendFiles,
  onStop,
  reply,
  onClearReply,
  offlineText,
  skills: skillsOn = false,
  skillsOf,
  plugins: pluginsOn = false,
  commands,
  tools,
  action,
  foot,
  heldNote,
  onNewThread,
  history,
  voice,
  voiceFallback = false,
  voicePromptHint,
  voiceDefaultTidy = false,
  modelSlot,
  fileTarget,
  onPickCommand,
  onBtw,
  onScheduleInput,
  onSchedule,
  transferKey,
  terminalDraft,
}: {
  bot: Bot;
  running: boolean;
  /** An approval or question card of this bot is waiting above: the placeholder points at it. */
  asking?: boolean;
  offline: boolean;
  onSend: (text: string) => void | Promise<string | null>;
  /** Files with the text (a bot's main chat, a SESSIONS chat agent). Without it there is no +, drop or file paste. */
  onSendFiles?: (text: string, files: OutFile[]) => Promise<void>;
  onStop: () => void;
  reply?: ReplyChip | null;
  onClearReply?: () => void;
  /** Placeholder while `offline` (default: "<bot> is offline"). */
  offlineText?: string;
  /** Offer the bot's skills on `$` and Hermes' commands on `/` (a bot's main chat or one of its threads). */
  skills?: boolean;
  /** The bot whose skills and commands the `$` and `/` menus list, when `bot.name` is a chat key (a thread's `fold:`
   *  key) and not the bot's own name: skills and commands belong to the bot, not to one of its threads. */
  skillsOf?: string;
  /** List the bot's plugins in the + menu (a bot's main chat). */
  plugins?: boolean;
  /** An agent's own commands and skills, listed when the box starts with `/` (or `$`); none = no menu. */
  commands?: AgentCommand[];
  /** Controls in the row before Send (a New session chat's agent picker). */
  tools?: ReactNode;
  /** Stands in for Send (a terminal agent's Start). */
  action?: ReactNode;
  /** A quiet line under the box (a session's folder and account). */
  foot?: ReactNode;
  /** A quiet line shown while the box holds unsent text or files that the draft will not send (a New session that
   *  opens as a terminal). */
  heldNote?: string;
  /** `./thread [text]`: a new thread of this bot, `text` its first message (absent: `./thread` goes out as typed). */
  /** Resolves null when the thread was not made: the typed text comes back. */
  onNewThread?: (first: string) => void | Promise<unknown>;
  /** The person's earlier prompts of this chat, oldest first (promptHistory.ts): ArrowUp/ArrowDown recall them. */
  history?: string[];
  /** The bot whose own Hermes turns the composer's recordings into text (a bot's main chat or one of its threads). */
  voice?: Bot;
  /** Allow automatic fallback to browser Web Speech API when no local Hermes bot or server STT is available. */
  voiceFallback?: boolean;
  /** Optional bounded prompt hint (app language, workspace filenames, slash commands) for server STT. */
  voicePromptHint?: string;
  /** Default state of code-preserving filler tidy pass when user has not explicitly persisted one. */
  voiceDefaultTidy?: boolean;
  /** A chat whose header has no room for its model picker on a phone (a thread's): it stands on a strip over the row
   *  while the bar has the focus. A bot's main chat keeps the picker in its header, as on the desktop. */
  modelSlot?: ReactNode;
  /** Optional workspace target (`cwd` or `bot`) enabling `@file` fuzzy path mentions. */
  fileTarget?: { bot?: string; cwd?: string };
  /** Optional hook when a command is picked from the `/` menu; returning true handles it directly (e.g. `/resume` picker). */
  onPickCommand?: (cmd: AgentCommand) => boolean | void;
  /** Optional handler for `/btw <question>` ephemeral side questions that must not mutate the main thread. */
  onBtw?: (question: string) => void;
  onScheduleInput?: (text: string, textOnly: boolean, restore?: () => void) => void;
  onSchedule?: () => void;
  transferKey?: string | MainTransferKey;
  /** Retain unsent attachments for this terminal until its row closes. */
  terminalDraft?: string;
}) {
  // a phone types on a soft keyboard: Enter breaks the line there and the send button sends, as a messenger does
  const phone = usePhone();
  const narrow = useNarrow();
  // unsent text survives switching chats and restarts (drafts.ts; the composer is keyed by its chat)
  const [text, setText] = useState(() => getDraft(bot.name));
  const peer = bot.host?.host;
  // Browsing history changes the box only. Quotes and other views still edit the unsent draft.
  const [recall, setRecall] = useState<Recall>(null);
  useEffect(() => {
    if (!recall) setDraft(bot.name, text, peer);
  }, [bot.name, text, peer, recall]);
  useEffect(
    () =>
      onDraftChange(() => {
        const external = getDraft(bot.name);
        if (recall?.draft === external) return;
        setRecall(null);
        setText(external);
      }),
    [bot.name, recall],
  );
  const { item: transfer, chips, sending, err, setChips, setErr } = useTransfer(transferKey ?? bot.name, terminalDraft);
  const ref = useRef<HTMLTextAreaElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const designElements = useDesignElements(bot.name);
  const designFocusTick = useDesignFocusTick(bot.name);
  const good = chips.filter((c) => !c.reason);
  const has = text.trim().length > 0 || good.length > 0 || designElements.length > 0;
  const store = useStore();
  const moved = store.chats[bot.name]?.hostChanged;
  const tooLong = text.length > MAX_LEN;
  const blocked = tooLong ? t("cmp.draftTooLong") : good.length > 0 && !onSendFiles ? t("cmp.filesUnavailable") : null;
  const textOnly = !sending && !chips.length && !designElements.length && !tooLong;
  // Scheduling uses what the person sees, even while history is covering their draft.
  useLayoutEffect(() => {
    if (!onScheduleInput) return;
    onScheduleInput(text, textOnly, recall ? () => {
      setRecall(null);
      setText(recall.draft);
    } : undefined);
  }, [onScheduleInput, text, textOnly, recall]);
  const [caret, setCaret] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const host = botHostKey(bot);
  const fileBot = fileTarget ? fileTarget.bot : /^(s|fold):/.test(bot.name) ? undefined : bot.name;
  const fileCwd = fileTarget?.cwd;
  const mentionQuery = useMemo(() => {
    if (!narrow || !focused || caret === null || (!fileBot && !fileCwd)) return null;
    const match = /(?:^|\s)@([^\s@]{0,80})$/.exec(text.slice(0, caret));
    if (!match) return null;
    return { start: caret - match[1].length - 1, end: caret, params: { bot: fileBot, cwd: fileCwd, query: match[1], limit: 8 } };
  }, [narrow, focused, caret, text, fileBot, fileCwd, host]);
  const [mentions, setMentions] = useState<{ query: NonNullable<typeof mentionQuery>; entries: WorkspaceFileEntry[] }>();
  const [mentionIdx, setMentionIdx] = useState(0);
  const mentionHits = mentions?.query === mentionQuery ? mentions.entries : [];
  const { filesSearch } = store;
  useEffect(() => {
    if (!mentionQuery) return;
    let alive = true;
    const timer = setTimeout(() => {
      filesSearch(mentionQuery.params).then(
        ({ entries }) => {
          if (!alive) return;
          setMentions({ query: mentionQuery, entries });
          setMentionIdx(0);
        },
        () => { if (alive) setMentions(undefined); },
      );
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [mentionQuery, filesSearch]);

  const pickMention = (entry: WorkspaceFileEntry) => {
    if (!mentionQuery) return;
    const inserted = `@${entry.path} `;
    const next = `${text.slice(0, mentionQuery.start)}${inserted}${text.slice(mentionQuery.end)}`;
    placeCaret.current = mentionQuery.start + inserted.length;
    edit(next);
    setMentions(undefined);
    ref.current?.focus();
  };
  /** Every text change but a recall (typing, a pick, a plugin, Edit / Ask in chat, a send) goes through here: the
   *  text is the person's own again, so the walk ends and a later ArrowUp keeps this text as the draft. */
  const edit = (next: string) => {
    setRecall(null);
    setErr(null); // a refusal shown under the box (a skill or ./thread with a file) is about the old text
    setText(next);
  };

  const listPlugins = store.pluginsList;
  const readPlugins = useCallback(() => listPlugins(bot.name), [listPlugins, bot.name]);
  /** A plugin picked in the + menu: its name goes at the start of the message, so the bot knows which to use. */
  const addPlugin = (p: PluginRow) => {
    const lead = t("att.usePlugin", { plugin: pluginName(p) });
    const next = text.startsWith(lead) ? text : lead + text;
    placeCaret.current = next.length;
    edit(next);
    ref.current?.focus();
  };

  // skills: read once, the first time the text has a `$` where a token can start, or is a single `/word` (the
  // hint below says which of the two a skill takes). The store keeps the list per bot.
  const [skillList, setSkillList] = useState<{ host: string; list: Skill[] }>();
  const skills = skillList?.host === host ? skillList.list : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const placeCaret = useRef<number | null>(null);
  const skillBot = skillsOf ?? bot.name;
  const wantSkills = skillsOn && (/(^|\s)\$/.test(text) || /^\/[\w-]*$/.test(text));
  const loadSkills = store.skills;
  useEffect(() => {
    if (!wantSkills || skills) return;
    let live = true;
    void loadSkills(skillBot).then((list) => live && setSkillList({ host, list }));
    return () => {
      live = false;
    };
  }, [wantSkills, skills, loadSkills, skillBot, host]);
  const names = useMemo(() => (skills ?? []).map((s) => s.name), [skills]);
  const threadCmd = onNewThread ? threadCommand(text) : null;
  const tokens = useMemo(() => {
    const found = findTokens(text, names);
    return threadCmd ? [{ name: "thread", start: threadCmd.start, end: threadCmd.end }, ...found.filter((k) => k.start >= threadCmd.end)] : found;
  }, [text, names, threadCmd?.start, threadCmd?.end]); // eslint-disable-line react-hooks/exhaustive-deps
  // `./` at the start: the built-in ./thread row (no skill list needed; skills are `$name`)
  const tFrag = onNewThread ? threadFragment(text) : null;
  const [tDismissed, setTDismissed] = useState<string | null>(null);
  const threadPicking = tFrag !== null && focused && tDismissed !== text;
  const tPop = useRef<HTMLDivElement>(null);
  const pickThread = () => {
    const next = `${THREAD_CMD} `;
    placeCaret.current = next.length;
    edit(next);
    ref.current?.focus();
  };
  const frag = skills && caret !== null ? fragmentAt(text, caret) : null;
  const fragKey = frag ? `${frag.start}:${frag.query}` : null;
  const items = useMemo(() => (frag && skills ? matchSkills(skills, frag.query) : []), [skills, fragKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // a row is chosen from the start only when what is typed begins a skill's name. A name that merely contains it
  // (`$5` in `p5js`), or matches only in other letter case (`$HOME`), is listed with no row chosen: Enter sends.
  const at = active === null ? leadRow(items, frag?.query ?? "") : Math.min(active, items.length - 1);
  useEffect(() => setActive(null), [fragKey]);

  // a bot chat has no agent command list of its own: ask the bridge for what Hermes answers here, the first time
  // the box starts with `/` (a SESSIONS chat passes its own list instead, and keeps it)
  const [slashList, setSlashList] = useState<{ host: string; list: AgentCommand[] }>();
  const slash = slashList?.host === host ? slashList.list : null;
  const wantSlashes = !commands && skillsOn && /^\/[\w:-]*$/.test(text);
  const loadSlashes = store.slashCommands;
  useEffect(() => {
    if (!wantSlashes || slash) return;
    let live = true;
    void loadSlashes(skillBot).then((rows) => live && setSlashList({ host, list: parseCommands(rows) }));
    return () => {
      live = false;
    };
  }, [wantSlashes, slash, loadSlashes, skillBot, host]);
  const menu = commands ?? (slash?.length ? slash : undefined);

  // an agent's own commands: `/` or `$` at the start of the box opens them; typing narrows the list
  const cq = menu?.length ? commandQuery(text) : null;
  const cqKey = cq ? `${cq.prefix}${cq.query}` : null;
  const cmd = useMemo(() => (cq && menu ? matchCommands(menu, cq.prefix, cq.query) : null), [menu, cqKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [cmdActive, setCmdActive] = useState(0);
  const [cmdDismissed, setCmdDismissed] = useState<string | null>(null);
  const cmdOpen = !!cmd && cmd.total > 0 && focused && cqKey !== cmdDismissed;
  // no popup when no skill matches (`$20`, `$HOME` send on the first Enter); the agent's own menu wins
  const picking = !!frag && focused && fragKey !== dismissed && items.length > 0 && !cmdOpen;
  const cmdAt = cmd ? Math.min(cmdActive, Math.max(cmd.shown.length - 1, 0)) : 0;
  useEffect(() => setCmdActive(0), [cqKey]);
  const cmdPop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (cmdOpen) cmdPop.current?.querySelector(".sk-row.on")?.scrollIntoView({ block: "nearest" });
  }, [cmdOpen, cmdAt]);
  const pickCommand = (c: AgentCommand) => {
    if (onPickCommand?.(c) === true) {
      edit("");
      setCmdDismissed(null);
      return;
    }
    const next = pickText(c);
    placeCaret.current = next.length;
    edit(next);
    setCmdDismissed(`${c.prefix}${c.name} `);
  };

  /** A recalled prompt (or the draft back) fills the box, caret at the end; a picker its text would open stays shut,
   *  so the next arrow keeps walking. */
  const showRecalled = (el: HTMLTextAreaElement, step: Step) => {
    setRecall(step.recall);
    const next = step.text;
    const f = fragmentAt(next, next.length);
    setDismissed(f ? `${f.start}:${f.query}` : null);
    const q = commandQuery(next);
    setCmdDismissed(q ? `${q.prefix}${q.query}` : null);
    setTDismissed(next);
    setCaret(next.length);
    if (next === text) el.setSelectionRange(next.length, next.length);
    else {
      placeCaret.current = next.length; // the layout effect puts it there once the text renders
      setText(next);
    }
  };

  /** The mirror follows the textarea's box and scroll (its width leaves out a scrollbar). */
  const syncMirror = useCallback(() => {
    const el = ref.current;
    const m = mirror.current;
    if (!el || !m) return;
    m.style.width = `${el.clientWidth}px`;
    m.style.height = `${el.clientHeight}px`;
    m.scrollTop = el.scrollTop;
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_H)}px`;
    el.style.overflowY = el.scrollHeight > MAX_H ? "auto" : "hidden";
    if (placeCaret.current !== null) {
      el.setSelectionRange(placeCaret.current, placeCaret.current);
      placeCaret.current = null;
    }
    syncMirror();
  }, [text, tokens, syncMirror]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncMirror);
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncMirror]);

  useEffect(() => {
    const el = wrap.current;
    const pane = el?.closest<HTMLElement>(".pane");
    if (!narrow || !el || !pane || typeof ResizeObserver === "undefined") {
      pane?.style.removeProperty("--bar-h");
      return;
    }
    const sync = () => {
      const h = Math.ceil(el.offsetHeight);
      if (h > 0) pane.style.setProperty("--bar-h", `${h}px`);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      ro.disconnect();
      pane.style.removeProperty("--bar-h");
    };
  }, [narrow]);

  // the picker starts at the `/` being typed, kept inside the composer's width
  useLayoutEffect(() => {
    const p = pop.current;
    const a = anchor.current;
    const w = wrap.current;
    if (!picking || !p || !a || !w) return;
    if (narrow) {
      p.style.left = "0px";
      return;
    }
    const x = a.getBoundingClientRect().left - w.getBoundingClientRect().left - 11;
    p.style.left = `${Math.max(0, Math.min(x, w.clientWidth - p.offsetWidth))}px`;
  });
  useEffect(() => {
    if (picking) pop.current?.querySelector(".sk-row.on")?.scrollIntoView({ block: "nearest" });
  }, [picking, at]);

  const trackCaret = (el: HTMLTextAreaElement) => setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);

  /** Put `$name ` where the `$` fragment is (the rest of its word included) and the caret after it. */
  const pick = (s: Skill) => {
    if (!frag || caret === null) return;
    let end = caret;
    while (end < text.length && !/\s/.test(text[end])) end += 1;
    const put = `${SIGIL}${s.name} `;
    const next = text.slice(0, frag.start) + put + text.slice(end).replace(/^ /, "");
    placeCaret.current = frag.start + put.length;
    setCaret(frag.start + put.length);
    edit(next);
  };

  useLayoutEffect(() => {
    if (!isTouchPhone()) ref.current?.focus();
  }, [bot.name, reply?.session_id]);

  // Focus composer immediately when a Design Mode element chip is attached to this chat.
  const lastFocusTick = useRef({ bot: bot.name, tick: designFocusTick });
  useEffect(() => {
    if (lastFocusTick.current.bot !== bot.name) {
      lastFocusTick.current = { bot: bot.name, tick: designFocusTick };
      return;
    }
    if (designFocusTick !== lastFocusTick.current.tick) {
      lastFocusTick.current = { bot: bot.name, tick: designFocusTick };
      ref.current?.focus();
    }
  }, [bot.name, designFocusTick]);

  // "Ask in chat" from the Runs drawer: the text lands here for the person to edit and send. Each one lands once: a
  // composer mounted again later (back from Settings) does not put an old one back over what the person typed since.
  const draft = store.ui.draft;
  useLayoutEffect(() => {
    if (!draft || draft.bot !== bot.name || appliedDrafts.has(draft)) return;
    appliedDrafts.add(draft);
    edit(draft.text);
    // text the app put here (Edit's old message too) does not open the command menu; typing in it does
    const q = commandQuery(draft.text);
    setCmdDismissed(q ? `${q.prefix}${q.query}` : null);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(draft.text.length, draft.text.length);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.n]);

  const add = useCallback((files: File[]) => {
    setErr(null);
    setChips((cur) => {
      const valid = cur.filter((c) => !c.reason);
      const imgs = valid.filter((c) => c.attach === "image").length;
      return [...cur, ...chipsFor(files, valid.length, imgs)];
    });
    ref.current?.focus();
  }, [setChips, setErr]);

  const remove = (id: string) => {
    if (transfer.pending?.some(file => file.id === id)) return;
    setErr(null); // the file a refusal named may be the one that goes
    setChips((cur) => {
      const gone = cur.find((c) => c.id === id);
      if (gone?.url) URL.revokeObjectURL(gone.url);
      return cur.filter((c) => c.id !== id);
    });
  };

  /** Converts a long-paste-as-file chip back into inline draft text with one tap (BOUNDARY rule 97). */
  const pasteChipAsText = (id: string) => {
    if (transfer.pending?.some(file => file.id === id)) return;
    const target = transfer.read().chips.find((c) => c.id === id);
    if (!target?.longPasteText) return;
    const next = text ? `${text}\n${target.longPasteText}` : target.longPasteText;
    if (next.length > MAX_LEN) return setErr(t("cmp.pasteTooLong"));
    remove(id);
    edit(next);
    ref.current?.focus();
  };

  const addLongPasteFile = useCallback((raw: string) => {
    const lineCount = raw.split(/\r?\n/).length;
    const file = new File([raw], t("cmp.longPasteName"), { type: "text/plain" });
    setErr(null);
    setChips((cur) => {
      const valid = cur.filter((c) => !c.reason);
      const imgs = valid.filter((c) => c.attach === "image").length;
      const [created] = chipsFor([file], valid.length, imgs);
      if (!created) return cur;
      return [...cur, { ...created, longPasteText: raw, longPasteLines: lineCount }];
    });
    ref.current?.focus();
  }, [setChips, setErr]);

  const overlay = useDropZone(wrap, !offline && !!onSendFiles, add);

  /** A transcript joins the draft as typed text would: at the caret (over a selection), through the textarea's own
   *  insert so undo takes it back and the change goes through onChange like a keystroke. */
  const insertWords = (words: string) => {
    const el = ref.current;
    const cur = el?.value ?? text;
    const start = el ? el.selectionStart : cur.length;
    const end = el ? el.selectionEnd : cur.length;
    const put = insertTranscript(cur, start, end, words);
    if (el && !el.disabled) {
      el.focus();
      el.setSelectionRange(start, end);
      if (document.execCommand?.("insertText", false, put.insert) && el.value === put.text) return;
    }
    placeCaret.current = put.caret;
    edit(put.text);
  };
  const mic = useVoiceMic({
    bot: voice,
    target: JSON.stringify([transferKey ?? bot.name, reply?.session_id]),
    allowBrowserFallback: voiceFallback,
    promptHint: voicePromptHint,
    defaultTidy: voiceDefaultTidy,
    offline,
    insert: insertWords,
    focusBox: () => ref.current?.focus(),
  });

  const send = async () => {
    if (!has || blocked || offline || transfer.pending || moved || reply?.moved) return;
    if (peer && text.trim() && !checkDraftHost(bot.name, peer) &&
        !window.confirm(t("cmp.draftHost", { host: peer }))) return;
    const btwQuestion = onBtw && good.length === 0 ? parseBtwCommand(text) : null;
    if (btwQuestion !== null && onBtw) {
      edit(recall?.draft ?? "");
      onBtw(btwQuestion);
      return;
    }
    if (threadCmd && good.length) return setErr(t("thread.cmdFiles"));
    if (good.length && onSendFiles && tokens.length) return setErr(t("cmp.skillFiles"));
    const typed = threadCmd && onNewThread ? threadCmd.first : text;
    const outText = designElements.length ? composeMessageWithDesignElements(typed.trim(), designElements) : typed;
    const revision = draftRevision(bot.name);
    const restored = recall?.draft ?? "";
    const clearSent = () => {
      if (draftRevision(bot.name) === revision) {
        setDraft(bot.name, restored);
        edit(restored);
      }
      for (const pick of designElements) {
        if (getDesignElements(bot.name).includes(pick)) removeDesignElement(bot.name, pick.selector);
      }
    };
    transfer.start(good);
    try {
      if (threadCmd && onNewThread) {
        if (await onNewThread(outText) === null) {
          if (draftRevision(bot.name) !== revision && !getDraft(bot.name).startsWith(text)) setDraft(bot.name, [text, getDraft(bot.name)].filter(Boolean).join("\n"));
          return;
        }
      } else if (good.length && onSendFiles) {
        await onSendFiles(outText, good);
        if (terminalDraft) for (const chip of good) if (chip.url) URL.revokeObjectURL(chip.url);
        setChips(cur => cur.filter(c => !good.includes(c)));
      } else {
        const answer = onSend(outText);
        if (answer) {
          const why = await answer;
          if (why) return setErr(why);
        }
      }
      clearSent();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("oob.failed"));
    } finally {
      transfer.finish();
    }
  };

  // one line above the box while it holds a single `/word` or `$word`. "sigil": a bot chat's `/` is a command, a
  // skill is `$name`. "none": there is no list to pick from (a bot without skills, a bridge without skills.list),
  // so the whole name goes at the start with a slash. A chat with its agent's own menu shows that instead; a bot
  // chat's `/` menu (Hermes' commands) shows instead only while it is open, so `/pl` with no command left still
  // says skills take `$`.
  const lead = commands || cmdOpen ? undefined : /^([/$])[\w-]*$/.exec(text)?.[1];
  const hint: "sigil" | "none" | null = !lead
    ? null
    : !skillsOn
      ? lead === "/" ? "none" : null
      : !skills
        ? null // the list is being read
        : !skills.length
          ? "none"
          : lead === "/" ? "sigil" : null;
  const showStop = running && !has;
  // a phone has no ArrowUp: the walk back through the person's earlier prompts is a control there
  const stepBack = () => {
    const el = ref.current;
    if (!el || !history?.length) return;
    const step = older(history, recall, text) ?? newer(history, recall);
    if (step) showRecalled(el, step);
  };
  const recalls = narrow && !!history?.length;

  return (
    <div
      className="cw"
      ref={wrap}
      onKeyDown={(e) => {
        // Escape cancels a recording (or its transcription) here, before it could stop the bot's running answer; an open
        // picker took it first
        if (e.key === "Escape" && mic.busy && !e.defaultPrevented && !imeComposing(e)) {
          e.preventDefault();
          mic.cancel();
        }
      }}
    >
      {overlay}
      {threadPicking && <ThreadPicker bot={bot.display_name} active onPick={pickThread} popRef={tPop} />}
      {picking && <SkillPicker items={items} active={at} onPick={pick} onHover={setActive} popRef={pop} />}
      {cmdOpen && cmd && <CommandPicker items={cmd.shown} more={cmd.total - cmd.shown.length} active={cmdAt} onPick={pickCommand} onHover={setCmdActive} popRef={cmdPop} />}
      {hint && (
        <div className="hint" role="note" data-testid="skill-hint" data-kind={hint}>
          <span className="hint-k">{hint === "sigil" ? "$skill" : "/skill"}</span>{" "}
          {hint === "sigil"
            ? tx("cmp.skillSigil", { example: <code>$plan</code>, bot: bot.display_name })
            : tx("cmp.skillHint", { example: <code>/plan</code>, bot: bot.display_name })}
        </div>
      )}
      <div className={`composer${has ? " has" : ""}`} data-testid="composer-box">
        {mic.line}
        <Chips chips={chips} onRemove={remove} onPasteAsText={pasteChipAsText} />
        {(blocked || err) && (
          <div className="att-err" role="alert" data-testid="attach-error">
            {blocked || err}
          </div>
        )}
        {!moved && reply?.moved && (
          <div className="reply-moved" role="alert" data-testid="reply-moved">
            {t("cmp.replyMoved")}
          </div>
        )}
        {(reply || designElements.length > 0) && (
          <div className="composer-chips">
            {reply && (
              <span className="reply-chip" data-testid="reply-chip" data-session={reply.session_id}>
                <SourceIcon source={reply.source} size={12} />
                <span className="rc-t">
                  {reply.place} <span className="rc-k">· {reply.kind}</span>
                </span>
                <button
                  type="button"
                  className="rc-x"
                  aria-label={t("cmp.removeReply")}
                  title={t("cmp.remove")}
                  onClick={() => {
                    onClearReply?.();
                    ref.current?.focus();
                  }}
                  data-testid="reply-chip-remove"
                >
                  <CloseIcon />
                </button>
              </span>
            )}
            {designElements.map((el) => {
              const summary = summarizeElement(el);
              return (
                <span
                  key={el.selector}
                  className="design-chip"
                  data-testid="design-element-chip"
                  data-selector={el.selector}
                  title={el.sourceHint ? `${summary} · ${el.sourceHint} (${el.selector})` : el.selector}
                >
                  <CrosshairIcon />
                  <span className="dc-el">&lt;{summary}&gt;</span>
                  {el.sourceHint && <span className="dc-src">{el.sourceHint}</span>}
                  <button
                    type="button"
                    className="dc-x"
                    aria-label={t("cmp.remove")}
                    title={t("cmp.remove")}
                    onClick={() => {
                      removeDesignElement(bot.name, el.selector);
                      ref.current?.focus();
                    }}
                    data-testid="design-element-chip-remove"
                  >
                    <CloseIcon />
                  </button>
                </span>
              );
            })}
          </div>
        )}
        {/* a chat whose header has no room for its model (a thread's, on a phone): the model stands on a strip over
            the row, shown while the bar has the focus (chat/phone.css) */}
        {modelSlot && <div className="cm-bar">{modelSlot}</div>}
        {mentionQuery && mentionHits.length > 0 && (
          <div className="wf-mention-pop" role="listbox" aria-label={t("files.mentionTitle")} data-testid="composer-file-mention">
            <div className="wf-mention-head">{t("files.mentionTitle")}</div>
            {mentionHits.map((entry, idx) => (
              <button
                key={entry.path}
                type="button"
                role="option"
                aria-selected={idx === mentionIdx}
                className={`wf-mention-item${idx === mentionIdx ? " on" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickMention(entry);
                }}
                data-testid={`composer-mention-${entry.name}`}
              >
                <span className="wf-row-name">
                  {entry.path}
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="composer-row">
          {onSendFiles && (
            <AttachButton
              disabled={offline || sending}
              onFiles={add}
              plugins={pluginsOn ? readPlugins : undefined}
              onPlugin={addPlugin}
              onManage={() => store.openPlugins(bot.name)}
              onSchedule={onSchedule}
            />
          )}
          {recalls && (
            <button type="button" className="cm-recall" aria-label={t("cmp.recall")} title={t("cmp.recall")} data-testid="composer-history" onClick={stepBack}>
              ↺
            </button>
          )}
          <div className="cm-field">
            <div className="cm-mirror" ref={mirror} aria-hidden="true" data-testid="composer-mirror">
              {tokens.length || picking ? mirrorText(text, tokens, picking && frag ? frag.start : null, anchor) : null}
            </div>
            <textarea
              ref={ref}
              rows={1}
              value={text}
              disabled={offline}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={
                offline
                  ? (offlineText ?? t("cmp.offline", { bot: bot.display_name }))
                  : reply
                    ? t("cmp.replyThere", { bot: bot.display_name })
                    : asking
                      ? t(narrow ? "cmp.askingPhone" : "cmp.asking")
                      : t("cmp.message", { bot: bot.display_name })
              }
              aria-label={t("cmp.message", { bot: bot.display_name })}
              enterKeyHint={phone ? "enter" : "send"}
              data-testid="composer"
              onChange={(e) => {
                edit(e.target.value);
                trackCaret(e.target);
              }}
              onSelect={(e) => trackCaret(e.currentTarget)}
              onScroll={syncMirror}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onPaste={(e) => {
                const files = filesFromTransfer(e.clipboardData);
                if (files.length && onSendFiles) {
                  e.preventDefault();
                  add(files);
                  return;
                }
                if (narrow && onSendFiles) {
                  const pasted = e.clipboardData?.getData("text/plain") ?? "";
                  if (isLongPasteText(pasted)) {
                    e.preventDefault();
                    addLongPasteFile(pasted);
                  }
                }
              }}
              onKeyDown={(e) => {
                const composing = imeComposing(e);
                if (mentionQuery && mentionHits.length > 0 && !composing) {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIdx((i) => (i + (e.key === "ArrowDown" ? 1 : mentionHits.length - 1)) % mentionHits.length);
                    return;
                  }
                  if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                    e.preventDefault();
                    pickMention(mentionHits[mentionIdx] ?? mentionHits[0]);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setMentions(undefined);
                    return;
                  }
                }
                if (threadPicking && !composing) {
                  // Enter or Tab puts `./thread ` in; Enter on a finished `./thread` sends (a new empty thread)
                  if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && tFrag !== "thread")) && !e.shiftKey) {
                    e.preventDefault();
                    pickThread();
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setTDismissed(text);
                    return;
                  }
                }
                if (cmdOpen && cmd && !composing) {
                  const n = cmd.shown.length;
                  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
                    e.preventDefault();
                    setCmdActive((cmdAt + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
                    return;
                  }
                  if (e.key === "Tab" && n) {
                    e.preventDefault();
                    pickCommand(cmd.shown[cmdAt]);
                    return;
                  }
                  // Enter takes the highlighted command unless the text already names it exactly, or (a bot chat, whose
                  // menu lists Hermes' commands only) names one of the bot's skills the Hermes way: then it is sent
                  const named = text === `${cmd.shown[cmdAt].prefix}${cmd.shown[cmdAt].name}` || (!commands && names.includes(text.slice(1)));
                  if (e.key === "Enter" && !e.shiftKey && n && !named) {
                    e.preventDefault();
                    pickCommand(cmd.shown[cmdAt]);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setCmdDismissed(cqKey);
                    return;
                  }
                }
                if (picking && !composing) {
                  const n = items.length;
                  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
                    e.preventDefault();
                    setActive(e.key === "ArrowDown" ? (at + 1) % n : at <= 0 ? n - 1 : at - 1);
                    return;
                  }
                  // with no row chosen Enter is not for the list (it sends); Tab still completes to the first row
                  const row = at >= 0 ? at : e.key === "Tab" ? 0 : -1;
                  if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && row >= 0 && items[row]) {
                    e.preventDefault();
                    pick(items[row]);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault(); // the picker takes Esc, not the running answer
                    setDismissed(fragKey);
                    return;
                  }
                }
                // shell-like history: an arrow with no line left to move to recalls the person's earlier prompts;
                // Alt+arrow recalls from any line, so a multi-line draft need not be walked to its edge first
                const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
                const alt = e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey;
                if ((e.key === "ArrowUp" || e.key === "ArrowDown") && (plain || alt) && history?.length && !composing && !threadPicking && !cmdOpen && !picking) {
                  const el = e.currentTarget;
                  const up = e.key === "ArrowUp";
                  const step = up ? older(history, recall, text) : newer(history, recall);
                  if (step && (alt || atHistoryEdge(el, mirror.current, up))) {
                    e.preventDefault();
                    showRecalled(el, step);
                    return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey && !composing && mic.recording) {
                  // Enter ends the recording; the transcript lands in the draft and nothing is sent
                  e.preventDefault();
                  mic.stop();
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey && !composing && !phone) {
                  e.preventDefault();
                  void send();
                } else if (e.key === "Backspace" && !text && designElements.length > 0) {
                  e.preventDefault();
                  removeDesignElement(bot.name, designElements[designElements.length - 1].selector);
                } else if (e.key === "Backspace" && !text && reply) {
                  e.preventDefault();
                  onClearReply?.();
                }
              }}
            />
          </div>
          {mic.button}
          {tools}
          {action ? (
            action
          ) : showStop ? (
            <button type="button" className="send stop" aria-label={t("cmp.stop")} title={t("cmp.stop")} onClick={onStop} data-testid="stop">
              <StopIcon />
            </button>
          ) : (
            <button
              type="button"
              className="send"
              aria-label={t("cmp.send")}
              title={t("cmp.send")}
              disabled={!has || !!blocked || offline || sending || moved || reply?.moved}
              onClick={() => void send()}
              data-testid="send"
            >
              <ArrowUp />
            </button>
          )}
        </div>
      </div>
      {heldNote && has && (
        <div className="cmp-held" role="note" data-testid="composer-held">
          {heldNote}
        </div>
      )}
      {foot}
    </div>
  );
}
