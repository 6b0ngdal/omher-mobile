// Wires resume.ts into the running app: at boot, put back the drafts and the SESSIONS list saved before omher
// last closed (the store puts back the bot, panel and Plans view itself, once the bot list is known); after that,
// save a fresh snapshot a moment after anything it holds changes, when the page goes away, and when the shell asks as
// a quit, Restart to update or the session's end begins (sessionEnd.ts). Until the old snapshot is back, only this
// tab's early bot edits are saved separately, so a slow start cannot overwrite it. While the session ends only the shell's
// own save request and an explicit save (Restart again's) write: the debounce and the unload listeners keep the
// snapshot taken before the terminals were torn down. After an unclean end (a crash, a kill, a power loss) the saved
// TERMINALS rows wait for the person's choice instead (restoreAsk.ts); the snapshot keeps carrying them meanwhile.
import { getStore, readSavedHeldQueues, stripSavedHeldFromDrafts, type AppState } from "../state/store";
import { onPeerRemoved } from "../peers/links";
import { getSessions } from "../sessions/sessions";
import { isShell } from "../sessions/agents";
import { isFgCli } from "../sessions/fgResume";
import { allDrafts, draftRevision, draftText, loadDrafts, onDraftChange, saveDraft, setDraft, validDraft } from "./drafts";
import { buildResume, isBotDraftKey, mergeDraftEdits, parseResume, peerRecoveryBot, RESUME_KEY, type ResumeSnap, type SavedMsg } from "./resume";
import { onEndSave, sessionEnding } from "./sessionEnd";
import { ASK_KEY, askAtBoot, parseAsk, readLastEnd } from "./lastEnd";
import { heldSaved, onAskChange, startAsk } from "./restoreAsk";
import { isKept } from "../sessions/kept";
import { maskSecrets } from "../lib/secrets";
import { readStored, saveStored } from "../lib/storage";
import { DRAFT_PREFIX, readDraftEdits, saveDraftEdits, type HeldOffsets } from "./draftEdits";

const DEBOUNCE_MS = 400;
const BOOT_DRAFTS = "omher.bootDrafts";

let booted = false;
let live = false;
let previous: ResumeSnap | null = null;
let previousRaw: string | null = null;
let draftsChangedElsewhere = false;
let lastLocalDrafts: ResumeSnap["drafts"] = {};
const lastOffsets: HeldOffsets = new Map();
let timer: ReturnType<typeof setTimeout> | null = null;
let bootDrafts: ResumeSnap["drafts"] | null = null;

function readBootDrafts(): ResumeSnap["drafts"] | null {
  const raw = readStored(BOOT_DRAFTS, "sessionStorage");
  if (!raw) return null;
  try {
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return null;
    return Object.fromEntries(Object.entries(saved).filter(([key, text]) =>
      key && (text === "" || (validDraft(text) && maskSecrets(draftText(text)) === draftText(text)))));
  } catch {
    return null;
  }
}

function recoveryDrafts(offsets: HeldOffsets): ResumeSnap["drafts"] {
  const drafts = getStore().resumeDrafts(allDrafts(), offsets);
  return Object.fromEntries(Object.entries(drafts).map(([key, text]) => [key, saveDraft(text)]));
}

// The first chat can send before its held queue or the other chats have loaded.
// Keep only edited bot drafts. An empty value suppresses an older draft on another reload.
function saveBootDrafts(): void {
  const { bots, chats } = getStore().getState();
  const names = bots.map(b => b.name);
  const keys = new Set([...names, ...Object.keys(chats)]);
  const edited = [...keys].filter(key => draftRevision(key) && isBotDraftKey(key, names));
  if (!edited.length) return;
  // A direct send clears the field before its receipt. Only the rows that
  // will return via this tab's held queue may be left out of the draft.
  const offsets: HeldOffsets = new Map();
  const recovery = recoveryDrafts(offsets);
  // Closing this tab also discards its session storage. Publish only edited
  // conversations until the session list and the other chats are ready.
  draftsChangedElsewhere = true;
  saveDraftEdits(lastLocalDrafts, recovery, names, edited, { before: lastOffsets, local: offsets });
  const drafts = stripSavedHeldFromDrafts(recovery, readSavedHeldQueues(), offsets);
  const changes = edited.map(key => [key, Object.hasOwn(drafts, key) ? drafts[key] : ""]);
  bootDrafts = { ...bootDrafts, ...Object.fromEntries(changes) };
  saveStored(BOOT_DRAFTS, JSON.stringify(bootDrafts), "sessionStorage");
}

function snapshot(offsets: HeldOffsets): ResumeSnap {
  const st: AppState = getStore().getState();
  const ss = getSessions();
  const list = ss.getState().list;
  const snap = buildResume(
    {
      bot: st.selectedBot,
      bots: st.bots.map((b) => b.name),
      view: st.ui.view,
      session: st.ui.session,
      panelOpen: st.ui.panelOpen,
      panelTab: st.ui.panelTab,
      runsFull: st.ui.panelMax, // the maximised panel (the key predates it)
      runId: st.ui.runId,
      // a held message (steer queue) lives only in memory: it comes back in its chat's box, never lost
      drafts: recoveryDrafts(offsets),
      sessions: list.map((r) => ({
        id: r.id,
        ...(r.linkId ? { linkId: r.linkId } : {}),
        agent: r.agent,
        cwd: r.cwd,
        startedAt: r.startedAt,
        view: r.view,
        ...(r.open ? { open: r.open } : {}),
        ...(r.termChat ? { termChat: true as const } : {}),
        // a paused one was running before the last restart and still waits for Resume
        running: !r.remoteEndPending && r.remote?.state !== "unconfirmed" && (r.status === "running" || r.status === "starting" || !!r.paused),
        ...(r.status === "draft" ? { draft: true } : {}),
        ...(r.status === "failed" ? { failed: true } : {}),
        ...(r.resumeFailed && (r.status === "exited" || r.status === "failed") ? { resumeFailed: true } : {}),
        ...(r.used ? { used: true } : {}),
        ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
        ...(r.error ? { error: r.error } : {}),
        ...(r.agentSession ? { agentSession: r.agentSession } : {}),
        ...(r.account ? { account: r.account } : {}),
        ...(r.bot ? { bot: r.bot } : {}),
        ...(r.model ? { model: r.model } : {}),
        ...(r.title ? { title: r.title } : {}),
        ...(r.agentTitle ? { agentTitle: r.agentTitle } : {}),
        ...(r.promptTitle ? { promptTitle: r.promptTitle } : {}),
        ...(r.mode ? { mode: r.mode } : {}),
        ...(r.effort ? { effort: r.effort } : {}),
        ...(r.shell ? { shell: r.shell } : {}),
        // a row on another computer: where it runs, optional harness and remote folder (rule 68)
        ...(r.on
          ? {
              on: r.on,
              ...(r.onLabel ? { onLabel: r.onLabel } : {}),
              ...(r.remoteAgent ? { remoteAgent: r.remoteAgent } : {}),
              ...(r.remoteCwd ? { remoteCwd: r.remoteCwd } : {}),
              ...(r.moved ? { moved: r.moved } : {}),
            }
          : {}),
        // a Shell row's foreground Claude Code, Codex, Antigravity or oh-my-hermes, and its conversation, come back with it (one put
        // back by the last restart keeps what it was put back with until that CLI is in front again)
        ...(isShell(r.agent) && isFgCli(r.fgAgent)
          ? { fgCli: r.fgAgent, ...(r.fgSession ? { fgSession: r.fgSession } : {}) }
          : isShell(r.agent) && r.fgBack
            ? { fgCli: r.fgBack.cli, ...(r.fgBack.session ? { fgSession: r.fgBack.session } : {}) }
            : {}),
      })),
      messages: (id) => {
        const key = ss.chatKey(id);
        const chat = key ? st.chats[key] : undefined;
        return chat?.messages as SavedMsg[] | undefined;
      },
    },
    Date.now(),
  );
  // the sessions the restore question holds back are kept as they were saved, until it is answered
  const held = heldSaved().filter((h) => !snap.sessions.some((x) => x.id === h.id));
  if (held.length) snap.sessions = [...snap.sessions, ...held];
  // no bot list (the bridge is not up): keep the bot, panel and drafts the last snapshot had
  if (st.bots.length === 0 && previous) {
    const { bot, panelOpen, panelTab, runsFull, runId } = previous;
    const retained = Object.fromEntries(Object.entries(previous.drafts).filter(([key]) => !peerRecoveryBot(key)));
    return { ...snap, bot, panelOpen, panelTab, runsFull, runId, drafts: { ...retained, ...snap.drafts } };
  }
  return snap;
}

/** Write the snapshot now (the shell's save request; the update button calls this right before it restarts omher). */
export function saveResumeNow(): boolean {
  if (!live) return false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    const offsets: HeldOffsets = new Map();
    const snap = snapshot(offsets);
    const raw = readStored(RESUME_KEY);
    if (raw === undefined) return false;
    const latest = raw === previousRaw ? previous : parseResume(raw);
    const local = snap.drafts;
    const bots = getStore().getState().bots.map(bot => bot.name);
    const saved = latest?.drafts ?? {};
    const shared = draftsChangedElsewhere || raw !== previousRaw ? readDraftEdits(saved) : saved;
    snap.drafts = mergeDraftEdits(lastLocalDrafts, local, shared, bots);
    draftsChangedElsewhere = true;
    if (!saveDraftEdits(lastLocalDrafts, local, bots, undefined, { before: lastOffsets, local: offsets })) return false;
    const next = JSON.stringify(snap);
    if (!saveStored(RESUME_KEY, next)) return false;
    draftsChangedElsewhere = false;
    lastLocalDrafts = local;
    previousRaw = next;
    previous = snap;
    if (bootDrafts && saveStored(BOOT_DRAFTS, null, "sessionStorage")) bootDrafts = null;
    return true;
  } catch {
    return false;
  }
}

/** A save nobody asked for (the debounce, the page going away): none while the session ends. */
function autosave(): void {
  if (sessionEnding()) return;
  if (live) saveResumeNow();
  else saveBootDrafts();
}

function schedule(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    autosave();
  }, DEBOUNCE_MS);
}

/** Once per page load, before the app renders. */
export function bootResume(): void {
  if (booted) return;
  booted = true;
  onEndSave(saveResumeNow);
  // restore([]) prunes old files and terminal history. Only a successful read can tell us they are gone.
  const raw = readStored(RESUME_KEY);
  if (raw === undefined) return;
  previous = parseResume(raw);
  const drafts = readDraftEdits(previous?.drafts ?? {}, lastOffsets);
  if (previous) previous.drafts = drafts;
  else draftsChangedElsewhere = true;
  previousRaw = raw;
  lastLocalDrafts = { ...drafts };
  bootDrafts = readBootDrafts();
  const typed = stripSavedHeldFromDrafts(drafts, readSavedHeldQueues(), lastOffsets);
  loadDrafts({ ...typed, ...bootDrafts });
  if (previous) {
    // after an unclean end, or a question left for later: the person picks what comes back (restoreAsk.ts)
    const choice = readStored(ASK_KEY);
    if (choice === undefined) return;
    const ask = askAtBoot(readLastEnd(), parseAsk(choice));
    // only the TERMINALS rows it lists wait for the answer; everything else comes back now, as at a clean start
    // a row whose program kept running across Restart to update (rule 69) is attached, never asked about
    const held = ask ? startAsk(ask, previous.sessions.filter((s) => !isKept(s.linkId))) : null;
    getSessions().restore(held ? previous.sessions.filter((s) => !held.has(s.id)) : previous.sessions);
  } else {
    getSessions().restore([]);
  }
  window.addEventListener("storage", event => {
    if (!event.key?.startsWith(DRAFT_PREFIX)) return;
    draftsChangedElsewhere = true;
    schedule();
  });
  onDraftChange(schedule);
  onPeerRemoved(id => {
    const store = getStore();
    for (const key of Object.keys(allDrafts())) {
      if (store.getState().chats[key]?.host !== "local" && peerRecoveryBot(key)?.startsWith(id + ":")) setDraft(key, "");
    }
    store.forgetPeer(id);
    autosave();
  });
  window.addEventListener("beforeunload", autosave);
  window.addEventListener("pagehide", autosave);
  // A phone can freeze the page on an app switch without ever firing pagehide.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) autosave();
  });
  void getStore().resumed.then(() => {
    live = true;
    getStore().onHeldRelease(() => !sessionEnding() && saveResumeNow());
    getStore().subscribe(schedule);
    getSessions().subscribe(schedule);
    onAskChange(schedule);
    autosave();
  });
}
